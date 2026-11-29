//! Gemini GenerateContentResponse conversion. JSON replies and native SSE
//! chunks share the Responses event writer and terminal-state handling.
use super::{encoded, unsupported, PendingTool, StreamAdapter};
use serde_json::{json, Value};

impl StreamAdapter {
    pub(super) fn handle_gemini(&mut self, value: &Value, out: &mut Vec<u8>) -> Result<(), String> {
        if let Some(error) = value.get("error").filter(|error| !error.is_null()) {
            self.fail(
                error["message"].as_str().unwrap_or("Gemini 模型请求失败。"),
                out,
            );
            return Ok(());
        }
        if let Some(usage) = value.get("usageMetadata") {
            self.gemini_usage(usage)?;
        }
        let blocked = value
            .pointer("/promptFeedback/blockReason")
            .and_then(Value::as_str);
        if blocked.is_some_and(|reason| !reason.is_empty() && reason != "BLOCK_REASON_UNSPECIFIED")
        {
            self.finish_reason = Some("content_filter".into());
            return Ok(());
        }
        let Some(candidates) = value.get("candidates") else {
            if value.get("usageMetadata").is_some() || value.get("promptFeedback").is_some() {
                return Ok(());
            }
            return Err(unsupported("Gemini response without candidates"));
        };
        let candidates = candidates
            .as_array()
            .ok_or_else(|| unsupported("Gemini candidates"))?;
        if candidates.is_empty() {
            return Ok(());
        }
        if candidates.len() != 1
            || candidates[0]
                .get("index")
                .is_some_and(|index| index.as_u64() != Some(0))
        {
            return Err(unsupported("multiple Gemini candidates"));
        }
        let candidate = &candidates[0];
        if let Some(content) = candidate.get("content") {
            if let Some(parts) = content.get("parts") {
                for part in parts
                    .as_array()
                    .ok_or_else(|| unsupported("Gemini content.parts"))?
                {
                    if self.finish_reason.is_some() {
                        return Err(unsupported("Gemini content after finishReason"));
                    }
                    self.gemini_part(part, out)?;
                }
            } else if candidate.get("finishReason").is_none() {
                return Err(unsupported("Gemini content without parts"));
            }
        }
        if let Some(reason) = candidate.get("finishReason") {
            let reason = reason
                .as_str()
                .ok_or_else(|| unsupported("Gemini finishReason"))?;
            match reason {
                "FINISH_REASON_UNSPECIFIED" | "" => {}
                "STOP" if self.items.is_empty() => self.fail("Gemini 未返回对话内容。", out),
                "STOP" => self.finish_reason = Some("stop".into()),
                "MAX_TOKENS" => self.finish_reason = Some("max_tokens".into()),
                "SAFETY"
                | "RECITATION"
                | "BLOCKLIST"
                | "PROHIBITED_CONTENT"
                | "SPII"
                | "IMAGE_SAFETY"
                | "IMAGE_RECITATION"
                | "IMAGE_PROHIBITED_CONTENT" => self.finish_reason = Some("content_filter".into()),
                other => {
                    let detail = candidate["finishMessage"].as_str().unwrap_or(other);
                    self.fail(&format!("Gemini 提前结束（{other}）：{detail}"), out);
                }
            }
        }
        Ok(())
    }

    fn gemini_part(&mut self, part: &Value, out: &mut Vec<u8>) -> Result<(), String> {
        let signature = part.get("thoughtSignature");
        if signature.is_some_and(|signature| !signature.is_string()) {
            return Err(unsupported("Gemini thoughtSignature"));
        }
        if let Some(call) = part.get("functionCall") {
            let name = call
                .get("name")
                .and_then(Value::as_str)
                .ok_or_else(|| unsupported("Gemini functionCall.name"))?;
            if !self.list.iter().any(|tool| tool.wire == name) {
                return Err(unsupported(&format!("undeclared Gemini function {name}")));
            }
            if call.get("partialArgs").is_some()
                || call.get("willContinue").and_then(Value::as_bool) == Some(true)
            {
                return Err(unsupported("Gemini partial function call arguments"));
            }
            let args = match call.get("args") {
                Some(args) if args.is_object() => args.to_string(),
                None => "{}".to_string(),
                _ => return Err(unsupported("Gemini functionCall.args")),
            };
            if call.get("id").is_some_and(|id| !id.is_string()) {
                return Err(unsupported("Gemini functionCall.id"));
            }
            // Gemini normally supplies no ID. Distinct parallel calls can
            // also have the same name and arguments. The nonce identifies
            // the Responses call while preserving native metadata verbatim.
            let index = self.pending.len() as u64;
            let id = encoded(json!({
                "protocol":"geminiGenerateContent", "model": self.model, "name":name,
                "id":call.get("id"), "thoughtSignature":signature,
                "nonce":format!("{}_{index}", self.id),
            }));
            self.text_index = None;
            self.pending.insert(
                index,
                PendingTool {
                    id,
                    name: name.to_owned(),
                    arguments: args,
                    ..Default::default()
                },
            );
            return self.tool(index, out);
        }
        let text = part
            .get("text")
            .map(|v| v.as_str().ok_or_else(|| unsupported("Gemini part.text")))
            .transpose()?;
        let thought = part
            .get("thought")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if text.is_none() && signature.is_none() {
            return Err(unsupported("Gemini non-conversation part"));
        }
        if thought {
            self.text_index = None;
            self.gemini_reasoning_segment(out);
            if let Some(delta) = text.filter(|delta| !delta.is_empty()) {
                self.add_reasoning(delta, out);
            }
        } else if let Some(delta) = text.filter(|delta| !delta.is_empty()) {
            let index = match self.text_index {
                Some(index) => index,
                None => {
                    let index = self.message(out);
                    self.text_index = Some(index);
                    index
                }
            };
            self.add_text(index, delta, out);
        }
        if thought || signature.is_some() {
            if !thought {
                self.gemini_reasoning_segment(out);
                self.text_index = None;
            }
            let mut replay = json!({"text": if thought { text.unwrap_or("") } else { "" }});
            if thought {
                replay["thought"] = Value::Bool(true);
            }
            if let Some(signature) = signature {
                replay["thoughtSignature"] = signature.clone();
            }
            self.thinking.insert(self.thinking.len() as u64, replay);
        }
        Ok(())
    }

    // Signed Parts must keep their original position relative to other
    // messages and calls. Seal a prior segment before opening a later one.
    fn gemini_reasoning_segment(&mut self, out: &mut Vec<u8>) {
        if let Some(previous) = self.reasoning_index {
            if previous + 1 == self.items.len() {
                return;
            }
            self.items[previous]["encrypted_content"] =
                json!(encoded(self.gemini_reasoning_envelope()));
            self.reasoning_index = None;
            self.reasoning_text.clear();
            self.thinking.clear();
        }
        self.reasoning(out);
    }

    pub(super) fn gemini_reasoning_envelope(&self) -> Value {
        json!({"protocol":"geminiGenerateContent","model":self.model,"parts":self.thinking.values().collect::<Vec<_>>()})
    }

    fn gemini_usage(&mut self, usage: &Value) -> Result<(), String> {
        if !usage.is_object() {
            return Err(unsupported("Gemini usageMetadata"));
        }
        let count = |name: &str| -> Result<Option<u64>, String> {
            usage
                .get(name)
                .map(|value| {
                    value
                        .as_u64()
                        .ok_or_else(|| unsupported(&format!("Gemini usageMetadata.{name}")))
                })
                .transpose()
        };
        let cached = count("cachedContentTokenCount")?;
        let thoughts = count("thoughtsTokenCount")?;
        let previous_thoughts = self.usage["output_tokens_details"]["reasoning_tokens"]
            .as_u64()
            .unwrap_or(0);
        let thoughts = thoughts.unwrap_or(previous_thoughts);
        let previous_output = self.usage["output_tokens"].as_u64().unwrap_or(0);
        let generated = count("candidatesTokenCount")?
            .unwrap_or(previous_output.saturating_sub(previous_thoughts));
        let output = generated.saturating_add(thoughts);
        let old_input = self.usage["input_tokens"].as_u64().unwrap_or(0);
        let input = match count("promptTokenCount")? {
            Some(tokens) => tokens.saturating_add(count("toolUsePromptTokenCount")?.unwrap_or(0)),
            None => old_input,
        };
        self.usage["input_tokens"] = json!(input);
        self.usage["output_tokens"] = json!(output);
        self.usage["total_tokens"] =
            json!(count("totalTokenCount")?.unwrap_or_else(|| input.saturating_add(output)));
        if let Some(cached) = cached {
            self.usage["input_tokens_details"]["cached_tokens"] = json!(cached);
        }
        self.usage["output_tokens_details"]["reasoning_tokens"] = json!(thoughts);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::super::{convert_response, convert_response_sse, decode, Protocol};
    use super::*;

    const PROTOCOL: Protocol = Protocol::GeminiGenerateContent;
    fn request() -> Value {
        json!({"model":"gemini-pro","tools":[{"type":"namespace","name":"fs","tools":[
            {"type":"function","name":"read","parameters":{"type":"object"}},
            {"type":"custom","name":"patch"}
        ]}]})
    }
    fn candidate(parts: Value, finish: &str) -> Value {
        json!({"candidates":[{"content":{"role":"model","parts":parts},"finishReason":finish}]})
    }
    fn events(bytes: &[u8]) -> Vec<Value> {
        std::str::from_utf8(bytes)
            .unwrap()
            .lines()
            .filter_map(|line| line.strip_prefix("data: "))
            .map(|line| serde_json::from_str(line).unwrap())
            .collect()
    }

    #[test]
    fn gemini_json_preserves_signed_reasoning_parallel_calls_and_usage() {
        let mut wire = candidate(
            json!([
                {"text":"考虑","thought":true,"thoughtSignature":"sig1"},
                {"text":"答"},
                {"functionCall":{"name":"fs__read","args":{"path":"a"},"id":"up-id"},"thoughtSignature":"sig2"},
                {"functionCall":{"name":"fs__read","args":{"path":"b"}}},
                {"functionCall":{"name":"fs__patch","args":{"input":"raw\npatch"}}}
            ]),
            "STOP",
        );
        wire["usageMetadata"] = json!({"promptTokenCount":12,"toolUsePromptTokenCount":2,"thoughtsTokenCount":4,"candidatesTokenCount":6,"cachedContentTokenCount":3,"totalTokenCount":24});
        let result = convert_response(PROTOCOL, &wire, &request()).unwrap();
        assert_eq!(result["status"], "completed");
        assert_eq!(result["output"][0]["summary"][0]["text"], "考虑");
        let reasoning = decode(result["output"][0]["encrypted_content"].as_str().unwrap()).unwrap();
        assert_eq!(
            reasoning["parts"][0],
            wire["candidates"][0]["content"]["parts"][0]
        );
        assert_eq!(result["output"][1]["content"][0]["text"], "答");
        let call = &result["output"][2];
        assert_eq!(call["namespace"], "fs");
        assert_eq!(call["name"], "read");
        let original = decode(call["call_id"].as_str().unwrap()).unwrap();
        assert_eq!(original["name"], "fs__read");
        assert_eq!(original["id"], "up-id");
        assert_eq!(original["thoughtSignature"], "sig2");
        assert_ne!(call["call_id"], result["output"][3]["call_id"]);
        assert_eq!(result["output"][4]["input"], "raw\npatch");
        assert_eq!(
            result["usage"],
            json!({"input_tokens":14,"output_tokens":10,"total_tokens":24,"input_tokens_details":{"cached_tokens":3},"output_tokens_details":{"reasoning_tokens":4}})
        );
    }

    #[test]
    fn gemini_sse_emits_incremental_text_and_one_terminal_event() {
        let first = candidate(json!([{"text":"你好"}]), "FINISH_REASON_UNSPECIFIED");
        let second = candidate(json!([{"text":"呀"}]), "STOP");
        let usage = json!({"usageMetadata":{"totalTokenCount":3,"promptTokenCount":1,"candidatesTokenCount":2}});
        let stream = format!("data: {first}\r\n\r\ndata: {second}\n\ndata: {usage}\n\n");
        let mut adapter = StreamAdapter::new(PROTOCOL, &request()).unwrap();
        let mut out = Vec::new();
        for chunk in stream.as_bytes().chunks(3) {
            out.extend(adapter.push(chunk).unwrap());
        }
        assert_eq!(
            events(&out)
                .iter()
                .filter(|event| event["type"] == "response.output_text.delta")
                .count(),
            2
        );
        out.extend(adapter.finish().unwrap());
        let emitted = events(&out);
        for (i, event) in emitted.iter().enumerate() {
            assert_eq!(event["sequence_number"], i);
        }
        let completed = emitted.last().unwrap();
        assert_eq!(completed["type"], "response.completed");
        assert_eq!(
            completed["response"]["output"][0]["content"][0]["text"],
            "你好呀"
        );
        assert_eq!(completed["response"]["usage"]["total_tokens"], 3);
        assert!(adapter.finish().unwrap().is_empty());
    }

    #[test]
    fn gemini_text_signatures_replay_on_the_correct_parts() {
        let parts = json!([
            {"thought":true,"text":"think","thoughtSignature":"s1"},
            {"text":"first","thoughtSignature":"s2"},
            {"text":"second","thoughtSignature":"s3"}
        ]);
        let mut next = request();
        let generated =
            convert_response(PROTOCOL, &candidate(parts.clone(), "STOP"), &next).unwrap();
        let mut input = vec![json!({"role":"user","content":"first turn"})];
        input.extend(generated["output"].as_array().unwrap().iter().cloned());
        input.push(json!({"role":"user","content":"next turn"}));
        next["input"] = json!(input);
        let replay = super::super::prepare_request(PROTOCOL, &next).unwrap();
        assert_eq!(replay["contents"][1]["parts"], parts);
    }

    #[test]
    fn gemini_distinguishes_blocked_limited_interrupted_and_invalid_streams() {
        for (wire, reason) in [
            (
                json!({"promptFeedback":{"blockReason":"SAFETY"}}),
                "content_filter",
            ),
            (
                candidate(json!([{"text":"truncated"}]), "MAX_TOKENS"),
                "max_output_tokens",
            ),
            (
                candidate(json!([{"text":"lost"}]), ""),
                "upstream_stream_interrupted",
            ),
        ] {
            let bytes = convert_response_sse(PROTOCOL, &wire, &request()).unwrap();
            let e = events(&bytes);
            let last = e.last().unwrap();
            assert_eq!(last["type"], "response.incomplete");
            assert_eq!(last["response"]["incomplete_details"]["reason"], reason);
        }
        let bytes = convert_response_sse(
            PROTOCOL,
            &candidate(json!([]), "MALFORMED_FUNCTION_CALL"),
            &request(),
        )
        .unwrap();
        assert_eq!(events(&bytes).last().unwrap()["type"], "response.failed");
        for part in [
            json!({"functionCall":{"name":"missing","args":{}}}),
            json!({"functionCall":{"name":"fs__read","args":[]}}),
        ] {
            assert!(
                convert_response(PROTOCOL, &candidate(json!([part]), "STOP"), &request()).is_err()
            );
        }
        let mut a = StreamAdapter::new(PROTOCOL, &request()).unwrap();
        let failure = r#"data: {"error":{"message":"quota exhausted"}}"#;
        let bytes = a.push(format!("{failure}\n\n").as_bytes()).unwrap();
        assert_eq!(events(&bytes).last().unwrap()["type"], "response.failed");
        assert!(a.finish().unwrap().is_empty());
    }
}
