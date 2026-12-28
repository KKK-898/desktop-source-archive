//! The native runtime belongs to the main desktop document only. Quick Chat
//! can open its hidden prewarm document before the real window exists.
//! Compatibility reference: BigPizzaV3/CodexPlusPlus 5850ad3, cdp.rs.
use super::*;

pub(super) fn loopback_host(endpoint: &url::Url) -> Option<&str> {
    if endpoint.scheme() != "ws" || !endpoint.username().is_empty() || endpoint.password().is_some()
    {
        return None;
    }
    match endpoint.host_str()? {
        "127.0.0.1" => Some("127.0.0.1"),
        "[::1]" => Some("::1"),
        "localhost" => Some("localhost"),
        _ => None,
    }
}

pub(super) fn page_socket(address: &str, port: u16) -> bool {
    url::Url::parse(address).is_ok_and(|endpoint| {
        loopback_host(&endpoint).is_some()
            && endpoint.port_or_known_default() == Some(port)
            && endpoint
                .path()
                .strip_prefix("/devtools/page/")
                .is_some_and(|id| !id.is_empty() && !id.contains('/'))
    })
}

pub(super) fn is_main_document(address: &str) -> bool {
    let Ok(page) = url::Url::parse(address) else {
        return false;
    };
    if page.scheme() != "app"
        || page.host_str() != Some("-")
        || page.port().is_some()
        || !page.username().is_empty()
        || page.password().is_some()
        || !page.path().eq_ignore_ascii_case("/index.html")
    {
        return false;
    }
    // query_pairs decodes initialRoute once, including its own query/fragment.
    // Do not let a second route parameter hide a secondary window.
    !page.query_pairs().any(|(key, value)| {
        if !key.eq_ignore_ascii_case("initialRoute") {
            return false;
        }
        let route = value
            .split(['?', '#'])
            .next()
            .unwrap_or_default()
            .trim_matches('/')
            .to_ascii_lowercase();
        [
            "avatar-overlay",
            "spotlight",
            "chatgpt/quick-chat",
            "chatgpt/quick-chat-prewarm",
        ]
        .iter()
        .any(|name| {
            route == *name
                || route
                    .strip_prefix(name)
                    .is_some_and(|tail| tail.starts_with('/'))
        })
    })
}

// Persist the selected port independently of optional feature toggles. A
// companion restart must reconnect even if 9239 was busy at the last launch.
fn port_path() -> PathBuf {
    roaming_app_dir().join("codex-runtime-port")
}

pub(super) fn saved_port() -> Option<u16> {
    fs::read_to_string(port_path())
        .ok()?
        .trim()
        .parse::<u16>()
        .ok()
        .filter(|p| *p > 1)
}

pub(super) fn remember_port(port: u16) {
    if saved_port() != Some(port) && write_text_atomic(&port_path(), &port.to_string()).is_err() {
        log::warn!("无法保存本次 Codex 增强连接端口，下次启动时将重新检查。");
    }
}

// A process ID, a listening socket, and a loaded renderer are separate facts.
// This read-only probe never installs scripts, starts or closes an application.
pub(super) fn status() -> Value {
    let port = codex_runtime_debug_port();
    let revision = current_codex_runtime_revision();
    probe(port, revision, |socket| {
        let owner = codex_bridge_instance(socket)?;
        (port == codex_runtime_debug_port()
            && revision == current_codex_runtime_revision()
            && CODEX_CONFIGURE_ACTIVE.load(Ordering::Acquire) == 0)
            .then_some(owner)
    })
}

fn probe(port: u16, revision: u64, current_owner: impl FnOnce(&str) -> Option<String>) -> Value {
    let targets = match query_cdp_targets(port) {
        Ok(targets) => targets,
        Err(_) => {
            let running = !list_running_codex_app_dirs().is_empty();
            return json!({"connected": false, "debugPort": port,
                "reason": if running { "port-unavailable" } else { "not-running" }});
        }
    };
    let Ok(target) = pick_cdp_page_target(targets) else {
        return json!({"connected":false, "debugPort":port, "reason":"awaiting-main-page"});
    };
    let socket = target.web_socket_debugger_url.as_deref().unwrap_or_default();
    let ready = codex_session_delete_bridge_ready_script();
    let reply = cdp_evaluate_script(socket, &format!(
        "({{ url: location.href, revision: window.__GAOGE_RUNTIME_REVISION__ || '', \
          owner: ({ready}) ? window.__gaogeSessionDeleteBridgeRuntime.instance : null, \
          locale: window.__gaogeCodexLocaleRuntime?.status?.() }})"));
    let Ok(value) = reply else {
        return json!({"connected":false, "debugPort":port, "reason":"awaiting-renderer"});
    };
    let loaded = is_main_document(&json_str(&value, "url"))
        && json_str(&value, "revision") == codex_runtime_revision_token(revision);
    let current = loaded && current_owner(socket).is_some_and(|owner| {
        !owner.is_empty() && value["owner"].as_str() == Some(owner.as_str())
    });
    json!({"connected":current, "debugPort":port,
        "reason":if current { "connected" } else if loaded { "awaiting-bridge" } else { "awaiting-runtime" },
        "locale":if current { locale_state(&value["locale"]) } else { "pending" }})
}

pub(super) fn locale_state(status: &Value) -> &'static str {
    if status["version"].as_u64() != Some(codex_locale::VERSION) || json_bool(status, "disposed") {
        return "pending";
    }
    if !json_bool(status, "enabled") {
        return "disabled";
    }
    if json_bool(status, "ready") && !json_bool(status, "needsRestart") {
        return "applied";
    }
    if json_str(status, "reason") == "unsupported-native-renderer"
        || (json_str(status, "error") == "native-locale-settings-unavailable"
            && status["attempts"].as_u64().unwrap_or(0) >= 3)
    {
        return "unsupported";
    }
    "pending"
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn main_document_excludes_transient_windows_and_unrelated_pages() {
        let address = "app://-/index.html";
        for url in [
            "app://-/index.html?initialRoute=%2favatar-overlay",
            "app://-/index.html?initialRoute=/ChatGPT/Quick-Chat/",
            "app://-/index.html?initialRoute=%2Fchatgpt%2Fquick-chat-prewarm%3Ftheme%3Ddark",
            "app://-/index.html?initialRoute=%2Fchatgpt%2Fquick-chat%2F123",
            "app://-/index.html?initialRoute=/&INITIALROUTE=%2Fspotlight%23first",
            "app://-/index.html.extra",
            "file:///codex/index.html",
            "https://chatgpt.com/",
            "http://localhost:1234/",
            "app://other/index.html",
            "about:blank",
        ] {
            assert!(!is_main_document(url), "{url}");
        }
        assert!(is_main_document(address));
        assert!(is_main_document(
            "app://-/index.html?initialRoute=%2Fthread%2F123#chat"
        ));
    }

    #[test]
    fn socket_must_belong_to_this_local_page_port() {
        for host in ["127.0.0.1", "localhost", "[::1]"] {
            assert!(page_socket(
                &format!("ws://{host}:9239/devtools/page/A"),
                9239
            ));
        }
        for url in [
            "ws://127.0.0.1:9238/devtools/page/A",
            "ws://127.0.0.1:9239/devtools/browser/A",
            "ws://127.0.0.1:9239/devtools/page/",
            "ws://example.invalid:9239/devtools/page/A",
            "ws://user@localhost:9239/devtools/page/A",
        ] {
            assert!(!page_socket(url, 9239));
        }
    }

    #[test]
    fn companion_restart_restores_dynamic_port_without_feature_toggles() {
        crate::tests::with_temp_user_home("codex-connection", |_| {
            assert_eq!(restored_codex_debug_port(), CODEX_PLUGIN_CDP_DEBUG_PORT);
            set_codex_session_delete_enabled(true, Some(9241)).unwrap();
            assert_eq!(restored_codex_debug_port(), 9241);
            remember_port(51234);
            assert_eq!(restored_codex_debug_port(), 51234);
            set_codex_session_delete_enabled(false, None).unwrap();
            assert_eq!(restored_codex_debug_port(), 51234);
            write_text_atomic(&port_path(), "999999").unwrap();
            assert_eq!(restored_codex_debug_port(), CODEX_PLUGIN_CDP_DEBUG_PORT);
        });
    }

    #[test]
    fn locale_incompatibility_is_not_a_restart_instruction() {
        let value = json!({"version":codex_locale::VERSION,"enabled":true,
            "ready":false,"needsRestart":true,"reason":"unsupported-native-renderer"});
        let reply = codex_language_response(true, value);
        assert_eq!(reply["applied"], false);
        assert_eq!(reply["unsupported"], true);
        assert_eq!(reply["needsRestart"], false);
    }

    // Exercise real loopback HTTP discovery and the websocket handshake, with
    // no desktop process, model calls, user data or arbitrary port scanning.
    fn simulated_page(owner: Option<&str>, exception: bool) -> Value {
        let server = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = server.local_addr().unwrap().port();
        let socket = format!("ws://127.0.0.1:{port}/devtools/page");
        let worker = thread::spawn(move || {
            let (mut stream, _) = server.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            let mut request = [0; 4096];
            let count = stream.read(&mut request).unwrap();
            assert!(request[..count].starts_with(b"GET /json "));
            let response = json!([
                {"type":"page","url":"app://-/index.html?initialRoute=/chatgpt/quick-chat-prewarm",
                    "webSocketDebuggerUrl":format!("{socket}/prewarm")},
                {"type":"page","url":"app://-/index.html","webSocketDebuggerUrl":"ws://other.invalid/devtools/page/A"},
                {"type":"page","url":"app://-/index.html?initialRoute=/","webSocketDebuggerUrl":format!("{socket}/main")}
            ]).to_string();
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{}",
                response.len(),
                response
            )
            .unwrap();
            drop(stream);
            let (stream, _) = server.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            let mut ws = tungstenite::accept_hdr(
                stream,
                |req: &tungstenite::handshake::server::Request, response| {
                    assert_eq!(req.uri().path(), "/devtools/page/main");
                    Ok(response)
                },
            )
            .unwrap();
            let request: Value =
                serde_json::from_str(ws.read().unwrap().to_text().unwrap()).unwrap();
            assert_eq!(request["method"], "Runtime.evaluate");
            let mut response = json!({"id": request["id"], "result":{"result":{"value":{
                "revision":codex_runtime_revision_token(81), "url":"app://-/index.html", "owner":"worker-a",
                "locale":{"version":codex_locale::VERSION,"enabled":true,"ready":true}
            }}}});
            if exception {
                response["result"]["exceptionDetails"] = json!({"text":"sensitive"});
            }
            ws.send(WebSocketMessage::Text(response.to_string()))
                .unwrap();
        });
        let result = probe(port, 81, |socket| {
            assert!(socket.ends_with("/devtools/page/main"));
            owner.map(str::to_owned)
        });
        worker.join().unwrap();
        result
    }

    #[test]
    fn startup_requires_a_current_main_document_with_a_live_runtime() {
        let ready = simulated_page(Some("worker-a"), false);
        assert_eq!(ready["connected"], true);
        assert_eq!(ready["locale"], "applied");
        for owner in [None, Some("worker-b")] {
            let stale = simulated_page(owner, false);
            assert_eq!(stale["connected"], false);
            assert_eq!(stale["reason"], "awaiting-bridge");
            assert_eq!(stale["locale"], "pending");
            assert!(!stale.to_string().contains("worker-"));
        }
        let error = simulated_page(Some("worker-a"), true);
        assert_eq!(error["reason"], "awaiting-renderer");
        assert!(!error.to_string().contains("sensitive"));
    }
}
