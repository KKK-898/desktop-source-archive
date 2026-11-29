//! Convert Responses input into Gemini's public v1beta generateContent format.
use super::{content, decode, lookup, text, tools, unsupported, Protocol};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;

pub(super) fn tool_wire_name(
    wire: &str,
    name: &str,
    namespace: Option<&str>,
) -> Result<String, String> {
    tool_name_for_protocol(wire, name, namespace, Protocol::GeminiGenerateContent)
}

pub(super) fn tool_name_for_protocol(
    wire: &str,
    name: &str,
    namespace: Option<&str>,
    protocol: Protocol,
) -> Result<String, String> {
    if name.is_empty() || namespace == Some("") {
        return Err(unsupported("empty Gemini tool name or namespace"));
    }
    let valid_start = wire
        .bytes()
        .next()
        .is_some_and(|c| c.is_ascii_alphabetic() || c == b'_');
    if valid_start
        && wire.len() <= 64
        && wire.bytes().all(|c| {
            c.is_ascii_alphanumeric()
                || matches!(c, b'_' | b'-')
                || (protocol == Protocol::GeminiGenerateContent && matches!(c, b'.' | b':'))
        })
    {
        return Ok(wire.to_string());
    }
    // Hash the separate identities: concatenating namespace + "__" + name
    // could collapse two distinct pairs. The stem makes calls recognizable.
    let digest = format!(
        "{:x}",
        Sha256::digest(json!([namespace, name]).to_string().as_bytes())
    );
    let stem: String = name
        .chars()
        .take(38)
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
        .collect();
    Ok(format!("tool_{stem}_{}", &digest[..20]))
}

pub(crate) fn endpoint(base: &str, model: &str, stream: bool) -> Result<String, String> {
    let model = model.strip_prefix("models/").unwrap_or(model);
    if model.is_empty()
        || matches!(model, "." | "..")
        || !model
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    {
        return Err("Gemini 模型名称无效。".into());
    }
    let mut url = url::Url::parse(base).map_err(|_| "Gemini 上游地址无效。")?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err("Gemini 上游地址必须使用 HTTP 或 HTTPS。".into());
    }
    let mut prefix = url.path().trim_end_matches('/');
    for suffix in ["/v1beta/models", "/v1beta", "/v1"] {
        if let Some(base) = prefix.strip_suffix(suffix) {
            prefix = base;
            break;
        }
    }
    let method = if stream {
        "streamGenerateContent"
    } else {
        "generateContent"
    };
    url.set_path(&format!("{prefix}/v1beta/models/{model}:{method}"));
    let options: Vec<_> = url
        .query_pairs()
        .filter(|(k, _)| k != "alt")
        .map(|p| (p.0.into_owned(), p.1.into_owned()))
        .collect();
    url.set_query(None);
    if !options.is_empty() || stream {
        let mut query = url.query_pairs_mut();
        query.extend_pairs(options);
        if stream {
            query.append_pair("alt", "sse");
        }
    }
    url.set_fragment(None);
    Ok(url.into())
}

// An open Codex thread can retain the base instruction from an older managed
// catalog. Match only that complete instruction in a system/developer field.
fn migrate_catalog_instruction(value: &mut Value) {
    let replace_default = |text: &mut Value| {
        if text.as_str() == Some(crate::CODEX_NATIVE_RESPONSES_BASE_INSTRUCTIONS) {
            *text = json!(crate::GEMINI_AGGREGATE_BASE_INSTRUCTIONS);
        }
    };
    if let Some(parts) = value.as_array_mut() {
        for part in parts {
            if matches!(part["type"].as_str(), Some("input_text" | "text" | "output_text")) {
                if let Some(text) = part.get_mut("text") {
                    replace_default(text);
                }
            }
        }
    } else {
        replace_default(value);
    }
}

pub(super) fn normalize_request(payload: &Value) -> Value {
    let mut request = payload.clone();
    crate::sanitize_aggregate_claude_response_payload(&mut request);
    if let Some(instructions) = request.get_mut("instructions") {
        migrate_catalog_instruction(instructions);
    }
    if let Some(list) = request.get_mut("tools").and_then(Value::as_array_mut) {
        list.retain(|tool| {
            !matches!(
                tool["type"].as_str(),
                Some("tool_search" | "image_generation")
            )
        });
    }
    if request.pointer("/tool_choice/type").and_then(Value::as_str) == Some("tool_search") {
        request["tool_choice"] = json!("auto");
    }
    if let Some(items) = request.get_mut("input").and_then(Value::as_array_mut) {
        for item in items {
            match item["type"].as_str() {
                None | Some("message")
                    if matches!(item["role"].as_str(), Some("system" | "developer")) =>
                {
                    if let Some(content) = item.get_mut("content") {
                        migrate_catalog_instruction(content);
                    }
                }
                Some("tool_search_call" | "tool_search_output") => {
                    *item = json!({"role":"assistant","content":format!("Historical tool discovery: {item}")});
                }
                _ => {}
            }
        }
    }
    request
}

// Preserve the call/result pairing when a saved conversation moves from the
// native Gemini route to the relay's Chat Completions endpoint.
pub(super) fn prepare_chat_history(payload: &Value) -> Result<Value, String> {
    if payload["tool_choice"] == "image_generation"
        || payload["tool_choice"]["type"] == "image_generation"
    {
        return Err(unsupported("mandatory image_generation"));
    }
    let mut request = normalize_request(payload);
    let Some(items) = request["input"].as_array() else {
        return Ok(request);
    };
    if !items.iter().any(|item| {
        matches!(
            item["type"].as_str(),
            Some("function_call" | "custom_tool_call")
        )
    }) {
        return Ok(request);
    }
    let model = text(&request, "model")?;
    let specs = tools(&request, Protocol::GeminiChatCompletions)?;
    let mut history = Vec::with_capacity(items.len());
    let mut call_ids = HashMap::new();
    let mut historical = HashMap::new();
    let mut seen = std::collections::HashSet::new();
    for (index, item) in items.iter().enumerate() {
        match item["type"].as_str() {
            Some(kind @ ("function_call" | "custom_tool_call")) => {
                let id = text(item, "call_id")?;
                if !seen.insert(id) {
                    return Err(unsupported("duplicate tool call_id"));
                }
                let name = text(item, "name")?;
                let namespace = item["namespace"].as_str();
                let saved = decode(id).filter(|v| {
                    v["model"] == model
                        && matches!(
                            v["protocol"].as_str(),
                            Some("geminiGenerateContent" | "geminiChatCompletions")
                        )
                });
                let spec = lookup(&specs, name, namespace);
                let (Some(saved), Ok(spec)) = (saved, spec) else {
                    // Previous providers and retired tools are conversation history.
                    // Their opaque identifiers are not valid Gemini tool call IDs.
                    let label = format!(
                        "#{} {}{}",
                        index + 1,
                        namespace.map(|ns| format!("{ns}.")).unwrap_or_default(),
                        name
                    );
                    let arguments = text(
                        item,
                        if kind == "custom_tool_call" {
                            "input"
                        } else {
                            "arguments"
                        },
                    )?;
                    history.push(json!({"role":"assistant","content":format!("Historical tool call {label}\n{arguments}")}));
                    historical.insert(id, label);
                    continue;
                };
                let native = saved["protocol"] == "geminiGenerateContent";
                let expected_name = if native {
                    let qualified = namespace
                        .map(|ns| format!("{ns}__{name}"))
                        .unwrap_or_else(|| name.into());
                    tool_wire_name(&qualified, name, namespace)?
                } else {
                    spec.wire.clone()
                };
                if saved["name"] != expected_name {
                    return Err(unsupported(
                        "Gemini tool name in call_id does not match the history item",
                    ));
                }
                let wire_id = saved["id"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .unwrap_or_else(|| {
                        let digest = Sha256::digest(id.as_bytes());
                        format!("call_{:.32}", format!("{digest:x}"))
                    });
                let extra = if native {
                    saved["thoughtSignature"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .map(|signature| json!({"google":{"thought_signature":signature}}))
                } else {
                    saved
                        .get("extra_content")
                        .filter(|v| v.is_object())
                        .cloned()
                };
                if let Some(extra) = extra {
                    history.push(json!({"type":"reasoning","encrypted_content":super::encoded(json!({
                        "protocol":"geminiChatCompletions","model":model,"tool_extras":{(wire_id.clone()):extra}
                    }))}));
                }
                let mut call = item.clone();
                call["call_id"] = json!(wire_id);
                history.push(call);
                call_ids.insert(id, wire_id);
            }
            Some("function_call_output" | "custom_tool_call_output") => {
                let id = text(item, "call_id")?;
                if let Some(label) = historical.remove(id) {
                    let output = item
                        .get("output")
                        .ok_or_else(|| unsupported("missing tool output"))?;
                    let mut content = vec![
                        json!({"type":"input_text","text":format!("Historical tool output {label}")}),
                    ];
                    match output {
                        Value::String(s) => content.push(json!({"type":"input_text","text":s})),
                        Value::Array(parts) => content.extend(parts.iter().cloned()),
                        _ => return Err(unsupported("historical tool output")),
                    }
                    history.push(json!({"role":"user","content":content}));
                } else {
                    let wire_id = call_ids
                        .remove(id)
                        .ok_or_else(|| unsupported("unmatched tool output"))?;
                    let mut output = item.clone();
                    output["call_id"] = json!(wire_id);
                    history.push(output);
                }
            }
            _ => history.push(item.clone()),
        }
    }
    if !historical.is_empty() || !call_ids.is_empty() {
        return Err(unsupported("tool call without output"));
    }
    request["input"] = Value::Array(history);
    Ok(request)
}

fn parts(value: &Value) -> Result<Vec<Value>, String> {
    let mut parts = Vec::new();
    for block in content(value, Protocol::ChatCompletions)? {
        if let Some(text) = block["text"].as_str() {
            parts.push(json!({"text":text}));
            continue;
        }
        let uri = block
            .pointer("/image_url/url")
            .and_then(Value::as_str)
            .ok_or_else(|| unsupported("image_url"))?;
        if let Some(data) = uri.strip_prefix("data:") {
            let (mime, data) = data
                .split_once(";base64,")
                .ok_or_else(|| unsupported("non-base64 image"))?;
            if !mime.starts_with("image/") || data.is_empty() || STANDARD.decode(data).is_err() {
                return Err("Gemini 输入图片或 Base64 数据无效。".into());
            }
            parts.push(json!({"inlineData":{"mimeType":mime,"data":data}}));
        } else {
            let url = url::Url::parse(uri).map_err(|_| unsupported("image URI"))?;
            if !matches!(url.scheme(), "https" | "http" | "gs") {
                return Err(unsupported("image URI scheme"));
            }
            parts.push(json!({"fileData":{"fileUri":uri}}));
        }
    }
    Ok(parts)
}

fn append(contents: &mut Vec<Value>, role: &str, mut additions: Vec<Value>) {
    if additions.is_empty() {
        return;
    }
    if let Some(previous) = contents.last_mut().filter(|turn| turn["role"] == role) {
        let parts = previous["parts"].as_array_mut().unwrap();
        // A signature carried in a separate Responses reasoning item belongs
        // to its adjacent model text. Never combine independently signed text.
        if role == "model" {
            let placeholder = |p: &Value| {
                p["text"] == "" && p["thoughtSignature"].is_string() && p["thought"] != true
            };
            let unsigned_text = |p: &Value| {
                p["text"].is_string() && p["thought"] != true && p["thoughtSignature"].is_null()
            };
            if parts.last().is_some_and(placeholder) && unsigned_text(&additions[0]) {
                additions[0]["thoughtSignature"] = parts.pop().unwrap()["thoughtSignature"].clone();
            } else if placeholder(&additions[0]) && parts.last().is_some_and(unsigned_text) {
                parts.last_mut().unwrap()["thoughtSignature"] =
                    additions.remove(0)["thoughtSignature"].clone();
            }
        }
        parts.extend(additions);
    } else {
        contents.push(json!({"role":role,"parts":additions}));
    }
}

fn generation_config(request: &Value, model: &str) -> Result<Value, String> {
    let mut config = json!({});
    for (key, native) in [("temperature", "temperature"), ("top_p", "topP")] {
        if let Some(v) = request.get(key).filter(|v| !v.is_null()) {
            config[native] = v.clone();
        }
    }
    if let Some(limit) = ["max_output_tokens", "max_completion_tokens", "max_tokens"]
        .iter()
        .find_map(|k| request.get(k).filter(|v| !v.is_null()))
    {
        if limit.as_u64().unwrap_or(0) == 0 {
            return Err(unsupported("max output tokens"));
        }
        config["maxOutputTokens"] = limit.clone();
    }
    if let Some(format) = request.pointer("/text/format/type").and_then(Value::as_str) {
        match format {
            "text" => {}
            "json_object" => config["responseMimeType"] = json!("application/json"),
            "json_schema" => {
                config["responseMimeType"] = json!("application/json");
                config["responseJsonSchema"] = request
                    .pointer("/text/format/schema")
                    .filter(|v| v.is_object())
                    .ok_or_else(|| unsupported("response JSON schema"))?
                    .clone();
            }
            _ => return Err(unsupported("text.format")),
        }
    }
    let name = model.to_ascii_lowercase();
    let version = name
        .strip_prefix("gemini-")
        .and_then(|s| s.split(['.', '-']).next())
        .and_then(|v| v.parse::<u32>().ok());
    if let Some(effort) = request.pointer("/reasoning/effort").and_then(Value::as_str) {
        let tier = match effort {
            "none" | "minimal" => "minimal",
            "low" | "medium" => effort,
            "high" | "xhigh" | "max" | "ultra" => "high",
            _ => return Err(unsupported("reasoning.effort")),
        };
        if !["low", "medium", "minimal", "high", "xhigh", "max", "tiered"]
            .contains(&name.rsplit('-').next().unwrap_or(""))
        {
            if version.is_some_and(|v| v >= 3) {
                let flash = name.contains("flash");
                let level = match tier {
                    "minimal" if !flash => "low",
                    "medium"
                        if !flash
                            && !name.starts_with("gemini-3.1-pro")
                            && name != "gemini-4-carbon" =>
                    {
                        "high"
                    }
                    other => other,
                };
                config["thinkingConfig"]["thinkingLevel"] = json!(level);
            } else if name.starts_with("gemini-2.5-") {
                let pro = name.contains("pro");
                let budget = match tier {
                    "minimal" if pro => 128,
                    "minimal" => 0,
                    "low" => 1024,
                    "medium" => 8192,
                    _ if pro => 32768,
                    _ => 24576,
                };
                config["thinkingConfig"]["thinkingBudget"] = json!(budget);
            }
        }
    }
    if matches!(
        request
            .pointer("/reasoning/summary")
            .and_then(Value::as_str),
        Some("auto" | "concise" | "detailed")
    ) && (version.is_some_and(|v| v >= 3) || name.starts_with("gemini-2.5-"))
        && config
            .pointer("/thinkingConfig/thinkingBudget")
            .and_then(Value::as_u64)
            != Some(0)
    {
        config["thinkingConfig"]["includeThoughts"] = json!(true);
    }
    Ok(config)
}

enum ReplayedCall {
    Native { wire: String, id: Option<String> },
    Historical { label: String },
}

impl ReplayedCall {
    fn from_item(
        item: &Value,
        kind: &str,
        call_id: &str,
        model: &str,
        position: usize,
    ) -> Result<(Self, Value), String> {
        let name = text(item, "name")?;
        let namespace = item["namespace"].as_str();
        let input = text(
            item,
            if kind == "custom_tool_call" {
                "input"
            } else {
                "arguments"
            },
        )?;
        let qualified = namespace
            .map(|ns| format!("{ns}__{name}"))
            .unwrap_or_else(|| name.to_owned());
        let source = decode(call_id)
            .filter(|v| v["protocol"] == "geminiGenerateContent" && v["model"] == model);
        let Some(source) = source else {
            // Keep the call and result identifiable even for parallel calls of
            // the same tool, without exposing opaque ids from another provider.
            let label = format!("#{position} {qualified}");
            let call = json!({"text":format!("Historical tool call {label}\n{input}")});
            return Ok((Self::Historical { label }, call));
        };
        let wire = tool_wire_name(&qualified, name, namespace)?;
        if source["name"].as_str() != Some(wire.as_str()) {
            return Err(unsupported(
                "Gemini tool name in call_id does not match the history item",
            ));
        }
        let args = if kind == "custom_tool_call" {
            json!({"input":input})
        } else {
            serde_json::from_str(input).map_err(|_| unsupported("function arguments JSON"))?
        };
        if !args.is_object() {
            return Err(unsupported("non-object function arguments"));
        }
        let id = source["id"].as_str().filter(|v| !v.is_empty());
        let mut call = json!({"functionCall":{"name":wire,"args":args}});
        if let Some(id) = id {
            call["functionCall"]["id"] = json!(id);
        }
        if let Some(sig) = source["thoughtSignature"]
            .as_str()
            .filter(|v| !v.is_empty())
        {
            call["thoughtSignature"] = json!(sig);
        }
        Ok((
            Self::Native {
                wire,
                id: id.map(str::to_owned),
            },
            call,
        ))
    }

    fn output(self, model: &str, blocks: Vec<Value>) -> (Vec<Value>, Vec<Value>) {
        match self {
            Self::Historical { label } => {
                let mut record = vec![json!({"text":format!("Historical tool output {label}")})];
                record.extend(blocks);
                (record, Vec::new())
            }
            Self::Native { wire, id } => {
                let (texts, attachments): (Vec<_>, Vec<_>) =
                    blocks.into_iter().partition(|v| v.get("text").is_some());
                let output = texts
                    .iter()
                    .filter_map(|v| v["text"].as_str())
                    .collect::<Vec<_>>()
                    .join("\n");
                let mut response =
                    json!({"functionResponse":{"name":wire,"response":{"output":output}}});
                if let Some(id) = id {
                    response["functionResponse"]["id"] = json!(id);
                }
                // Gemini 3 accepts inline media within function responses. For
                // older models, attach media after the native responses.
                if model.starts_with("gemini-3")
                    && !attachments.is_empty()
                    && attachments.iter().all(|v| v.get("inlineData").is_some())
                {
                    response["functionResponse"]["parts"] = json!(attachments);
                    (vec![response], Vec::new())
                } else {
                    (vec![response], attachments)
                }
            }
        }
    }
}

pub(crate) fn prepare(payload: &Value) -> Result<Value, String> {
    if payload["tool_choice"] == "image_generation"
        || payload["tool_choice"]["type"] == "image_generation"
    {
        return Err(unsupported("强制指定的托管生图工具 image_generation"));
    }
    let request = normalize_request(payload);
    let model = text(&request, "model")?;
    if ["previous_response_id", "conversation"]
        .iter()
        .any(|key| !request[key].is_null())
        || request["background"] == true
    {
        return Err(unsupported(
            "server-managed conversation / background execution",
        ));
    }
    let specs = tools(&request, Protocol::GeminiGenerateContent)?;
    let mut result = json!({});
    let mut system = Vec::new();
    if let Some(instructions) = request.get("instructions").filter(|v| !v.is_null()) {
        system.extend(parts(instructions)?);
    }
    let simple;
    let input = if let Some(prompt) = request["input"].as_str() {
        simple = vec![json!({"role":"user","content":prompt})];
        &simple
    } else {
        request["input"]
            .as_array()
            .ok_or_else(|| unsupported("input"))?
    };
    let mut contents = Vec::new();
    let mut pending = HashMap::new();
    let mut seen = std::collections::HashSet::new();
    let mut response_order = Vec::new();
    let mut responses = HashMap::new();
    for item in input {
        match item["type"].as_str().unwrap_or("message") {
            "message" => {
                let blocks = parts(&item["content"])?;
                match text(item, "role")? {
                    "system" | "developer" => system.extend(blocks),
                    "user" => append(&mut contents, "user", blocks),
                    "assistant" => append(&mut contents, "model", blocks),
                    role => return Err(unsupported(&format!("message role {role}"))),
                }
            }
            "reasoning" => {
                if let Some(envelope) = item["encrypted_content"]
                    .as_str()
                    .and_then(decode)
                    .filter(|v| v["protocol"] == "geminiGenerateContent" && v["model"] == model)
                {
                    if let Some(blocks) = envelope["parts"].as_array() {
                        let mut replay = Vec::new();
                        for block in blocks {
                            if block["thought"] == true || block["thoughtSignature"].is_string() {
                                let mut part = json!({"text":block["text"].as_str().unwrap_or("")});
                                if block["thought"] == true {
                                    part["thought"] = json!(true);
                                }
                                if let Some(sig) = block["thoughtSignature"].as_str() {
                                    part["thoughtSignature"] = json!(sig);
                                }
                                replay.push(part);
                            }
                        }
                        append(&mut contents, "model", replay);
                    }
                }
            }
            kind @ ("function_call" | "custom_tool_call") => {
                let call_id = text(item, "call_id")?;
                if !seen.insert(call_id) {
                    return Err(unsupported("duplicate tool call_id"));
                }
                let (replayed, call) =
                    ReplayedCall::from_item(item, kind, call_id, model, seen.len())?;
                pending.insert(call_id, replayed);
                response_order.push(call_id);
                append(&mut contents, "model", vec![call]);
            }
            "function_call_output" | "custom_tool_call_output" => {
                let id = text(item, "call_id")?;
                let replayed = pending
                    .remove(id)
                    .ok_or_else(|| unsupported("unmatched tool output"))?;
                responses.insert(id, replayed.output(model, parts(&item["output"])?));
                if pending.is_empty() {
                    let mut blocks = Vec::new();
                    let mut images = Vec::new();
                    for call_id in response_order.drain(..) {
                        let (response, attachments) = responses
                            .remove(call_id)
                            .ok_or_else(|| unsupported("missing tool response"))?;
                        blocks.extend(response);
                        images.extend(attachments);
                    }
                    blocks.extend(images);
                    append(&mut contents, "user", blocks);
                }
            }
            kind => return Err(unsupported(&format!("input item {kind}"))),
        }
    }
    if !pending.is_empty() {
        return Err(unsupported("tool call without output"));
    }
    if contents.is_empty() {
        return Err(unsupported("empty conversation"));
    }
    result["contents"] = json!(contents);
    if !system.is_empty() {
        if system.iter().any(|part| !part["text"].is_string()) {
            return Err(unsupported("non-text system instructions"));
        }
        result["systemInstruction"] = json!({"parts":system});
    }
    if !specs.is_empty() {
        let mut decls = Vec::new();
        for tool in &specs {
            let mut decl = Map::new();
            decl.insert("name".into(), json!(tool.wire));
            decl.insert(
                "parametersJsonSchema".into(),
                tool.definition["parameters"].clone(),
            );
            if let Some(desc) = tool.definition.get("description") {
                decl.insert("description".into(), desc.clone());
            }
            decls.push(decl);
        }
        result["tools"] = json!([{"functionDeclarations":decls}]);
    }
    if let Some(choice) = request.get("tool_choice").filter(|v| !v.is_null()) {
        let config = match choice.as_str() {
            Some("auto" | "none") if specs.is_empty() => Value::Null,
            Some("auto") => json!({"mode":"AUTO"}),
            Some("none") => json!({"mode":"NONE"}),
            Some("required") if !specs.is_empty() => json!({"mode":"ANY"}),
            None if matches!(choice["type"].as_str(), Some("function" | "custom")) => {
                let spec = lookup(&specs, text(choice, "name")?, choice["namespace"].as_str())?;
                json!({"mode":"ANY","allowedFunctionNames":[spec.wire]})
            }
            _ => return Err(unsupported("tool_choice")),
        };
        if !config.is_null() {
            result["toolConfig"] = json!({"functionCallingConfig":config});
        }
    }
    let config = generation_config(&request, model)?;
    if config.as_object().is_some_and(|c| !c.is_empty()) {
        result["generationConfig"] = config;
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::super::encoded;
    use super::*;

    #[test]
    fn gemini_endpoints_keep_relay_prefix_and_model_out_of_query() {
        let base = "https://relay.invalid/antigravity/v1beta/models?region=west&alt=json";
        assert_eq!(endpoint(base, "models/gemini-3-pro", true).unwrap(),
            "https://relay.invalid/antigravity/v1beta/models/gemini-3-pro:streamGenerateContent?region=west&alt=sse");
        assert_eq!(
            endpoint("https://relay.invalid/v1", "gemini-2.5-flash", false).unwrap(),
            "https://relay.invalid/v1beta/models/gemini-2.5-flash:generateContent"
        );
        for model in [
            "",
            "..",
            "../../escape",
            "?x",
            "a%2Fb",
            "a:predict",
            "models/../models/a",
        ] {
            assert!(endpoint(base, model, true).is_err(), "{model}");
        }
    }

    #[test]
    fn gemini_request_preserves_codex_messages_images_and_generation_options() {
        let request = json!({"model":"gemini-3.1-pro","instructions":"Be brief","input":[
            {"role":"developer","content":[{"type":"input_text","text":"List the colors"}]},
            {"role":"user","content":[{"type":"input_image","image_url":"data:image/png;base64,YQ=="},{"type":"input_text","text":"Please"}]},
            {"role":"assistant","content":"Blue"},
            {"role":"user","content":"again"}],
            "max_output_tokens":150,"stream":true,"reasoning":{"effort":"xhigh","summary":"auto"},
            "tools":[{"type":"web_search_preview"},{"type":"tool_search"},{"type":"image_generation","quality":"auto"}],"tool_choice":"auto",
            "text":{"format":{"type":"json_schema","schema":{"type":"object"}}}});
        let out = prepare(&request).unwrap();
        assert_eq!(
            out["systemInstruction"]["parts"],
            json!([{"text":"Be brief"},{"text":"List the colors"}])
        );
        assert_eq!(
            out["contents"][0]["parts"][0]["inlineData"],
            json!({"data":"YQ==","mimeType":"image/png"})
        );
        assert_eq!(
            out["contents"][1],
            json!({"role":"model","parts":[{"text":"Blue"}]})
        );
        assert_eq!(out["contents"][2]["parts"][0]["text"], "again");
        assert_eq!(
            out["generationConfig"],
            json!({"maxOutputTokens":150,"responseMimeType":"application/json","responseJsonSchema":{"type":"object"},"thinkingConfig":{"thinkingLevel":"high","includeThoughts":true}})
        );
        assert!(
            out.get("model").is_none() && out.get("tools").is_none() && out.get("stream").is_none()
        );
        assert!(prepare(&json!({"model":"gemini-2.5-flash","input":[{"role":"user","content":[{"type":"input_image","image_url":"data:image/jpeg;base64,%"}]}]})).is_err());
        let mut greeting = json!({"model":"gemini-2.5-flash","input":"你好","tools":[{"type":"image_generation"},{"type":"function","name":"read_file"}],"tool_choice":"auto"});
        let converted = prepare(&greeting).unwrap();
        let declarations = converted["tools"][0]["functionDeclarations"]
            .as_array()
            .unwrap();
        assert_eq!(declarations.len(), 1);
        assert_eq!(declarations[0]["name"], "read_file");
        greeting["tools"] = json!([{"type":"image_generation"}]);
        for choice in [
            json!({"type":"image_generation"}),
            json!("image_generation"),
        ] {
            greeting["tool_choice"] = choice;
            assert!(prepare(&greeting).unwrap_err().contains("image_generation"));
        }
    }

    #[test]
    fn gemini_parallel_custom_and_namespace_calls_replay_the_native_ids_and_signatures() {
        let model = "gemini-3.1-pro";
        let call = |name, id, sig| {
            encoded(
                json!({"protocol":"geminiGenerateContent","model":model,"name":name,"id":id,"thoughtSignature":sig}),
            )
        };
        let a = call("fs__read", Some("native-id"), Some("sig-a"));
        let b = call("edit", None, None);
        let reasoning = encoded(
            json!({"protocol":"geminiGenerateContent","model":model,"parts":[{"thought":true,"text":"thought","thoughtSignature":"sig-thought"},{"text":"","thoughtSignature":"sig-text"}]}),
        );
        let request = json!({"model":model,"input":[
            {"role":"user","content":"Fix it"},
            {"type":"reasoning","encrypted_content":reasoning},
            {"role":"assistant","content":"Opening the file"},
            {"type":"function_call","call_id":a,"namespace":"fs","name":"read","arguments":"{\"name\":\"a\"}"},
            {"type":"custom_tool_call","call_id":b,"name":"edit","input":"edit(a)"},
            {"type":"custom_tool_call_output","call_id":b,"output":"edit done"},
            {"type":"function_call_output","call_id":a,"output":[{"type":"input_text","text":"image"},{"type":"input_image","image_url":"data:image/png;base64,YQ=="}]}],
            "tools":[{"type":"tool_search"},{"type":"namespace","name":"fs","tools":[{"type":"function","name":"read","parameters":{"type":"object","properties":{"name":{"type":"string"}}}}]},
                {"type":"custom","name":"edit","format":{"type":"grammar","definition":"start: \"edit\""}}],
            "tool_choice":{"type":"function","namespace":"fs","name":"read"}});
        let out = prepare(&request).unwrap();
        assert_eq!(
            out["tools"][0]["functionDeclarations"][0]["name"],
            "fs__read"
        );
        assert_eq!(
            out["tools"][0]["functionDeclarations"][1]["parametersJsonSchema"]["required"],
            json!(["input"])
        );
        assert_eq!(
            out["toolConfig"]["functionCallingConfig"],
            json!({"mode":"ANY","allowedFunctionNames":["fs__read"]})
        );
        let model_turn = &out["contents"][1]["parts"];
        assert_eq!(model_turn[0]["thoughtSignature"], "sig-thought");
        assert_eq!(
            model_turn[1],
            json!({"text":"Opening the file","thoughtSignature":"sig-text"})
        );
        assert_eq!(
            model_turn[2],
            json!({"functionCall":{"name":"fs__read","args":{"name":"a"},"id":"native-id"},"thoughtSignature":"sig-a"})
        );
        assert_eq!(
            model_turn[3],
            json!({"functionCall":{"name":"edit","args":{"input":"edit(a)"}}})
        );
        let results = &out["contents"][2]["parts"];
        assert_eq!(results[0]["functionResponse"]["id"], "native-id");
        assert_eq!(
            results[0]["functionResponse"]["parts"][0]["inlineData"]["data"],
            "YQ=="
        );
        assert_eq!(
            results[1]["functionResponse"],
            json!({"name":"edit","response":{"output":"edit done"}})
        );
    }

    #[test]
    fn gemini_request_checks_tool_history_and_excludes_foreign_envelopes() {
        let req = json!({"model":"gemini-2.5-pro","input":[
            {"role":"user","content":"hi"},
            {"type":"reasoning","encrypted_content":encoded(json!({"protocol":"geminiGenerateContent","model":"other","parts":[{"text":"secret","thought":true}]}))},
            {"type":"web_search_call","action":{"query":"yesterday"}},
            {"type":"tool_search_output","tools":["read"]}],"reasoning":{"effort":"none"}});
        let converted = prepare(&req).unwrap();
        assert!(!converted.to_string().contains("secret"));
        assert!(converted.to_string().contains("yesterday"));
        assert_eq!(
            converted["generationConfig"]["thinkingConfig"]["thinkingBudget"],
            128
        );
        let unmatched = json!({"model":"gemini","input":[{"type":"function_call_output","call_id":"no","output":"x"}]});
        assert!(prepare(&unmatched).is_err());
    }

    #[test]
    fn gemini_replays_other_models_parallel_tool_calls_as_recorded_history() {
        let model = "gemini-3.1-pro";
        let other = encoded(
            json!({"protocol":"geminiGenerateContent","model":"gemini-2.5-pro",
            "name":"edit","id":"other-native-id","thoughtSignature":"other-sig"}),
        );
        let arguments = "{ \"path\": \"previous.png\" }";
        let request = json!({"model":model,"tools":[{"type":"custom","name":"edit"}],"input":[
            {"role":"user","content":"Inspect these files"},
            {"type":"function_call","call_id":"call_a","namespace":"removed","name":"open","arguments":arguments},
            {"type":"custom_tool_call","call_id":other,"name":"edit","input":"fix('a')\n"},
            {"type":"custom_tool_call_output","call_id":other,"output":"FAILED: permission denied"},
            {"type":"function_call_output","call_id":"call_a","output":[
                {"type":"input_image","image_url":"data:image/png;base64,YQ=="},
                {"type":"input_text","text":"first frame"},
                {"type":"input_image","image_url":"https://example.invalid/frame2.jpg"}]},
            {"role":"user","content":"What did the tools report?"}]});
        let converted = prepare(&request).unwrap();
        assert_eq!(
            converted["contents"][1],
            json!({"role":"model","parts":[
            {"text":format!("Historical tool call #1 removed__open\n{arguments}")},
            {"text":"Historical tool call #2 edit\nfix('a')\n"}]})
        );
        assert_eq!(
            converted["contents"][2],
            json!({"role":"user","parts":[
            {"text":"Historical tool output #1 removed__open"},
            {"inlineData":{"mimeType":"image/png","data":"YQ=="}},
            {"text":"first frame"},
            {"fileData":{"fileUri":"https://example.invalid/frame2.jpg"}},
            {"text":"Historical tool output #2 edit"},
            {"text":"FAILED: permission denied"},
            {"text":"What did the tools report?"}]})
        );
        let wire = converted.to_string();
        for field in [
            "\"functionCall\"",
            "\"functionResponse\"",
            "other-sig",
            "other-native-id",
            &other,
        ] {
            assert!(!wire.contains(field), "{field}");
        }
        let call = &request["input"][1];
        for (items, expected) in [
            (json!([call]), "without output"),
            (json!([call, call]), "duplicate"),
        ] {
            assert!(prepare(&json!({"model":model,"input":items}))
                .unwrap_err()
                .contains(expected));
        }
    }

    #[test]
    fn gemini_long_namespace_tool_alias_survives_generate_reply_and_next_turn() {
        use super::super::convert_response;
        let ns = "mcp__external_partner__subsystem_api_for_enterprise_project_management";
        let name = "search all linked tickets/批量查询";
        let mut request = json!({"model":"gemini-3-flash","input":"Find my tickets","tools":[
            {"type":"namespace","name":ns,"tools":[{"type":"function","name":name,"parameters":{"type":"object"}}]},
            {"type":"function","name":"read_file"}]});
        let wire = prepare(&request).unwrap()["tools"][0]["functionDeclarations"][0]["name"]
            .as_str()
            .unwrap()
            .to_owned();
        assert_ne!(wire, name);
        assert!(wire.len() <= 64 && wire.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_'));
        assert_ne!(
            tool_wire_name("invalid/name", name, Some("another-namespace")).unwrap(),
            wire
        );
        assert_eq!(
            prepare(&request).unwrap()["tools"][0]["functionDeclarations"][1]["name"],
            "read_file"
        );
        let reply = json!({"candidates":[{"content":{"role":"model","parts":[{
            "functionCall":{"name":wire,"args":{}},"thoughtSignature":"sig"
        }]},"finishReason":"STOP"}]});
        let converted =
            convert_response(Protocol::GeminiGenerateContent, &reply, &request).unwrap();
        let call = &converted["output"][0];
        assert_eq!(call["namespace"], ns);
        assert_eq!(call["name"], name);
        request["input"] = json!([{"role":"user","content":"Find my tickets"},call,
            {"type":"function_call_output","call_id":call["call_id"],"output":"Found 1"}]);
        let next = prepare(&request).unwrap();
        assert_eq!(
            next["contents"][1]["parts"][0]["functionCall"]["name"],
            wire
        );
        assert_eq!(next["contents"][1]["parts"][0]["thoughtSignature"], "sig");
        assert_eq!(
            next["contents"][2]["parts"][0]["functionResponse"]["name"],
            wire
        );
        assert!(super::super::tools(&request, Protocol::ChatCompletions).is_err());
        request.as_object_mut().unwrap().remove("tools");
        assert_eq!(prepare(&request).unwrap()["contents"], next["contents"]);
        request["input"][1]["name"] = json!("different");
        assert!(prepare(&request).unwrap_err().contains("tool name"));
    }
}
