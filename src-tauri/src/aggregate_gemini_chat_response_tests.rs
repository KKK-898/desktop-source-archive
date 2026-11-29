use super::{convert_response, decode, prepare_request, StreamAdapter};
use crate::aggregate_protocol::Protocol;
use serde_json::{json, Value};

const PROTOCOL: Protocol = Protocol::GeminiChatCompletions;

fn request(stream: bool) -> Value {
    json!({
        "model":"gemini-3-pro",
        "stream":stream,
        "input":"Inspect the repository.",
        "tools":[{
            "type":"function",
            "name":"read_file",
            "parameters":{"type":"object","properties":{"path":{"type":"string"}},"required":["path"]}
        }]
    })
}

fn events(bytes: &[u8]) -> Vec<Value> {
    std::str::from_utf8(bytes)
        .unwrap()
        .lines()
        .filter_map(|line| line.strip_prefix("data: "))
        .map(|value| serde_json::from_str(value).unwrap())
        .collect()
}

fn replay_request(input: Vec<Value>) -> Value {
    let mut replay = request(false);
    replay["input"] = Value::Array(input);
    replay
}

fn late_signature_stream(provider_id: &str, signature: &str) -> (Vec<Value>, Value) {
    let chunks = [
        json!({"id":format!("chatcmpl-{provider_id}"),"created":23,"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":provider_id,"type":"function","function":{"name":"read_file","arguments":"{\"path\":\"src/lib.rs\"}"}}]},"finish_reason":null}]}),
        json!({"id":format!("chatcmpl-{provider_id}"),"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"thought_signature":signature}]},"finish_reason":"tool_calls"}]}),
    ];
    let mut adapter = StreamAdapter::new(PROTOCOL, &request(true)).unwrap();
    let mut output = Vec::new();
    for chunk in chunks {
        output.extend(
            adapter
                .push(format!("data: {chunk}\n\n").as_bytes())
                .unwrap(),
        );
    }
    output.extend(adapter.push(b"data: [DONE]\n\n").unwrap());
    output.extend(adapter.finish().unwrap());
    let emitted = events(&output);
    let response = emitted.last().unwrap()["response"].clone();
    (emitted, response)
}

#[test]
fn gemini_chat_json_preserves_provider_call_id_and_signature_in_public_call_id() {
    let wire = json!({
        "id":"chatcmpl-gemini",
        "created":17,
        "choices":[{
            "index":0,
            "message":{
                "role":"assistant",
                "content":"Checking.",
                "extra_content":{"google":{"thought_signature":"message-sig"}},
                "tool_calls":[{
                    "id":"provider-call-7",
                    "type":"function",
                    "function":{"name":"read_file","arguments":"{\"path\":\"README.md\"}"},
                    "extra_content":{"google":{"thought_signature":"tool-sig"}}
                }]
            },
            "finish_reason":"tool_calls"
        }],
        "usage":{"prompt_tokens":8,"completion_tokens":4}
    });
    let response = convert_response(PROTOCOL, &wire, &request(false)).unwrap();
    assert_eq!(response["status"], "completed");
    let message = response["output"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["type"] == "message")
        .unwrap();
    assert_eq!(message["content"][0]["text"], "Checking.");
    let call = response["output"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["type"] == "function_call")
        .unwrap();
    let envelope = decode(call["call_id"].as_str().unwrap()).unwrap();
    assert_eq!(envelope["protocol"], "geminiChatCompletions");
    assert_eq!(envelope["model"], "gemini-3-pro");
    assert_eq!(envelope["name"], "read_file");
    assert_eq!(envelope["id"], "provider-call-7");
    assert_eq!(envelope["thoughtSignature"], "tool-sig");
    assert_eq!(
        envelope["extra_content"]["google"]["thought_signature"],
        "tool-sig"
    );
    let reasoning = response["output"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["type"] == "reasoning")
        .unwrap();
    let history = decode(reasoning["encrypted_content"].as_str().unwrap()).unwrap();
    assert_eq!(history["protocol"], "geminiChatCompletions");
    assert_eq!(
        history["message_extra_content"]["google"]["thought_signature"],
        "message-sig"
    );
}

#[test]
fn gemini_chat_stream_reuses_adapter_and_preserves_fragmented_tool_metadata() {
    let chunks = [
        json!({"id":"chatcmpl-stream","created":19,"choices":[{"index":0,"delta":{"role":"assistant","thought_signature":"message-stream-sig"},"finish_reason":null}]}),
        json!({"id":"chatcmpl-stream","choices":[{"index":0,"delta":{"content":"Looking."},"finish_reason":null}]}),
        json!({"id":"chatcmpl-stream","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"provider-stream-9","type":"function","function":{"name":"read_file","arguments":"{\"path\":"},"thought_signature":"tool-stream-sig"}]},"finish_reason":null}]}),
        json!({"id":"chatcmpl-stream","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\"src/lib.rs\"}"}}]},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":9,"completion_tokens":5}}),
    ];
    let mut adapter = StreamAdapter::new(PROTOCOL, &request(true)).unwrap();
    let mut output = Vec::new();
    for chunk in chunks {
        let sse = format!("data: {chunk}\n\n");
        for bytes in sse.as_bytes().chunks(11) {
            output.extend(adapter.push(bytes).unwrap());
        }
    }
    output.extend(adapter.push(b"data: [DONE]\n\n").unwrap());
    output.extend(adapter.finish().unwrap());
    let emitted = events(&output);
    let completed = emitted.last().unwrap();
    assert_eq!(completed["type"], "response.completed");
    let response = &completed["response"];
    assert_eq!(response["usage"]["total_tokens"], 14);
    let call = response["output"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["type"] == "function_call")
        .unwrap();
    assert_eq!(call["arguments"], "{\"path\":\"src/lib.rs\"}");
    let envelope = decode(call["call_id"].as_str().unwrap()).unwrap();
    assert_eq!(envelope["id"], "provider-stream-9");
    assert_eq!(envelope["thoughtSignature"], "tool-stream-sig");
    let reasoning = response["output"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["type"] == "reasoning")
        .unwrap();
    let history = decode(reasoning["encrypted_content"].as_str().unwrap()).unwrap();
    assert_eq!(
        history["message_extra_content"]["thought_signature"],
        "message-stream-sig"
    );
}

#[test]
fn gemini_chat_message_extra_content_survives_two_history_replays() {
    let turn = |id: &str, signature: &str, content: &str| {
        convert_response(
            PROTOCOL,
            &json!({
                "id":id,
                "choices":[{"index":0,"message":{
                    "role":"assistant",
                    "content":content,
                    "extra_content":{"google":{"thought_signature":signature}}
                },"finish_reason":"stop"}]
            }),
            &request(false),
        )
        .unwrap()
    };
    let first = turn("chatcmpl-message-1", "message-sig-1", "First.");
    let mut first_history = first["output"].as_array().unwrap().clone();
    first_history.push(json!({"role":"user","content":"Continue."}));
    let prepared = prepare_request(PROTOCOL, &replay_request(first_history.clone())).unwrap();
    let first_assistant = prepared["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|message| message["role"] == "assistant")
        .unwrap();
    assert_eq!(
        first_assistant["extra_content"]["google"]["thought_signature"],
        "message-sig-1"
    );

    let second = turn("chatcmpl-message-2", "message-sig-2", "Second.");
    first_history.extend(second["output"].as_array().unwrap().iter().cloned());
    first_history.push(json!({"role":"user","content":"Continue again."}));
    let prepared = prepare_request(PROTOCOL, &replay_request(first_history)).unwrap();
    let signatures = prepared["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|message| message["role"] == "assistant")
        .map(|message| {
            message["extra_content"]["google"]["thought_signature"]
                .as_str()
                .unwrap()
        })
        .collect::<Vec<_>>();
    assert_eq!(signatures, ["message-sig-1", "message-sig-2"]);
}

#[test]
fn gemini_chat_late_tool_signature_keeps_stable_call_id_across_two_replays() {
    let (first_events, first) = late_signature_stream("provider-late-1", "tool-sig-late-1");
    let added = first_events
        .iter()
        .find(|event| {
            event["type"] == "response.output_item.added"
                && event["item"]["type"] == "function_call"
        })
        .unwrap();
    let done = first_events
        .iter()
        .find(|event| {
            event["type"] == "response.output_item.done" && event["item"]["type"] == "function_call"
        })
        .unwrap();
    assert_eq!(added["item"]["call_id"], done["item"]["call_id"]);
    let first_call = first["output"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["type"] == "function_call")
        .unwrap();
    assert_eq!(added["item"]["call_id"], first_call["call_id"]);
    let first_envelope = decode(first_call["call_id"].as_str().unwrap()).unwrap();
    assert_eq!(first_envelope["id"], "provider-late-1");
    assert_eq!(first_envelope["thoughtSignature"], "tool-sig-late-1");

    let mut history = first["output"].as_array().unwrap().clone();
    history.push(json!({
        "type":"function_call_output",
        "call_id":first_call["call_id"],
        "output":"first result"
    }));
    history.push(json!({"role":"user","content":"Inspect another file."}));
    let prepared = prepare_request(PROTOCOL, &replay_request(history.clone())).unwrap();
    let first_wire_call = prepared["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find_map(|message| {
            message["tool_calls"]
                .as_array()
                .and_then(|calls| calls.first())
        })
        .unwrap();
    assert_eq!(first_wire_call["id"], "provider-late-1");
    assert_eq!(
        first_wire_call["extra_content"]["thought_signature"],
        "tool-sig-late-1"
    );

    let (_, second) = late_signature_stream("provider-late-2", "tool-sig-late-2");
    let second_call = second["output"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["type"] == "function_call")
        .unwrap();
    history.extend(second["output"].as_array().unwrap().iter().cloned());
    history.push(json!({
        "type":"function_call_output",
        "call_id":second_call["call_id"],
        "output":"second result"
    }));
    history.push(json!({"role":"user","content":"Summarize."}));
    let prepared = prepare_request(PROTOCOL, &replay_request(history)).unwrap();
    let calls = prepared["messages"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|message| message["tool_calls"].as_array().into_iter().flatten())
        .collect::<Vec<_>>();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[0]["id"], "provider-late-1");
    assert_eq!(
        calls[0]["extra_content"]["thought_signature"],
        "tool-sig-late-1"
    );
    assert_eq!(calls[1]["id"], "provider-late-2");
    assert_eq!(
        calls[1]["extra_content"]["thought_signature"],
        "tool-sig-late-2"
    );
}
