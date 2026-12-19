//! Compatibility for the outgoing request only. Never edit a saved turn or
//! issue a second request from here.
use super::{
    aggregate_protocol::{decode, Protocol},
    codex_response_compat, AggregateProviderRoute,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};

pub(super) fn prepare(payload: &mut Value, route: &AggregateProviderRoute) {
    // A server-managed conversation may own the other half of a tool pair.
    if !payload["input"].is_array()
        || !payload["previous_response_id"].is_null()
        || !payload["conversation"].is_null()
    {
        return;
    }
    let protocol = route.protocol;
    let chat_or_messages = matches!(
        protocol,
        Protocol::ChatCompletions | Protocol::AnthropicMessages
    );
    if chat_or_messages {
        codex_response_compat::normalize_search_history(payload);
        // Old Codex threads can still advertise hosted tools belonging to
        // the previous Responses model. Never weaken a mandatory tool choice.
        if payload["tool_choice"].is_null()
            || matches!(payload["tool_choice"].as_str(), Some("auto" | "none"))
        {
            if let Some(tools) = payload.get_mut("tools").and_then(Value::as_array_mut) {
                tools.retain(|tool| {
                    !tool["type"].as_str().is_some_and(|name| {
                        super::is_server_web_search_tool_type(name)
                            || matches!(name, "tool_search" | "image_generation")
                    })
                });
            }
        }
    }
    let input = payload["input"].as_array().unwrap();
    // Native Responses already has a narrowly scoped recovery path following
    // an explicit rejection. Do not reinterpret its tool history preemptively.
    let quote = if protocol == Protocol::Responses {
        Vec::new()
    } else {
        incompatible_records(input, chat_or_messages.then_some(&payload["tools"]))
    };
    let aliases = portable_ids(input, &quote, protocol);
    let input = payload["input"].as_array_mut().unwrap();
    if !aliases.is_empty() || chat_or_messages {
        for (index, item) in input.iter_mut().enumerate() {
            if chat_or_messages
                && matches!(
                    item["type"].as_str(),
                    Some("tool_search_call" | "tool_search_output")
                )
            {
                *item = json!({"type":"message","role":"assistant","content":format!("Historical tool discovery: {item}")});
            } else if record_kind(item).is_some() && (!protocol.is_gemini() || quote[index]) {
                if let Some(id) = item["call_id"].as_str().and_then(|id| aliases.get(id)) {
                    item["call_id"] = json!(id);
                }
            }
        }
    }
    quote_records(input, &quote);
    // Native rs_ items and any unrecognized encrypted content must survive.
    // The bridge puts protocol-specific signatures in these envelopes.
    input.retain(|item| {
        if item["type"] != "reasoning" {
            return true;
        }
        let Some(saved) = item["encrypted_content"].as_str().and_then(decode) else {
            return true;
        };
        !matches!(
            saved["protocol"].as_str(),
            Some(
                "chatCompletions"
                    | "anthropicMessages"
                    | "geminiGenerateContent"
                    | "geminiChatCompletions"
            )
        ) || (saved["protocol"] == protocol.as_str()
            && saved
                .get("model")
                .map_or(true, |m| m == &route.upstream_model))
    });
}

// (custom tool, output)
fn record_kind(item: &Value) -> Option<(bool, bool)> {
    match item["type"].as_str()? {
        "function_call" => Some((false, false)),
        "function_call_output" => Some((false, true)),
        "custom_tool_call" => Some((true, false)),
        "custom_tool_call_output" => Some((true, true)),
        _ => None,
    }
}

// Keep signed Gemini IDs intact for its two adapters. Elsewhere a private
// signature must never become a vendor's call_id or appear in quoted text.
fn portable_ids(input: &[Value], quote: &[bool], protocol: Protocol) -> HashMap<String, String> {
    let mut aliases = HashMap::new();
    if protocol.is_gemini() && !quote.contains(&true) {
        return aliases;
    }
    let mut reserved = HashSet::new();
    for (index, item) in input.iter().enumerate() {
        if record_kind(item).is_none() {
            continue;
        }
        let Some(id) = item["call_id"].as_str() else {
            continue;
        };
        if !reserved.insert(id) || (protocol.is_gemini() && !quote[index]) {
            continue;
        }
        let private = decode(id).is_some_and(|data| {
            matches!(
                data["protocol"].as_str(),
                Some("geminiGenerateContent" | "geminiChatCompletions")
            )
        });
        if private
            || (id.len() > 64
                && matches!(
                    protocol,
                    Protocol::ChatCompletions | Protocol::AnthropicMessages
                ))
        {
            let digest = format!("{:x}", Sha256::digest(id.as_bytes()));
            aliases.insert(id.to_owned(), format!("call_{}", &digest[..32]));
        }
    }
    // Even an existing native ID equal to the digest must stay distinct.
    for alias in aliases.values_mut() {
        let base = alias.clone();
        let mut suffix = 0;
        while reserved.contains(alias.as_str()) {
            suffix += 1;
            *alias = format!("{base}_{suffix}");
        }
    }
    aliases
}

// Index once per request. A long conversation can contain many calls to
// the same tool, and a namespace may itself contain hundreds of declarations.
#[derive(Default)]
struct Declarations<'a> {
    names: HashSet<(bool, Option<&'a str>, &'a str)>,
    wire_names: HashMap<String, bool>,
}

impl<'a> Declarations<'a> {
    fn new(tools: &'a Value) -> Self {
        let mut result = Self::default();
        for tool in tools.as_array().into_iter().flatten() {
            if tool["type"] == "namespace" {
                for nested in tool["tools"].as_array().into_iter().flatten() {
                    result.insert(nested, tool["name"].as_str());
                }
            } else {
                result.insert(tool, None);
            }
        }
        result
    }

    fn insert(&mut self, tool: &'a Value, parent: Option<&'a str>) {
        let Some(name) = tool["name"].as_str() else {
            return;
        };
        let custom = match tool["type"].as_str() {
            Some("custom") => true,
            Some("function") => false,
            _ => return,
        };
        let ns = parent.or_else(|| tool["namespace"].as_str());
        self.names.insert((custom, ns, name));
        if let Some(ns) = ns {
            self.wire_names.insert(format!("{ns}__{name}"), custom);
        }
    }

    fn contains(&self, call: &'a Value) -> bool {
        let Some(name) = call["name"].as_str() else {
            return false;
        };
        let custom = call["type"] == "custom_tool_call";
        self.names
            .contains(&(custom, call["namespace"].as_str(), name))
            || self.wire_names.get(name) == Some(&custom)
    }
}

#[derive(Default)]
struct Pair {
    call: Option<usize>,
    result: Option<usize>,
    duplicate: bool,
}

// Gemini already converts retired tools and foreign calls to historical text.
// Its adapter still requires unique, ordered call/result pairs.
fn incompatible_records<'a>(input: &'a [Value], tools: Option<&'a Value>) -> Vec<bool> {
    let mut pairs = HashMap::<&str, Pair>::new();
    let mut quote = vec![false; input.len()];
    for (index, item) in input.iter().enumerate() {
        let Some((_, output)) = record_kind(item) else {
            continue;
        };
        quote[index] = true;
        let Some(id) = item["call_id"].as_str().filter(|id| !id.is_empty()) else {
            continue;
        };
        let pair = pairs.entry(id).or_default();
        let slot = if output {
            &mut pair.result
        } else {
            &mut pair.call
        };
        pair.duplicate |= slot.replace(index).is_some();
    }
    if pairs.is_empty() {
        return quote;
    }
    let declarations = tools.map(Declarations::new);
    let mut ends = vec![0; input.len()];
    for pair in pairs.values() {
        let (Some(call), Some(output)) = (pair.call, pair.result) else {
            continue;
        };
        if pair.duplicate
            || call >= output
            || record_kind(&input[call]).unwrap().0 != record_kind(&input[output]).unwrap().0
            || declarations
                .as_ref()
                .is_some_and(|tools| !tools.contains(&input[call]))
        {
            continue;
        }
        quote[call] = false;
        quote[output] = false;
        ends[call] = output;
    }
    if !quote.contains(&true) {
        return quote;
    }
    // Never insert a recovered user message between a live parallel call
    // and its result. Quote only the affected overlapping batch together.
    let mut start = 0;
    while start < input.len() {
        let mut end = start;
        let mut cursor = start;
        let mut interrupted = false;
        while cursor <= end {
            end = end.max(ends[cursor]);
            interrupted |= quote[cursor];
            cursor += 1;
        }
        if interrupted {
            for index in start..=end {
                quote[index] = record_kind(&input[index]).is_some();
            }
        }
        start = end + 1;
    }
    quote
}

fn quote_records(input: &mut [Value], quote: &[bool]) {
    if !quote.contains(&true) {
        return;
    }
    let positions = quote
        .iter()
        .enumerate()
        .filter_map(|(i, &bad)| bad.then_some(i))
        .collect::<Vec<_>>();
    let mut rejected = json!({});
    rejected["input"] = Value::Array(positions.iter().map(|&i| input[i].take()).collect());
    // Reuse the established size limits, original tool output and image
    // preservation, and explicit UNKNOWN status for unconfirmed actions.
    codex_response_compat::recover_tool_context(&mut rejected);
    for (&i, record) in positions
        .iter()
        .zip(rejected["input"].as_array_mut().unwrap())
    {
        input[i] = record.take();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::aggregate_protocol::prepare_request;
    use base64::{engine::general_purpose::STANDARD, Engine};

    fn route(protocol: Protocol) -> AggregateProviderRoute {
        AggregateProviderRoute {
            protocol,
            source: Default::default(),
            model_config: Value::Null,
            provider_id: "example".into(),
            provider_name: "Example".into(),
            upstream_platform: "example".into(),
            group_id: "1".into(),
            group_name: "test".into(),
            group_rate_text: String::new(),
            public_model: "gaoge/example/1/next".into(),
            upstream_model: "next".into(),
            base_url: "https://example.invalid".into(),
            api_key: String::new(),
        }
    }

    fn envelope(value: Value) -> String {
        format!("gaoge-protocol:v1:{}", STANDARD.encode(value.to_string()))
    }

    fn signed_id() -> String {
        envelope(json!({"protocol":"geminiGenerateContent","model":"next",
            "name":"read","id":"native","nonce":"unique","thoughtSignature":"signed-value"}))
    }

    fn converted(mut request: Value, protocol: Protocol) -> Value {
        request["model"] = json!("next");
        prepare_request(protocol, &request).unwrap()
    }

    #[test]
    fn responses_keeps_native_records_and_removes_only_known_bridge_data() {
        let private = signed_id();
        let digest = format!("{:x}", Sha256::digest(private.as_bytes()));
        let collision = format!("call_{}", &digest[..32]);
        let mut p = json!({"input":[
            {"type":"reasoning","id":"rs_real","encrypted_content":"opaque"},
            {"type":"reasoning","encrypted_content":"gaoge-protocol:v1:not_base64"},
            {"type":"reasoning","encrypted_content":envelope(json!({"protocol":"future"}))},
            {"type":"function_call_output","call_id":collision,"output":"orphan for upstream validation"},
            {"type":"web_search_call","action":{"query":"keep"}},
            {"type":"reasoning","id":"rs_resp_bridge_1","encrypted_content":envelope(json!({"protocol":"anthropicMessages","model":"prior","blocks":[]}))},
            {"type":"function_call","call_id":private,"name":"read","arguments":"{}"},
            {"type":"function_call_output","call_id":private,"output":"recorded output"}
        ]});
        let before = p.clone();
        prepare(&mut p, &route(Protocol::Responses));
        for index in 0..5 {
            assert_eq!(p["input"][index], before["input"][index]);
        }
        assert_eq!(p["input"].as_array().unwrap().len(), 7);
        assert_eq!(p["input"][5]["call_id"], p["input"][6]["call_id"]);
        assert_ne!(p["input"][5]["call_id"], collision);
        assert!(!p.to_string().contains(&private));
        assert_eq!(p["input"][6]["output"], "recorded output");
        let once = p.clone();
        prepare(&mut p, &route(Protocol::Responses));
        assert_eq!(p, once);
    }

    #[test]
    fn optional_hosted_tools_do_not_block_a_switch_but_required_tools_still_fail() {
        for protocol in [Protocol::ChatCompletions, Protocol::AnthropicMessages] {
            let mut request = json!({"model":"next","input":[{"role":"user","content":"hello"}],
                "tools":[{"type":"web_search"},{"type":"image_generation"},{"type":"tool_search"},
                    {"type":"function","name":"read","parameters":{"type":"object"}}],"tool_choice":"auto"});
            let mut mandatory = request.clone();
            mandatory["tool_choice"] = json!({"type":"image_generation"});
            prepare(&mut request, &route(protocol));
            assert_eq!(request["tools"].as_array().unwrap().len(), 1);
            assert!(prepare_request(protocol, &request).is_ok());
            prepare(&mut mandatory, &route(protocol));
            assert!(prepare_request(protocol, &mandatory).is_err());
        }
    }

    #[test]
    fn chat_and_messages_keep_supported_calls_and_quote_retired_tools_and_search() {
        let image = json!({"type":"input_image","image_url":"data:image/png;base64,YQ=="});
        for protocol in [Protocol::ChatCompletions, Protocol::AnthropicMessages] {
            let mut p = json!({"tools":[{"type":"namespace","name":"fs","tools":[{"type":"function","name":"read"}]}],"input":[
                {"role":"user","content":"original goal"},
                {"type":"web_search_call","action":{"query":"earlier question"}},
                {"type":"tool_search_call","arguments":"historical lookup"},
                {"type":"tool_search_output","tools":[]},
                {"type":"custom_tool_call","name":"retired","call_id":"old","input":"earlier input"},
                {"type":"custom_tool_call_output","call_id":"old","output":[{"type":"input_text","text":"aborted"},image]},
                {"type":"function_call","namespace":"fs","name":"read","call_id":"current","arguments":"{}"},
                {"type":"function_call_output","call_id":"current","output":"success"},
                {"role":"user","content":"continue"}
            ]});
            let before = p.clone();
            prepare(&mut p, &route(protocol));
            assert_eq!(p["tools"], before["tools"]);
            for index in [0, 6, 7, 8] {
                assert_eq!(p["input"][index], before["input"][index]);
            }
            assert_eq!(p["input"][5]["content"][1], image);
            let sent = converted(p, protocol).to_string();
            for text in [
                "earlier question",
                "historical lookup",
                "earlier input",
                "aborted",
                "current",
                "YQ==",
            ] {
                assert!(sent.contains(text));
            }
            assert!(!sent.contains("is UNKNOWN"));
        }
    }

    #[test]
    fn interrupted_parallel_batch_is_quoted_without_replaying_or_inventing_output() {
        for protocol in [
            Protocol::ChatCompletions,
            Protocol::AnthropicMessages,
            Protocol::GeminiChatCompletions,
            Protocol::GeminiGenerateContent,
        ] {
            let mut p = json!({"tools":[{"type":"function","name":"write"}],"input":[
                {"role":"user","content":"original goal"},
                {"type":"function_call","name":"write","call_id":"a","arguments":"{}"},
                {"type":"function_call","name":"write","call_id":"b","arguments":"{}"},
                {"type":"function_call_output","call_id":"a","output":"first completed"},
                {"type":"custom_tool_call_output","call_id":"orphan","output":"other saved result"},
                {"role":"user","content":"continue"}
            ]});
            prepare(&mut p, &route(protocol));
            assert!(!p["input"][1].to_string().contains("is UNKNOWN"));
            assert!(p["input"][2].to_string().contains("is UNKNOWN"));
            for index in 1..=4 {
                assert_eq!(p["input"][index]["type"], "message");
            }
            let sent = converted(p, protocol).to_string();
            assert!(sent.contains("first completed") && sent.contains("other saved result"));
            assert!(sent.contains("is UNKNOWN"));
        }
    }

    #[test]
    fn signed_gemini_ids_replay_only_on_gemini_and_remain_paired_elsewhere() {
        let private = signed_id();
        for protocol in [
            Protocol::GeminiGenerateContent,
            Protocol::GeminiChatCompletions,
            Protocol::ChatCompletions,
            Protocol::AnthropicMessages,
        ] {
            let mut p = json!({"tools":[{"type":"function","name":"read"}],"input":[
                {"role":"user","content":"inspect"},
                {"type":"function_call","name":"read","call_id":private,"arguments":"{}"},
                {"type":"function_call_output","call_id":private,"output":"saved"}
            ]});
            prepare(&mut p, &route(protocol));
            assert_eq!(p["input"][1]["call_id"], p["input"][2]["call_id"]);
            let id = p["input"][1]["call_id"].as_str().unwrap().to_owned();
            assert_eq!(id == private, protocol.is_gemini());
            let sent = converted(p, protocol).to_string();
            assert_eq!(sent.contains("signed-value"), protocol.is_gemini());
            if !protocol.is_gemini() {
                assert!(id.len() <= 64);
                assert_eq!(sent.matches(id.as_str()).count(), 2);
            }
        }
    }

    #[test]
    fn matching_reasoning_and_wire_names_survive_but_long_ids_are_paired() {
        let long = "call_x".repeat(20);
        let current = envelope(
            json!({"protocol":"chatCompletions","model":"next","reasoning_content":"retained"}),
        );
        let prior = envelope(
            json!({"protocol":"chatCompletions","model":"prior","reasoning_content":"discarded"}),
        );
        let mut p = json!({"tools":[{"type":"namespace","name":"fs","tools":[{"type":"function","name":"read"}]}],"input":[
            {"role":"user","content":"inspect"},
            {"type":"reasoning","encrypted_content":prior},
            {"type":"reasoning","encrypted_content":current},
            {"type":"function_call","name":"fs__read","call_id":long,"arguments":"{}"},
            {"type":"function_call_output","call_id":long,"output":"saved"}
        ]});
        prepare(&mut p, &route(Protocol::ChatCompletions));
        assert_eq!(p["input"][1]["encrypted_content"], current);
        assert_eq!(p["input"][2]["type"], "function_call");
        let id = p["input"][2]["call_id"].as_str().unwrap();
        assert!(id.len() <= 64);
        assert_eq!(p["input"][3]["call_id"], id);
        let sent = converted(p, Protocol::ChatCompletions).to_string();
        assert!(sent.contains("retained"));
        assert!(!sent.contains("discarded"));
    }

    #[test]
    fn hidden_server_state_is_never_guessed_or_removed() {
        for key in ["previous_response_id", "conversation"] {
            let mut p = json!({"input":[{"type":"function_call_output","call_id":signed_id(),"output":"preserve"}]});
            p[key] = json!("server-managed");
            let before = p.clone();
            for protocol in [
                Protocol::ChatCompletions,
                Protocol::GeminiGenerateContent,
                Protocol::Responses,
            ] {
                prepare(&mut p, &route(protocol));
                assert_eq!(p, before);
            }
        }
    }
}
