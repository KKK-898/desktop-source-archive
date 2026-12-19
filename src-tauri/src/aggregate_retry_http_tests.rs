//! A manual resend and a subsequent model change share the original state.
use super::*;

// The parent fixture's invoke() owns a temporary home and constructs a
// single-route state. Here one outer scope owns both routes for all turns.
fn exchange(state: &AggregateLoginState, payload: &Value) -> Vec<u8> {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let mut client = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
    let (mut socket, _) = listener.accept().unwrap();
    let limit = Some(Duration::from_secs(5));
    client.set_read_timeout(limit).unwrap();
    socket.set_write_timeout(limit).unwrap();
    let headers = HashMap::from([
        ("user-agent".into(), "codex_cli_rs/0.178".into()),
        (
            "authorization".into(),
            format!("Bearer {}", state.router_token),
        ),
        ("x-api-key".into(), state.router_token.clone()),
        ("chatgpt-account-id".into(), "fixture-local-account".into()),
    ]);
    let result = super::forward_aggregate_response_request(
        &mut socket,
        "/v1/responses",
        &headers,
        &serde_json::to_vec(payload).unwrap(),
        state,
    );
    socket.shutdown(Shutdown::Write).unwrap();
    let mut reply = Vec::new();
    client.read_to_end(&mut reply).unwrap();
    assert!(result.is_ok(), "{result:?}");
    assert_eq!(
        String::from_utf8_lossy(&reply).matches("HTTP/1.1").count(),
        1
    );
    reply
}

// Keep the same OS-assigned port and URL between the failed request and
// the explicit resend. A hidden replay would consume the success too soon.
fn two_attempts(listener: TcpListener, throttled: bool) -> Vec<CapturedRequest> {
    listener.set_nonblocking(true).unwrap();
    let mut captured = Vec::new();
    for attempt in 0..2 {
        let deadline = Instant::now() + Duration::from_secs(10);
        let mut socket = loop {
            match listener.accept() {
                Ok((socket, _)) => break socket,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    assert!(Instant::now() < deadline, "missing request {attempt}");
                    std::thread::sleep(Duration::from_millis(5));
                }
                Err(e) => panic!("accept: {e}"),
            }
        };
        socket.set_nonblocking(false).unwrap();
        socket
            .set_write_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        captured.push(read_mock_request(&mut socket));
        let (status, content_type, body) = if attempt == 1 {
            (
                "200 OK",
                "text/event-stream",
                sse(json!({
                    "type":"response.completed","response":{"id":"resp_retry","status":"completed","output":[]}
                })),
            )
        } else if throttled {
            ("429 Too Many Requests", "application/json", json!({
                "error":{"code":"rate_limit_exceeded","message":"Group limit reached for fixture-first-key"}
            }).to_string())
        } else {
            let created = sse(json!({"type":"response.created","response":{"id":"resp_cut"}}));
            (
                "200 OK",
                "text/event-stream",
                created + "data: {\"type\":\"response.output_text.delta\"",
            )
        };
        let retry = if attempt == 0 && throttled {
            "Retry-After: 7\r\n"
        } else {
            ""
        };
        write!(socket, "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\n{retry}Content-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
    }
    captured
}

fn retry_then_switch(protocol: Protocol) {
    let throttled = protocol == Protocol::AnthropicMessages;
    let first_listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let first_url = format!("http://{}/v1", first_listener.local_addr().unwrap());
    let first = AggregateProviderRoute {
        public_model: "gaoge/openai/first/gpt-5.6-sol".into(),
        group_id: "first".into(),
        api_key: "fixture-first-key".into(),
        ..fixture_route(Protocol::Responses, &first_url)
    };
    let response = if protocol == Protocol::AnthropicMessages {
        json!({"type":"message","id":"msg_next","role":"assistant","stop_reason":"end_turn",
            "content":[{"type":"text","text":"Switched successfully"}],"usage":{"input_tokens":3,"output_tokens":2}})
    } else {
        json!({"choices":[{"message":{"content":"Switched successfully"},"finish_reason":"stop"}]})
    };
    let second_upstream = mock(200, "application/json", response.to_string(), false);
    let mut second = fixture_route(protocol, &second_upstream.url);
    if protocol == Protocol::ChatCompletions {
        second.provider_id = "deepseek".into();
        second.upstream_model = "deepseek-v4-flash".into();
    }
    second.group_id = "second".into();
    second.public_model = format!(
        "gaoge/{}/second/{}",
        second.provider_id, second.upstream_model
    );
    second.api_key = "fixture-second-key".into();
    second.model_config = json!({"fast":"unsupported"});
    let state = AggregateLoginState {
        enabled: true,
        default_model: first.public_model.clone(),
        router_token: "fixture-local-token".into(),
        speed_mode: "fast".into(),
        routes: vec![first, second],
        ..default_aggregate_login_state()
    };
    let before = serde_json::to_value(&state).unwrap();
    let mut request = fixture_payload(&state.routes[0], true);
    request["service_tier"] = json!("priority");
    request["input"].as_array_mut().unwrap().extend([
        json!({"type":"web_search_call","action":{"query":"previous query"}}),
        json!({"type":"function_call","name":"removed_tool","call_id":"old","arguments":"{}"}),
        json!({"type":"function_call_output","call_id":"old","output":"saved output"}),
        json!({"type":"custom_tool_call","name":"edit","call_id":"cut","input":"partial edit"}),
        json!({"role":"user","content":"continue"}),
    ]);
    let original = request.clone();
    let worker = std::thread::spawn(move || two_attempts(first_listener, throttled));
    let error = exchange(&state, &request);
    let (head, body) = split_reply(&error);
    let message = std::str::from_utf8(body).unwrap();
    if throttled {
        assert!(head.starts_with("HTTP/1.1 400"));
        assert!(head
            .to_ascii_lowercase()
            .contains("content-type: text/plain"));
        assert!(head
            .to_ascii_lowercase()
            .contains("x-aggregate-error-status: 429"));
        assert!(message.contains("HTTP 429") && message.contains("Group limit reached"));
        assert!(message.contains("7 秒"));
    } else {
        assert!(head.starts_with("HTTP/1.1 200"));
        let events = response_events(&error);
        assert_eq!(events.len(), 2);
        assert_eq!(events[0]["type"], "response.created");
        assert_eq!(events[1]["type"], "response.failed");
    }
    assert!(message.contains(&state.routes[0].upstream_model));
    assert!(!message.contains("127.0.0.1") && !message.contains("fixture-first-key"));
    let retry = exchange(&state, &request);
    assert_eq!(
        response_events(&retry).last().unwrap()["response"]["id"],
        "resp_retry"
    );
    let sent = worker.join().unwrap();
    assert_eq!(sent[0].body, sent[1].body);
    for attempt in sent {
        assert_eq!(attempt.path, "/v1/responses");
        assert_eq!(attempt.headers["authorization"], "Bearer fixture-first-key");
        assert!(!attempt.headers.contains_key("x-api-key"));
        assert!(!format!("{attempt:?}").contains("fixture-local-"));
        assert_eq!(attempt.body["model"], state.routes[0].upstream_model);
        assert_eq!(attempt.body["service_tier"], "priority");
        assert_eq!(attempt.body["input"], original["input"]);
    }
    let mut switched = request.clone();
    switched["model"] = json!(state.routes[1].public_model);
    let reply = exchange(&state, &switched);
    let events = response_events(&reply);
    assert_eq!(events.last().unwrap()["type"], "response.completed");
    assert!(String::from_utf8_lossy(&reply).contains("Switched successfully"));
    let sent = finish_mock(second_upstream);
    if protocol == Protocol::AnthropicMessages {
        assert_eq!(sent.path, "/v1/messages");
        assert_eq!(sent.headers["x-api-key"], "fixture-second-key");
        assert!(!sent.headers.contains_key("authorization"));
    } else {
        assert_eq!(sent.path, "/v1/chat/completions");
        assert_eq!(sent.headers["authorization"], "Bearer fixture-second-key");
        assert!(!sent.headers.contains_key("x-api-key"));
    }
    assert!(!format!("{sent:?}").contains("fixture-first-key"));
    assert!(!format!("{sent:?}").contains("fixture-local-"));
    assert_eq!(sent.body["model"], state.routes[1].upstream_model);
    assert!(sent.body.get("service_tier").is_none());
    let history = sent.body["messages"].to_string();
    for text in [
        "previous query",
        "saved output",
        "partial edit",
        "is UNKNOWN",
        "continue",
    ] {
        assert!(history.contains(text), "lost history: {text}");
    }
    assert!(!history.contains("tool_calls") && !history.contains("tool_use"));
    assert_eq!(request, original);
    assert_eq!(switched["input"], original["input"]);
    assert_eq!(switched["service_tier"], "priority");
    assert_eq!(serde_json::to_value(&state).unwrap(), before);
}

#[test]
fn aggregate_http_codex_429_then_resend_and_switch_to_anthropic() {
    crate::tests::with_temp_user_home("aggregate-retry-429", |_| {
        retry_then_switch(Protocol::AnthropicMessages)
    });
}

#[test]
fn aggregate_http_interrupted_stream_then_resend_and_switch_to_chat() {
    crate::tests::with_temp_user_home("aggregate-retry-sse", |_| {
        retry_then_switch(Protocol::ChatCompletions)
    });
}
