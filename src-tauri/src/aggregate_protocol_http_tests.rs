//! Real loopback HTTP tests for the complete aggregate routing/translation path.
//! Every socket uses an OS-assigned local port. Credentials are inert fixtures;
//! no user homes, saved accounts, configs, or external endpoints are accessed.
use super::*;
use crate::aggregate_protocol::Protocol;
use std::net::Shutdown;
use std::sync::mpsc;

#[derive(Debug)]
struct CapturedRequest {
    path: String,
    headers: HashMap<String, String>,
    body: Value,
}
struct MockUpstream {
    url: String,
    captured: mpsc::Receiver<CapturedRequest>,
    worker: std::thread::JoinHandle<()>,
}
fn read_mock_request(stream: &mut TcpStream) -> CapturedRequest {
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    let mut bytes = Vec::new();
    let mut buffer = [0u8; 4096];
    let end = loop {
        let n = stream.read(&mut buffer).unwrap();
        assert!(n > 0, "upstream request closed before headers");
        bytes.extend_from_slice(&buffer[..n]);
        if let Some(i) = bytes.windows(4).position(|w| w == b"\r\n\r\n") {
            break i + 4;
        }
        assert!(bytes.len() < 128 * 1024);
    };
    let header = std::str::from_utf8(&bytes[..end]).unwrap();
    let mut lines = header.split("\r\n");
    let first = lines.next().unwrap();
    assert!(first.starts_with("POST "));
    let path = first.split_whitespace().nth(1).unwrap().to_owned();
    let headers = lines
        .filter_map(|l| l.split_once(':'))
        .map(|(k, v)| (k.to_ascii_lowercase(), v.trim().to_owned()))
        .collect::<HashMap<_, _>>();
    let length = headers
        .get("content-length")
        .unwrap()
        .parse::<usize>()
        .unwrap();
    assert!(length < 1024 * 1024);
    while bytes.len() - end < length {
        let n = stream.read(&mut buffer).unwrap();
        assert!(n > 0);
        bytes.extend_from_slice(&buffer[..n]);
    }
    CapturedRequest {
        path,
        headers,
        body: serde_json::from_slice(&bytes[end..end + length]).unwrap(),
    }
}
fn mock(status: u16, content_type: &str, body: String, truncate: bool) -> MockUpstream {
    mock_with_headers(status, content_type, &[], body, truncate)
}

fn mock_with_headers(status: u16, content_type: &str, headers: &[(&str, &str)], body: String, truncate: bool) -> MockUpstream {
    let additional_headers = headers.iter().map(|(name, value)| format!("{name}: {value}\r\n")).collect::<String>();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    listener.set_nonblocking(true).unwrap();
    let (tx, captured) = mpsc::channel();
    let content_type = content_type.to_owned();
    let worker = std::thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut socket = loop {
            match listener.accept() {
                Ok((s, _)) => break s,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    assert!(
                        Instant::now() < deadline,
                        "router never contacted loopback upstream"
                    );
                    std::thread::sleep(Duration::from_millis(5));
                }
                Err(e) => panic!("accept: {e}"),
            }
        };
        // Windows may inherit nonblocking mode from the listener.
        socket.set_nonblocking(false).unwrap();
        socket
            .set_write_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        tx.send(read_mock_request(&mut socket)).unwrap();
        let head=format!("HTTP/1.1 {status} Mock\r\nContent-Type: {content_type}\r\n{additional_headers}Content-Length: {}\r\nConnection: close\r\n\r\n",body.len()+if truncate{77}else{0});
        socket.write_all(head.as_bytes()).unwrap();
        for chunk in body.as_bytes().chunks(7) {
            if socket.write_all(chunk).is_err() {
                break;
            }
        }
        let _ = socket.flush();
        let _ = socket.shutdown(Shutdown::Both);
    });
    MockUpstream {
        url: format!("http://127.0.0.1:{port}/v1"),
        captured,
        worker,
    }
}
fn fixture_route(protocol: Protocol, url: &str) -> AggregateProviderRoute {
    AggregateProviderRoute {
        source: Default::default(),
        provider_id: if protocol == Protocol::AnthropicMessages {
            "anthropic".into()
        } else {
            "openai".into()
        },
        provider_name: "Loopback fixture".into(),
        upstream_platform: if protocol == Protocol::AnthropicMessages {
            "anthropic".into()
        } else {
            "openai".into()
        },
        group_id: "fixture".into(),
        group_name: "Fixture".into(),
        group_rate_text: String::new(),
        public_model: "gaoge/fixture/group/test".into(),
        upstream_model: if protocol == Protocol::AnthropicMessages {
            "claude-opus-4-8".into()
        } else {
            "gpt-5.6-sol".into()
        },
        base_url: url.into(),
        api_key: "fixture-upstream-key".into(),
        protocol,
        model_config: json!({"fast":"supported"}),
    }
}
fn fixture_payload(route: &AggregateProviderRoute, stream: bool) -> Value {
    json!({"model":route.public_model,"stream":stream,"instructions":"Fixture instruction.","input":[{"role":"user","content":"Run pwd."}],"tools":[{"type":"namespace","name":"functions","tools":[{"type":"function","name":"run","parameters":{"type":"object","properties":{"command":{"type":"string"}},"required":["command"]}}]}]})
}
fn invoke(
    route: AggregateProviderRoute,
    path: &str,
    payload: Value,
) -> (Result<(), String>, Vec<u8>) {
    invoke_with_read_timeout(route, path, payload, Duration::from_secs(10))
}
fn invoke_with_read_timeout(
    route: AggregateProviderRoute,
    path: &str,
    payload: Value,
    read_timeout: Duration,
) -> (Result<(), String>, Vec<u8>) {
    let state = AggregateLoginState {
        enabled: true,
        router_port: 1,
        router_token: "fixture-local-router-token".into(),
        default_model: route.public_model.clone(),
        default_model_origin: "user".into(),
        speed_mode: "standard".into(),
        official_account_key: String::new(),
        routes: vec![route],
        recovery_models: Vec::new(),
        updated_at: 0,
    };
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let mut client = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
    client
        .set_read_timeout(Some(read_timeout))
        .unwrap();
    let (mut writer, _) = listener.accept().unwrap();
    writer
        .set_write_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    let reader = std::thread::spawn(move || {
        let mut out = Vec::new();
        client.read_to_end(&mut out).unwrap();
        out
    });
    let headers = HashMap::from([
        (
            "authorization".into(),
            "Bearer fixture-local-router-token".into(),
        ),
        ("x-api-key".into(), "fixture-local-router-token".into()),
        (
            "chatgpt-account-id".into(),
            "fixture-official-account".into(),
        ),
        ("anthropic-beta".into(), "fixture-unrelated-beta".into()),
        ("x-request-id".into(), "fixture-request-id".into()),
    ]);
    let result = crate::tests::with_temp_user_home("aggregate-http", |_| {
        forward_aggregate_response_request(
            &mut writer,
            path,
            &headers,
            &serde_json::to_vec(&payload).unwrap(),
            &state,
        )
    });
    let _ = writer.shutdown(Shutdown::Write);
    drop(writer);
    (result, reader.join().unwrap())
}
fn split_reply(bytes: &[u8]) -> (&str, &[u8]) {
    let i = bytes
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .expect("HTTP headers");
    (std::str::from_utf8(&bytes[..i]).unwrap(), &bytes[i + 4..])
}
fn sse(data: Value) -> String {
    format!("data: {data}\n\n")
}
fn response_events(bytes: &[u8]) -> Vec<Value> {
    let (_, body) = split_reply(bytes);
    std::str::from_utf8(body)
        .unwrap()
        .lines()
        .filter_map(|l| l.strip_prefix("data: "))
        .map(|v| serde_json::from_str(v).unwrap())
        .collect()
}
fn finish_mock(mock: MockUpstream) -> CapturedRequest {
    let request = mock.captured.recv_timeout(Duration::from_secs(5)).unwrap();
    mock.worker.join().unwrap();
    request
}

fn gemini_route(base: &str) -> AggregateProviderRoute {
    AggregateProviderRoute {
        provider_id: "gemini".into(),
        upstream_platform: "gemini".into(),
        public_model: "gaoge/gemini/46/gemini-4-neon".into(),
        upstream_model: "gemini-4-neon".into(),
        ..fixture_route(Protocol::GeminiGenerateContent, base)
    }
}

#[test]
fn aggregate_protocol_http_gemini_chat_uses_relay_and_replays_saved_native_tools() {
    let upstream = mock(200, "text/event-stream", format!("{}{}data: [DONE]\n\n",
        sse(json!({"id":"chat_fixture","choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":null}]})),
        sse(json!({"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}))), false);
    let route = AggregateProviderRoute {
        protocol: Protocol::GeminiChatCompletions,
        ..gemini_route(&upstream.url)
    };
    let encoded = base64::engine::general_purpose::STANDARD.encode(json!({
        "protocol":"geminiGenerateContent","model":route.upstream_model,"name":"sample__read",
        "id":null,"nonce":"prior-native-call-1","thoughtSignature":"test-signature"
    }).to_string());
    let native_id = format!("gaoge-protocol:v1:{encoded}");
    let payload = json!({"model":route.public_model,"stream":true,"reasoning":{"effort":"high"},
        "tools":[{"type":"web_search"},{"type":"namespace","name":"sample","tools":[
            {"type":"function","name":"read","parameters":{"type":"object","properties":{}}}]}],
        "input":[{"role":"user","content":"Read the sample."},
            {"type":"function_call","call_id":native_id,"name":"read","namespace":"sample","arguments":"{}"},
            {"type":"function_call_output","call_id":native_id,"output":"fixture output"}]});
    let (result, bytes) = invoke(route, "/v1/responses", payload);
    result.unwrap();
    let sent = finish_mock(upstream);
    assert_eq!(sent.path, "/v1/chat/completions");
    assert_eq!(sent.headers["authorization"], "Bearer fixture-upstream-key");
    assert!(!sent.headers.contains_key("x-goog-api-key"));
    assert_eq!(sent.body["model"], "gemini-4-neon");
    assert_eq!(sent.body["reasoning_effort"], "high");
    assert_eq!(sent.body["tools"].as_array().unwrap().len(), 1);
    let call = &sent.body["messages"][1]["tool_calls"][0];
    assert_eq!(call["extra_content"]["google"]["thought_signature"], "test-signature");
    assert_eq!(call["function"]["name"], "sample__read");
    assert!(call["id"].as_str().unwrap().starts_with("call_"));
    assert_eq!(sent.body["messages"][2]["tool_call_id"], call["id"]);
    let events = response_events(&bytes);
    assert!(events.iter().any(|e| e["type"] == "response.output_text.delta" && e["delta"] == "OK"));
    assert_eq!(events.last().unwrap()["type"], "response.completed");
}

#[test]
fn aggregate_protocol_http_gemini_stream_then_tool_result() {
    let first = sse(json!({"candidates":[{"content":{"parts":[
        {"functionCall":{"name":"functions__run","args":{"command":"pwd"}},"thoughtSignature":"fixture-signature"}
    ]},"finishReason":"STOP"}],"usageMetadata":{"totalTokenCount":10}}));
    let upstream = mock(200, "text/event-stream", first, false);
    let route = gemini_route(&format!("{}/antigravity", upstream.url.trim_end_matches("/v1")));
    let mut payload = fixture_payload(&route, true);
    let (result, bytes) = invoke(route, "/v1/responses", payload.clone());
    assert!(result.is_ok(), "{result:?}");
    let sent = finish_mock(upstream);
    assert_eq!(sent.path, "/antigravity/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse");
    assert_eq!(sent.headers["x-goog-api-key"], "fixture-upstream-key");
    assert!(!sent.headers.contains_key("authorization"));
    assert!(!sent.headers.contains_key("x-api-key"));
    assert_eq!(sent.body["contents"][0]["parts"][0]["text"], "Run pwd.");
    let events = response_events(&bytes);
    let terminal = events.last().unwrap();
    assert_eq!(terminal["type"], "response.completed");
    let call = &terminal["response"]["output"][0];
    assert_eq!(call["namespace"], "functions");
    assert_eq!(call["name"], "run");
    payload["input"].as_array_mut().unwrap().extend([
        call.clone(),
        json!({"type":"function_call_output","call_id":call["call_id"],"output":"/project"}),
    ]);
    payload["stream"] = json!(false);
    let upstream = mock(200, "application/json", json!({"candidates":[{
        "content":{"parts":[{"text":"/project"}]}, "finishReason":"STOP"
    }]}).to_string(), false);
    let route = gemini_route(&upstream.url);
    let (result, bytes) = invoke(route, "/v1/responses", payload);
    assert!(result.is_ok(), "{result:?}");
    let sent = finish_mock(upstream);
    assert_eq!(sent.path, "/v1beta/models/gemini-4-neon:generateContent");
    assert_eq!(sent.body["contents"][1]["parts"][0]["thoughtSignature"], "fixture-signature");
    assert_eq!(sent.body["contents"][2]["parts"][0]["functionResponse"]["name"], "functions__run");
    let response: Value = serde_json::from_slice(split_reply(&bytes).1).unwrap();
    assert_eq!(response["output"][0]["content"][0]["text"], "/project");
}

/// Explicit smoke test for a configured relay group. The regular suite stays offline.
#[test]
#[ignore]
fn aggregate_gemini_live_text() {
    let base = std::env::var("GAOGE_VERIFY_GEMINI_BASE_URL").expect("set the relay URL");
    let mut route = gemini_route(&base);
    route.group_id = "46".into();
    route.api_key = std::env::var("GAOGE_VERIFY_GEMINI_GROUP_KEY").expect("set the group key");
    route.upstream_model = std::env::var("GAOGE_VERIFY_GEMINI_MODEL").expect("set the model");
    // The isolated CLI harness can feed its synthetic first turn through stdin
    // and consume the exact Responses event stream without accessing secrets.
    let cli = std::env::var("GAOGE_VERIFY_GEMINI_SYNTHETIC_STDIN").as_deref() == Ok("1");
    let payload = if cli {
        let body: Value = serde_json::from_reader(std::io::stdin().lock()).expect("synthetic CLI JSON");
        assert_eq!(body["model"], route.public_model);
        assert_eq!(body["stream"], true);
        body
    } else {
        json!({"model":route.public_model,"stream":true,"input":"Reply with just OK.",
            "tools":[{"type":"function","name":"get_weather","description":"Get the weather for a city.",
                "parameters":{"type":"object","properties":{"city":{"type":"string"}},"required":["city"]}}],
            "max_output_tokens":256})
    };
    let (result, bytes) = invoke_with_read_timeout(route, "/v1/responses", payload, Duration::from_secs(90));
    assert!(result.is_ok(), "aggregate request failed before the upstream reply");
    let (head, body) = split_reply(&bytes);
    let status = head.lines().next().unwrap_or_default();
    if !status.starts_with("HTTP/1.1 200") {
        let error: Value = serde_json::from_slice(body).unwrap_or(Value::Null);
        let code = error["error"]["status"].as_str().unwrap_or("no status detail");
        panic!("Gemini relay returned {status} ({code})");
    }
    let events = response_events(&bytes);
    let terminal = events.last().expect("missing Responses stream events");
    let delta = events.iter().filter(|v| v["type"] == "response.output_text.delta")
        .filter_map(|v| v["delta"].as_str()).collect::<String>();
    if cli {
        println!("GAOGE_SYNTHETIC_SSE={}", serde_json::to_string(std::str::from_utf8(body).expect("SSE text")).unwrap());
    }
    assert_eq!(terminal["type"], "response.completed");
    assert!(!delta.trim().is_empty(), "missing streamed Gemini text");
    println!("{status}, response.completed, text={}", delta.trim().chars().take(60).collect::<String>());
}

#[test]
fn aggregate_protocol_http_responses_keeps_native_wire_bytes() {
    let wire="event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_native\",\"output\":[],\"status\":\"completed\"}}\n\n";
    let upstream = mock(200, "text/event-stream", wire.into(), false);
    let route = fixture_route(Protocol::Responses, &upstream.url);
    let payload = fixture_payload(&route, true);
    let (result, reply) = invoke(route, "/v1/responses", payload);
    assert!(result.is_ok(), "{result:?}");
    assert_eq!(split_reply(&reply).1, wire.as_bytes());
    let captured = finish_mock(upstream);
    assert_eq!(captured.path, "/v1/responses");
    assert_eq!(captured.body["model"], "gpt-5.6-sol");
    assert_eq!(
        captured.headers["authorization"],
        "Bearer fixture-upstream-key"
    );
    assert!(captured.body.get("messages").is_none());
}
#[test]
fn aggregate_responses_http_standard_fast_standard_follows_each_turn() {
    crate::tests::with_temp_user_home("aggregate-http-fast-switch", |_| {
        let mut route = fixture_route(Protocol::Responses, "");
        route.upstream_model = "gpt-6.2-sol".into();
        let mut state = default_aggregate_login_state();
        state.enabled = true;
        state.default_model = route.public_model.clone();
        state.speed_mode = "fast".into();
        state.routes = vec![route];

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        for requested_tier in [None, Some("priority"), None] {
            let response = json!({"id":"resp_test","object":"response","status":"completed","output":[]});
            let upstream = mock(200, "application/json", response.to_string(), false);
            state.routes[0].base_url = upstream.url.clone();
            let mut payload = fixture_payload(&state.routes[0], false);
            if let Some(tier) = requested_tier {
                payload["service_tier"] = json!(tier);
            }
            let mut client = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
            let (mut stream, _) = listener.accept().unwrap();
            forward_aggregate_response_request(
                &mut stream,
                "/v1/responses",
                &HashMap::new(),
                &serde_json::to_vec(&payload).unwrap(),
                &state,
            )
            .unwrap();
            stream.shutdown(Shutdown::Write).unwrap();
            let mut reply = String::new();
            client.read_to_string(&mut reply).unwrap();
            let captured = finish_mock(upstream);
            assert_eq!(captured.path, "/v1/responses");
            assert_eq!(captured.body["model"], "gpt-6.2-sol");
            assert_eq!(
                captured.body.get("service_tier"),
                requested_tier.map(|tier| json!(tier)).as_ref()
            );
            assert!(reply.starts_with("HTTP/1.1 200"));
        }
    });
}

#[test]
fn aggregate_protocol_http_chat_maps_route_auth_priority_and_namespace_stream() {
    let wire = sse(
        json!({"id":"chat_fixture","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"tool_fixture","type":"function","function":{"name":"functions__run","arguments":"{\"command\":"}}]}}]}),
    ) + &sse(
        json!({"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\"pwd\"}"}}]},"finish_reason":"tool_calls"}]}),
    ) + &sse(json!({"choices":[],"usage":{"prompt_tokens":9,"completion_tokens":4}}))
        + "data: [DONE]\n\n";
    let upstream = mock(200, "text/event-stream; charset=utf-8", wire, false);
    let route = fixture_route(Protocol::ChatCompletions, &upstream.url);
    let mut payload = fixture_payload(&route, true);
    payload["service_tier"] = json!("fast");
    let (result, reply) = invoke(route, "/v1/responses", payload);
    assert!(result.is_ok(), "{result:?}");
    let captured = finish_mock(upstream);
    assert_eq!(captured.path, "/v1/chat/completions");
    assert_eq!(captured.body["model"], "gpt-5.6-sol");
    assert_eq!(captured.body["service_tier"], "priority");
    assert_eq!(
        captured.body["tools"][0]["function"]["name"],
        "functions__run"
    );
    assert_eq!(
        captured.headers["authorization"],
        "Bearer fixture-upstream-key"
    );
    assert!(!captured.headers.contains_key("x-api-key"));
    assert!(!captured.headers.contains_key("chatgpt-account-id"));
    assert!(!captured.headers.contains_key("anthropic-beta"));
    assert_eq!(captured.headers["x-request-id"], "fixture-request-id");
    let events = response_events(&reply);
    let final_response = &events.last().unwrap()["response"];
    assert_eq!(final_response["status"], "completed");
    assert_eq!(final_response["output"][0]["namespace"], "functions");
    assert_eq!(final_response["output"][0]["name"], "run");
    assert_eq!(final_response["output"][0]["call_id"], "tool_fixture");
    assert_eq!(final_response["usage"]["total_tokens"], 13);
}
#[test]
fn aggregate_protocol_http_anthropic_headers_and_multiturn_tools_are_native() {
    let body=json!({"id":"msg_fixture","type":"message","role":"assistant","content":[{"type":"text","text":"The folder is /project."}],"stop_reason":"end_turn","usage":{"input_tokens":10,"output_tokens":5}}).to_string();
    let upstream = mock(200, "application/json", body, false);
    let route = fixture_route(Protocol::AnthropicMessages, &upstream.url);
    let mut payload = fixture_payload(&route, false);
    payload["input"].as_array_mut().unwrap().extend([json!({"type":"function_call","namespace":"functions","name":"run","call_id":"call_round_1","arguments":"{\"command\":\"pwd\"}"}),json!({"type":"function_call_output","call_id":"call_round_1","output":"/project"})]);
    let (result, reply) = invoke(route, "/responses", payload);
    assert!(result.is_ok(), "{result:?}");
    let captured = finish_mock(upstream);
    assert_eq!(captured.path, "/v1/messages");
    assert_eq!(captured.headers["x-api-key"], "fixture-upstream-key");
    assert_eq!(captured.headers["anthropic-version"], "2023-06-01");
    assert!(!captured.headers.contains_key("authorization"));
    assert!(!captured.headers.contains_key("chatgpt-account-id"));
    assert!(!format!("{captured:?}").contains("fixture-local-router-token"));
    assert_eq!(
        captured.body["messages"][1]["content"][0]["type"],
        "tool_use"
    );
    assert_eq!(
        captured.body["messages"][1]["content"][0]["id"],
        "call_round_1"
    );
    assert_eq!(
        captured.body["messages"][2]["content"][0]["tool_use_id"],
        "call_round_1"
    );
    let reply: Value = serde_json::from_slice(split_reply(&reply).1).unwrap();
    assert_eq!(reply["object"], "response");
    assert_eq!(
        reply["output"][0]["content"][0]["text"],
        "The folder is /project."
    );
    assert_eq!(reply["usage"]["total_tokens"], 15);
}
#[test]
fn aggregate_protocol_http_json_fallback_becomes_complete_sse() {
    let body=json!({"id":"chat_json","choices":[{"message":{"content":"JSON despite stream flag"},"finish_reason":"stop"}],"usage":{"prompt_tokens":2,"completion_tokens":3}}).to_string();
    let upstream = mock(200, "application/json", body, false);
    let route = fixture_route(Protocol::ChatCompletions, &upstream.url);
    let payload = fixture_payload(&route, true);
    let (result, reply) = invoke(route, "/responses", payload);
    assert!(result.is_ok(), "{result:?}");
    finish_mock(upstream);
    assert!(split_reply(&reply)
        .0
        .to_ascii_lowercase()
        .contains("content-type: text/event-stream"));
    let events = response_events(&reply);
    assert_eq!(events[0]["type"], "response.created");
    assert!(events
        .iter()
        .any(|e| e["type"] == "response.output_text.delta"));
    assert_eq!(events.last().unwrap()["type"], "response.completed");
    assert_eq!(
        events.last().unwrap()["response"]["usage"]["total_tokens"],
        5
    );
}
#[test]
fn aggregate_protocol_http_errors_preserve_status_and_never_append_second_head() {
    let body =
        json!({"error":{"message":"fixture rejected","type":"authentication_error"}}).to_string();
    let upstream = mock(401, "application/json", body.clone(), false);
    let route = fixture_route(Protocol::ChatCompletions, &upstream.url);
    let payload = fixture_payload(&route, true);
    let (result, reply) = invoke(route, "/responses", payload);
    assert!(result.is_ok());
    finish_mock(upstream);
    assert!(split_reply(&reply).0.starts_with("HTTP/1.1 401"));
    let error: Value = serde_json::from_slice(split_reply(&reply).1).unwrap();
    assert_eq!(error["error"]["status"], 401);
    let message = error["error"]["message"].as_str().unwrap();
    assert!(message.contains("fixture rejected") && message.contains("Loopback fixture"));
    assert_eq!(
        String::from_utf8_lossy(&reply).matches("HTTP/1.1").count(),
        1
    );
    // A truncated Gemini error body still yields a complete local explanation.
    let upstream = mock(401, "application/json", body.clone(), true);
    let route = gemini_route(&upstream.url);
    let payload = fixture_payload(&route, false);
    let (result, reply) = invoke(route, "/responses", payload);
    finish_mock(upstream);
    result.unwrap();
    let (head, safe_body) = split_reply(&reply);
    assert!(head.starts_with("HTTP/1.1 401"));
    let error: Value = serde_json::from_slice(safe_body).unwrap();
    assert_eq!(error["error"]["status"], 401);
    assert_eq!(error["error"]["code"], "gemini_upstream_http_error");
    for (truncate, tail, expected) in [
        (false, "", "response.failed"),
        (true, "", "response.failed"),
        (false, "data: {invalid}\n\n", "response.failed"),
    ] {
        let wire =
            sse(json!({"choices":[{"delta":{"content":"partial"},"finish_reason":null}]})) + tail;
        let upstream = mock(200, "text/event-stream", wire, truncate);
        let route = fixture_route(Protocol::ChatCompletions, &upstream.url);
        let payload = fixture_payload(&route, true);
        let (result, reply) = invoke(route, "/responses", payload);
        assert!(
            result.is_ok(),
            "SSE failure must be consumed after headers: {result:?}"
        );
        finish_mock(upstream);
        assert_eq!(
            String::from_utf8_lossy(&reply).matches("HTTP/1.1").count(),
            1
        );
        let events = response_events(&reply);
        assert_eq!(events.last().unwrap()["type"], expected);
        assert!(!events.iter().any(|e| e["type"] == "response.completed"));
    }
}
#[test]
fn aggregate_protocol_http_compact_rejection_never_contacts_upstream() {
    for protocol in [Protocol::ChatCompletions, Protocol::AnthropicMessages, Protocol::GeminiGenerateContent] {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let route = fixture_route(
            protocol,
            &format!("http://{}/v1", listener.local_addr().unwrap()),
        );
        let payload = fixture_payload(&route, false);
        let (result, reply) = invoke(route, "/v1/responses/compact", payload);
        assert!(result.unwrap_err().contains("compact"));
        let (head, body) = split_reply(&reply);
        assert!(head.starts_with("HTTP/1.1 400"));
        let error: Value = serde_json::from_slice(body).unwrap();
        assert!(error["error"]["message"].as_str().unwrap().contains("compact"));
        assert!(matches!(listener.accept(),Err(e) if e.kind()==std::io::ErrorKind::WouldBlock));
    }
}
#[test]
fn aggregate_protocol_http_chat_developer_and_tool_images_remain_ordered() {
    let body=json!({"choices":[{"message":{"content":"I can see both outputs"},"finish_reason":"stop"}]}).to_string();
    let upstream = mock(200, "application/json", body, false);
    let route = fixture_route(Protocol::ChatCompletions, &upstream.url);
    let mut payload = fixture_payload(&route, false);
    payload["input"] = json!([{"role":"developer","content":"Fixture developer rule"},{"role":"user","content":"Inspect images"},{"type":"function_call","namespace":"functions","name":"run","call_id":"tool_a","arguments":"{}"},{"type":"function_call","namespace":"functions","name":"run","call_id":"tool_b","arguments":"{}"},{"type":"function_call_output","call_id":"tool_a","output":[{"type":"input_text","text":"First tool"},{"type":"input_image","image_url":"https://images.invalid/a.png"}]},{"type":"function_call_output","call_id":"tool_b","output":"Second tool"}]);
    let (result, _) = invoke(route, "/responses", payload);
    assert!(result.is_ok(), "{result:?}");
    let captured = finish_mock(upstream);
    let messages = captured.body["messages"].as_array().unwrap();
    assert!(!messages.iter().any(|m| m["role"] == "developer"));
    let tool_rows = messages
        .iter()
        .enumerate()
        .filter(|(_, m)| m["role"] == "tool")
        .collect::<Vec<_>>();
    assert_eq!(tool_rows.len(), 2);
    assert_eq!(tool_rows[1].0, tool_rows[0].0 + 1);
    let picture = &messages[tool_rows[1].0 + 1];
    assert_eq!(picture["role"], "user");
    assert_eq!(
        picture["content"][1]["image_url"]["url"],
        "https://images.invalid/a.png"
    );
    assert_eq!(tool_rows[0].1["content"][0]["text"], "First tool");
}
#[test]
fn aggregate_protocol_http_unknown_anthropic_tool_becomes_failure_not_panic() {
    let body = format!(
        "event: message_start\ndata: {}\n\nevent: content_block_start\ndata: {}\n\n",
        json!({"message":{"id":"msg_unknown","usage":{}}}),
        json!({"index":0,"content_block":{"type":"tool_use","id":"unknown_call","name":"not_declared","input":{}}})
    );
    let upstream = mock(200, "text/event-stream", body, false);
    let route = fixture_route(Protocol::AnthropicMessages, &upstream.url);
    let payload = fixture_payload(&route, true);
    let (result, reply) = invoke(route, "/responses", payload);
    assert!(
        result.is_ok(),
        "conversion error must be contained: {result:?}"
    );
    finish_mock(upstream);
    assert_eq!(
        String::from_utf8_lossy(&reply).matches("HTTP/1.1").count(),
        1
    );
    assert_eq!(
        response_events(&reply).last().unwrap()["type"],
        "response.failed"
    );
}
#[test]
fn aggregate_protocol_http_chat_keeps_custom_prefix_and_api_version() {
    let body = json!({"choices":[{"message":{"content":"ok"},"finish_reason":"stop"}]}).to_string();
    let upstream = mock(200, "application/json", body, false);
    let base = upstream.url.trim_end_matches("/v1").to_owned() + "/v2/coding?api-version=fixture";
    let route = fixture_route(Protocol::ChatCompletions, &base);
    let payload = fixture_payload(&route, false);
    let (result, _) = invoke(route, "/responses?local=must-not-forward", payload);
    assert!(result.is_ok(), "{result:?}");
    let captured = finish_mock(upstream);
    assert_eq!(
        captured.path,
        "/v2/coding/chat/completions?api-version=fixture"
    );
}

#[test]
fn gemini_panel_latency_uses_native_auth_and_requires_visible_output() {
    for (prefix, parts, finish, expected_error) in [
        ("", json!([{"text":"OK"}]), "STOP", None),
        ("/antigravity", json!([{"text":"private summary","thought":true},{"text":"  "}]), "STOP", Some("没有返回可用文本")),
        ("", json!([]), "STOP", Some("未返回对话内容")),
        ("", json!([{"text":"partial"}]), "MAX_TOKENS", Some("MAX_TOKENS")),
    ] {
        let model = "gemini-4-neon";
        let payload = json!({"candidates":[{"content":{"role":"model","parts":parts},"finishReason":finish}]});
        let upstream = mock(200, "application/json", payload.to_string(), false);
        let origin = upstream.url.trim_end_matches("/v1");
        let path = format!("{prefix}/v1beta/models/{model}:generateContent");
        let expected_endpoint = format!("{origin}{path}");
        let result = tauri::async_runtime::block_on(gaoge_test_provider_latency(json!({
            "tool":"claude","baseUrl":format!("{origin}{prefix}"),"wireApi":"geminiGenerateContent",
            "apiKey":"fixture-panel-key","model":model
        })));
        let sent = finish_mock(upstream);
        assert_eq!(sent.path, path);
        assert_eq!(sent.headers.get("x-goog-api-key").map(String::as_str), Some("fixture-panel-key"));
        assert!(!sent.headers.contains_key("authorization"));
        assert!(!sent.headers.contains_key("x-api-key"));
        assert_eq!(sent.body["contents"][0]["role"], "user");
        assert!(!sent.body["contents"][0]["parts"][0]["text"].as_str().unwrap().is_empty());
        if let Some(reason) = expected_error {
            assert!(result.unwrap_err().contains(reason));
        } else {
            let response = result.unwrap();
            assert_eq!(response["ok"], true);
            assert_eq!(response["endpoint"], expected_endpoint);
            assert_eq!(response["modelUsed"], model);
        }
    }
}

#[test]
fn aggregate_gemini_http_error_only_forwards_normalized_retry_advice() {
    use reqwest::header::{HeaderMap, HeaderValue, RETRY_AFTER};
    for (raw, expected) in [
        ("00060", Some("60")),
        ("Tue, 15 Nov 1994 10:12:31 +0200 (private-upstream-note)", Some("Tue, 15 Nov 1994 08:12:31 GMT")),
        ("private-upstream-value", None),
        ("+60", None),
    ] {
        let mut upstream = HeaderMap::new();
        upstream.insert(RETRY_AFTER, HeaderValue::from_str(raw).unwrap());
        let ctx = super::aggregate_errors::Context::new("Gemini","test","fake-key");
        let (headers, json) = ctx.http_error(502, &upstream, &[]);
        let body = json.to_string().into_bytes();
        assert_eq!(headers.get(RETRY_AFTER).and_then(|value| value.to_str().ok()), expected);
        assert_eq!(json["error"]["retryAfter"].as_str(), expected);
        assert!(!String::from_utf8_lossy(&body).contains("private-upstream-note"));
        if let Some(value) = expected {
            assert!(json["error"]["message"].as_str().unwrap().contains(value));
        } else {
            assert!(!String::from_utf8_lossy(&body).contains(raw));
        }
    }
}

#[test]
fn aggregate_gemini_http_502_keeps_status_and_retry_after_but_replaces_html() {
    let raw_html = "<html><body>cloud proxy failure token=secret-upstream-token tool=functions__run path=C:\\Users\\alice</body></html>";
    let upstream = mock_with_headers(
        502,
        "text/html; charset=utf-8",
        &[("Retry-After", "7")],
        raw_html.into(),
        false,
    );
    let route = gemini_route(&upstream.url);
    let payload = fixture_payload(&route, false);
    let (result, reply) = invoke(route, "/responses", payload);
    assert!(result.is_ok(), "safe upstream error response failed: {result:?}");
    let captured = finish_mock(upstream);
    assert_eq!(captured.path, "/v1beta/models/gemini-4-neon:generateContent");
    let (head, body) = split_reply(&reply);
    let lower_head = head.to_ascii_lowercase();
    assert!(head.starts_with("HTTP/1.1 502"));
    assert!(lower_head.contains("retry-after: 7"));
    assert!(lower_head.contains("content-type: application/json; charset=utf-8"));
    assert_eq!(String::from_utf8_lossy(&reply).matches("HTTP/1.1").count(), 1);
    let error: Value = serde_json::from_slice(body).unwrap();
    assert_eq!(error["error"]["type"], "upstream_error");
    assert_eq!(error["error"]["code"], "gemini_upstream_http_error");
    assert_eq!(error["error"]["status"], 502);
    assert_eq!(error["error"]["retryable"], true);
    assert_eq!(error["error"]["retryAfter"], "7");
    let request_id = error["error"]["requestId"].as_str().unwrap();
    let message = error["error"]["message"].as_str().unwrap();
    assert!(request_id.starts_with("gemini-local-"));
    assert!(message.contains(request_id));
    assert!(message.contains("7 秒后重试"));
    let visible = String::from_utf8_lossy(body);
    for secret in ["<html>", "secret-upstream-token", "functions__run", "C:\\Users\\alice"] {
        assert!(!visible.contains(secret), "leaked upstream detail: {secret}");
    }
}

#[test]
fn aggregate_gemini_success_response_still_converts_normally() {
    let upstream = mock(
        200,
        "application/json",
        json!({
            "candidates":[{"content":{"role":"model","parts":[{"text":"OK"}]},"finishReason":"STOP"}],
            "usageMetadata":{"promptTokenCount":2,"candidatesTokenCount":1,"totalTokenCount":3}
        }).to_string(),
        false,
    );
    let route = gemini_route(&upstream.url);
    let payload = fixture_payload(&route, false);
    let (result, reply) = invoke(route, "/responses", payload);
    assert!(result.is_ok(), "Gemini success response failed: {result:?}");
    let captured = finish_mock(upstream);
    assert_eq!(captured.path, "/v1beta/models/gemini-4-neon:generateContent");
    let (head, body) = split_reply(&reply);
    assert!(head.starts_with("HTTP/1.1 200"));
    let response: Value = serde_json::from_slice(body).unwrap();
    assert_eq!(response["status"], "completed");
    assert_eq!(response["output"][0]["content"][0]["text"], "OK");
    assert_eq!(response["usage"]["total_tokens"], 3);
    assert!(response["error"].is_null());
}

#[test]
fn aggregate_gemini_chat_thinking_alone_cannot_complete_an_empty_reply() {
    let wire = sse(json!({"choices":[{"delta":{"reasoning_content":"Thinking"},"finish_reason":"stop"}]}))
        + "data: [DONE]\n\n";
    let upstream = mock(200, "text/event-stream", wire, false);
    let route = AggregateProviderRoute { protocol: Protocol::GeminiChatCompletions, ..gemini_route(&upstream.url) };
    let payload = fixture_payload(&route, true);
    let (result, reply) = invoke(route, "/responses", payload);
    result.unwrap();
    finish_mock(upstream);
    let events = response_events(&reply);
    assert_eq!(events.last().unwrap()["type"], "response.failed");
    assert!(!events.iter().any(|event| event["type"] == "response.completed"));
}

#[test]
fn aggregate_gemini_chat_completes_without_waiting_for_the_upstream_to_disconnect() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let upstream = std::thread::spawn(move || {
        let (mut socket, _) = listener.accept().unwrap();
        read_mock_request(&mut socket);
        let wire = sse(json!({"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}))
            + "data: [DONE]\n\n";
        write!(socket, "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n{wire}").unwrap();
        socket.flush().unwrap();
        socket.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
        // Exchange is complete when the adapter releases the upstream socket.
        let mut byte = [0];
        let closed = socket.read(&mut byte);
        assert!(matches!(closed, Ok(0)) || closed.is_err_and(|e| e.kind() == std::io::ErrorKind::ConnectionReset));
    });
    let route = AggregateProviderRoute { protocol: Protocol::GeminiChatCompletions, ..gemini_route(&base) };
    let payload = fixture_payload(&route, true);
    let (result, reply) = invoke(route, "/responses", payload);
    upstream.join().unwrap();
    result.unwrap();
    assert_eq!(response_events(&reply).last().unwrap()["type"], "response.completed");
}

#[path = "aggregate_retry_http_tests.rs"]
mod retry_http;

#[test]
fn aggregate_diagnostics_are_consistent_for_every_upstream_protocol() {
    for protocol in [Protocol::Responses, Protocol::ChatCompletions, Protocol::AnthropicMessages,
        Protocol::GeminiGenerateContent, Protocol::GeminiChatCompletions] {
        let upstream = mock_with_headers(429, "application/json",
            &[("Retry-After","30"), ("Set-Cookie", "private-cookie")],
            json!({"error":{"message":"当前分组请求频率超过限制","debug":"private-log"}}).to_string(), false);
        let route = if protocol.is_gemini() {
            AggregateProviderRoute { protocol, ..gemini_route(&upstream.url) }
        } else {
            fixture_route(protocol, &upstream.url)
        };
        let payload = fixture_payload(&route, true);
        let (result, reply) = invoke(route.clone(), "/responses", payload);
        finish_mock(upstream);
        result.unwrap();
        let (head, body) = split_reply(&reply);
        assert!(head.starts_with("HTTP/1.1 429"));
        assert!(head.to_ascii_lowercase().contains("retry-after: 30"));
        assert!(!String::from_utf8_lossy(&reply).contains("private-"));
        let value: Value = serde_json::from_slice(body).unwrap();
        let msg = value["error"]["message"].as_str().unwrap();
        for field in [&route.provider_name[..], &route.upstream_model, "HTTP 429", "当前分组请求频率超过限制", "30 秒后重试"] {
            assert!(msg.contains(field), "missing {field} in {msg}");
        }
    }
}

#[test]
fn aggregate_native_releases_upstream_at_terminal_event_and_on_client_cancellation() {
    for cancel in [false, true] {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let downstream = TcpListener::bind("127.0.0.1:0").unwrap();
        let mut client = TcpStream::connect(downstream.local_addr().unwrap()).unwrap();
        let (mut socket, _) = downstream.accept().unwrap();
        let upstream = std::thread::spawn(move || {
            let (mut peer, _) = listener.accept().unwrap();
            read_mock_request(&mut peer);
            peer.set_read_timeout(Some(Duration::from_secs(4))).unwrap();
            if cancel {
                // The upstream hasn't even sent its headers yet.
                client.shutdown(Shutdown::Both).unwrap();
            } else {
                let wire = sse(json!({"type":"response.completed","response":{"status":"completed","output":[]}}));
                write!(peer, "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n{wire}: heartbeat\n\n").unwrap();
            }
            match peer.read(&mut [0]) {
                Ok(0) => (),
                Err(e) if e.kind() == std::io::ErrorKind::ConnectionReset => (),
                other => panic!("upstream socket remained active: {other:?}"),
            }
            if !cancel {
                let mut data = String::new();
                client.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
                client.read_to_string(&mut data).unwrap();
                assert!(data.contains("response.completed"));
                assert!(!data.contains("heartbeat") && !data.contains("response.failed"));
            }
        });
        let route = fixture_route(Protocol::Responses, &base);
        let payload = fixture_payload(&route, true);
        let state = AggregateLoginState { enabled:true, routes:vec![route], ..default_aggregate_login_state() };
        let headers = HashMap::from([("user-agent".into(), "codex_cli_rs/0.178".into())]);
        forward_aggregate_response_request(&mut socket, "/responses", &headers,
            &serde_json::to_vec(&payload).unwrap(), &state).unwrap();
        drop(socket);
        upstream.join().unwrap();
    }
}
