//! Same-origin registration for the split renderer (CodexPlusPlus 5850ad3,
//! assets/inject/native-fast-unlock.js, armResponseModule). A blob import map
//! may preload successfully but fail when the application enforces script-src.
//! Only the already reviewed, inert app:// registration chunk is eligible.
use super::*;
use base64::Engine as _;

const MARKER: &str = "\nexport const __rspack_esm_runtime = require => {";
const TIMEOUT: Duration = Duration::from_secs(12);

pub(super) struct Registration<'a> {
    url: &'a str,
    original: &'a str,
    source: &'a str,
}

pub(super) fn registration(value: &Value) -> Result<Option<Registration<'_>>, ()> {
    if value.get("delivery").is_none() {
        return Ok(None); // legacy module graph
    }
    if value["delivery"] != "local-rspack"
        || !valid_prepared(value)
        || ![
            "ui-access",
            "request-access",
            "queue-default-access",
            "queue-explicit-access",
        ]
        .iter()
        .all(|key| value["diagnostics"]["matches"][*key] == 1)
    {
        return Err(());
    }
    let [item] = value["modules"].as_array().ok_or(())?.as_slice() else {
        return Err(());
    };
    let url = item["url"].as_str().ok_or(())?;
    // CDP urlPattern accepts glob syntax. Validate the literal bytes, without
    // URL normalization, before using this exact URL as the sole pattern.
    let (id, hash) = url
        .strip_prefix("app://-/assets/")
        .and_then(|name| name.strip_suffix(".js"))
        .and_then(|name| name.split_once('.'))
        .ok_or(())?;
    if id.is_empty()
        || !id.bytes().all(|b| b.is_ascii_digit())
        || hash.len() != 10
        || !hash
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    {
        return Err(());
    }
    let source = item["patchedSource"].as_str().ok_or(())?;
    let (original, hook) = source.split_once(MARKER).ok_or(())?;
    if !original.starts_with(&format!(
        "export const __rspack_esm_ids=[{id}];export const __webpack_modules__={{"
    )) || original.contains("__rspack_esm_runtime")
        || !hook.contains("window.__codexPlusNativeFastCompiled=\"v1\";")
        || hook.contains(MARKER)
    {
        return Err(());
    }
    Ok(Some(Registration {
        url,
        original,
        source,
    }))
}

fn matches_script(module: &Registration<'_>, frame: &str, event: &Value) -> bool {
    event["frameId"] == frame
        && event["resourceType"] == "Script"
        && event["request"]["url"] == module.url
        && event["request"]["method"] == "GET"
        && event["responseStatusCode"] == 200
        && event.get("responseErrorReason").is_none()
        && event.get("redirectedRequestId").is_none()
}

fn matches_original(body: &Value, expected: &str) -> bool {
    let Some(data) = body["body"].as_str() else {
        return false;
    };
    match body["base64Encoded"].as_bool() {
        Some(true) if data.len() == expected.len().div_ceil(3) * 4 => general_purpose::STANDARD
            .decode(data)
            .is_ok_and(|bytes| bytes == expected.as_bytes()),
        Some(false) => data == expected,
        _ => false,
    }
}

fn response_headers(event: &Value) -> Option<Vec<Value>> {
    let mut headers = Vec::new();
    for item in event["responseHeaders"].as_array()? {
        let name = item["name"].as_str()?.to_ascii_lowercase();
        // Keep the original MIME type and all browser security headers.
        if !matches!(
            name.as_str(),
            "content-length"
                | "content-encoding"
                | "transfer-encoding"
                | "etag"
                | "cache-control"
                | "last-modified"
        ) {
            headers.push(item.clone());
        }
    }
    headers.push(json!({"name":"Cache-Control","value":"no-store"}));
    Some(headers)
}

pub(super) fn reload(
    socket: &mut Socket,
    next: &mut u64,
    generation: u64,
    module: Registration<'_>,
    current: impl Fn() -> bool,
) -> Result<bool, String> {
    let tree = command(socket, next, "Page.getFrameTree", json!({}), generation)?;
    let frame = &tree["frameTree"]["frame"];
    let id = frame["id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or("Missing main frame")?;
    let loader = frame["loaderId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or("Missing loader")?;
    if !codex_connection::is_main_document(&json_str(frame, "url")) || !current() {
        return Ok(false);
    }
    let deadline = Instant::now() + TIMEOUT;
    let remaining = || deadline.saturating_duration_since(Instant::now());
    let result = (|| {
        finish_command(
            socket,
            next,
            "Fetch.enable",
            json!({"patterns":[
                {"urlPattern":module.url,"resourceType":"Script","requestStage":"Response"}
            ]}),
            Some(generation),
            remaining(),
        )?;
        if !current() {
            return Ok(false);
        }
        // The script event can arrive before the reload acknowledgement. Read
        // both here rather than dropping events in the generic command loop.
        *next += 1;
        let reload_id = *next;
        socket
            .send(WebSocketMessage::Text(
                json!({"id":reload_id,"method":"Page.reload",
            "params":{"ignoreCache":true, "loaderId":loader}})
                .to_string(),
            ))
            .map_err(|_| "Fast reload disconnected")?;
        while !remaining().is_zero() && GENERATION.load(Ordering::SeqCst) == generation {
            let message = match socket.read() {
                Ok(WebSocketMessage::Text(message)) => message,
                Ok(WebSocketMessage::Close(_)) => break,
                Ok(_) => continue,
                Err(tungstenite::Error::Io(e))
                    if matches!(
                        e.kind(),
                        std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                    ) =>
                {
                    continue
                }
                Err(_) => break,
            };
            let event: Value =
                serde_json::from_str(&message).map_err(|_| "Invalid Fast reload event")?;
            if event["id"] == reload_id && event.get("error").is_some() {
                break;
            }
            if event["method"] != "Fetch.requestPaused" {
                continue;
            }
            let paused = &event["params"];
            let request = paused["requestId"]
                .as_str()
                .ok_or("Missing local script ID")?;
            let installed = (|| {
                if !matches_script(&module, id, paused) || !current() {
                    return Ok(false);
                }
                let Some(headers) = response_headers(paused) else {
                    return Ok(false);
                };
                let body = finish_command(
                    socket,
                    next,
                    "Fetch.getResponseBody",
                    json!({"requestId":request}),
                    Some(generation),
                    remaining(),
                )?;
                if !matches_original(&body, module.original) || !current() || remaining().is_zero()
                {
                    return Ok(false);
                }
                finish_command(
                    socket,
                    next,
                    "Fetch.fulfillRequest",
                    json!({
                        "requestId":request, "responseCode":200, "responseHeaders":headers,
                        "body":general_purpose::STANDARD.encode(module.source),
                    }),
                    Some(generation),
                    remaining(),
                )?;
                Ok(true)
            })();
            if !matches!(installed, Ok(true)) {
                let _ = finish_command(
                    socket,
                    next,
                    "Fetch.continueRequest",
                    json!({"requestId":request}),
                    None,
                    Duration::from_secs(1),
                );
            }
            return installed;
        }
        Ok(false)
    })();
    // Never leave the document dependent on a response handler. On lost CDP
    // connections the caller closes this worker's dedicated session as well.
    finish_command(
        socket,
        next,
        "Fetch.disable",
        json!({}),
        None,
        Duration::from_secs(2),
    )?;
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    const CHUNK: &str = "app://-/assets/883398.ea23aa2318.js";
    const CONTENT: &str =
        "export const __rspack_esm_ids=[883398];export const __webpack_modules__={};";

    fn prepared() -> Value {
        json!({"ok":true, "version":1, "delivery":"local-rspack",
            "diagnostics":{"rewriters":{"fast":"patched"},"matches":{
                "ui-access":1,"request-access":1,"queue-default-access":1,"queue-explicit-access":1}},
            "modules":[{"url":CHUNK,"patchedSource":format!(
                "{CONTENT}{MARKER}window.__codexPlusNativeFastCompiled=\"v1\";}};")}]})
    }

    #[test]
    fn native_fast_registration_only_accepts_one_literal_local_chunk_with_unique_matches() {
        let mut value = prepared();
        assert_eq!(registration(&value).unwrap().unwrap().original, CONTENT);
        for url in [
            "https://example.invalid/assets/883398.ea23aa2318.js",
            "app://-/assets/*.ea23aa2318.js",
            "app://-/assets/883398.?.js",
            "app://-/assets/883398.ea23aa2318.js?a",
            "app://-/assets/111111.ea23aa2318.js",
            "app://-/assets/a/../883398.ea23aa2318.js",
        ] {
            value["modules"][0]["url"] = json!(url);
            assert!(registration(&value).is_err());
        }
        let mut value = prepared();
        value["diagnostics"]["matches"]["ui-access"] = json!(2);
        assert!(registration(&value).is_err());
        let mut value = prepared();
        value["modules"]
            .as_array_mut()
            .unwrap()
            .push(json!({"url":"app://-/assets/two.js","patchedSource":"x()"}));
        assert!(registration(&value).is_err());
        assert!(registration(&json!({})).unwrap().is_none());
    }

    fn paused() -> Value {
        json!({"requestId":"req","frameId":"main","resourceType":"Script",
            "request":{"url":CHUNK,"method":"GET"},"responseStatusCode":200,
            "responseHeaders":[{"name":"Content-Type","value":"text/javascript"},
                {"name":"Content-Security-Policy","value":"script-src 'self'"},
                {"name":"Content-Length","value":"73"}]})
    }

    #[test]
    fn native_fast_other_frames_redirects_and_different_bodies_are_not_modified() {
        let value = prepared();
        let module = registration(&value).unwrap().unwrap();
        for (key, other) in [
            ("frameId", json!("sub")),
            ("responseStatusCode", json!(302)),
            ("redirectedRequestId", json!("previous")),
            ("responseErrorReason", json!("Aborted")),
            ("resourceType", json!("Fetch")),
            ("request", json!({"url":CHUNK,"method":"POST"})),
            (
                "request",
                json!({"url":"https://example.invalid","method":"GET"}),
            ),
        ] {
            let mut event = paused();
            event[key] = other;
            assert!(!matches_script(&module, "main", &event));
        }
        assert!(matches_original(
            &json!({"body":CONTENT,"base64Encoded":false}),
            CONTENT
        ));
        assert!(!matches_original(
            &json!({"body":"changed","base64Encoded":false}),
            CONTENT
        ));
        assert!(!matches_original(
            &json!({"body":"invalid","base64Encoded":true}),
            CONTENT
        ));
    }

    #[test]
    fn native_fast_local_reload_handles_early_event_and_releases_unchanged_on_update() {
        let _guard = super::super::tests::TEST_LOCK.lock().unwrap();
        for changed in [false, true] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let target = format!(
                "ws://{}/devtools/page/local",
                listener.local_addr().unwrap()
            );
            let server = thread::spawn(move || {
                let mut socket = tungstenite::accept(listener.accept().unwrap().0).unwrap();
                let mut methods = vec![];
                while let Ok(WebSocketMessage::Text(request)) = socket.read() {
                    let call: Value = serde_json::from_str(&request).unwrap();
                    let method = json_str(&call, "method");
                    methods.push(method.clone());
                    let params = &call["params"];
                    let result = match method.as_str() {
                        "Page.getFrameTree" => {
                            json!({"frameTree":{"frame":{"url":"app://-/index.html",
                            "id":"main","loaderId":"current"}}})
                        }
                        "Fetch.enable" => {
                            assert_eq!(
                                params["patterns"],
                                json!([{"urlPattern":CHUNK,"resourceType":"Script",
                                "requestStage":"Response"}])
                            );
                            json!({})
                        }
                        "Page.reload" => {
                            assert_eq!(params["loaderId"], "current");
                            socket
                                .send(WebSocketMessage::Text(
                                    json!({"method":"Fetch.requestPaused",
                                "params":paused()})
                                    .to_string(),
                                ))
                                .unwrap();
                            json!({})
                        }
                        "Fetch.getResponseBody" => json!({"base64Encoded":true,
                            "body":general_purpose::STANDARD.encode(if changed {"updated"} else {CONTENT})}),
                        "Fetch.fulfillRequest" => {
                            assert!(!changed);
                            let bytes = general_purpose::STANDARD
                                .decode(params["body"].as_str().unwrap())
                                .unwrap();
                            assert_eq!(
                                String::from_utf8(bytes).unwrap(),
                                prepared()["modules"][0]["patchedSource"]
                            );
                            let headers = params["responseHeaders"].to_string();
                            assert!(
                                headers.contains("script-src 'self'")
                                    && headers.contains("no-store")
                                    && !headers.contains("Content-Length")
                            );
                            json!({})
                        }
                        "Fetch.continueRequest" => {
                            assert!(changed);
                            json!({})
                        }
                        "Fetch.disable" => json!({}),
                        _ => panic!("unexpected command {method}"),
                    };
                    socket
                        .send(WebSocketMessage::Text(
                            json!({"id":call["id"],"result":result}).to_string(),
                        ))
                        .unwrap();
                    if method == "Fetch.disable" {
                        break;
                    }
                }
                methods
            });
            let value = prepared();
            let module = registration(&value).unwrap().unwrap();
            let mut socket = connect(&target).unwrap();
            let installed = reload(
                &mut socket,
                &mut 0,
                GENERATION.load(Ordering::SeqCst),
                module,
                || true,
            );
            drop(socket);
            assert_eq!(
                server.join().unwrap(),
                vec![
                    "Page.getFrameTree",
                    "Fetch.enable",
                    "Page.reload",
                    "Fetch.getResponseBody",
                    if changed {
                        "Fetch.continueRequest"
                    } else {
                        "Fetch.fulfillRequest"
                    },
                    "Fetch.disable"
                ]
            );
            assert_eq!(installed.unwrap(), !changed);
        }
    }
}
