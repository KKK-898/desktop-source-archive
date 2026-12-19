//! Forward native Responses SSE after the one-time history recovery probe.
//! Only complete events reach the client. A broken stream can then be ended
//! with a single parseable failure, even if it broke in the middle of JSON.

use super::aggregate_errors::{self, Context};
use serde_json::{json, Value};
use std::io::Write;

// The final native event can include all output items and inline images.
const MAX_EVENT: usize = 32 * 1024 * 1024;

pub(super) struct Forwarder {
    ctx: Context,
    frame: Vec<u8>,
    sequence: u64,
    ended: bool,
}

impl Forwarder {
    pub(super) fn new(ctx: &Context) -> Self {
        Self {
            ctx: ctx.clone(),
            frame: Vec::new(),
            sequence: 0,
            ended: false,
        }
    }

    pub(super) fn push(&mut self, chunk: &[u8], out: &mut impl Write) -> Result<bool, String> {
        if self.ended {
            return Ok(true);
        }
        let mut start = 0;
        for end in memchr::memchr2_iter(b'\r', b'\n', chunk) {
            let part = &chunk[start..=end];
            if part.len() > MAX_EVENT - self.frame.len() {
                return self.oversized(out);
            }
            self.frame.extend_from_slice(part);
            start = end + 1;
            if self.frame.ends_with(b"\n\n")
                || self.frame.ends_with(b"\n\r\n")
                || self.frame.ends_with(b"\r\r")
            {
                self.dispatch(None, out)?;
                if self.ended {
                    return Ok(true);
                }
            }
        }
        if chunk.len() - start > MAX_EVENT - self.frame.len() {
            return self.oversized(out);
        }
        self.frame.extend_from_slice(&chunk[start..]);
        Ok(false)
    }

    pub(super) fn finish(&mut self, reason: &str, out: &mut impl Write) -> Result<(), String> {
        if !self.ended {
            // A gateway may leave off the last blank line. Surface any
            // parseable error, but never infer a success from a partial frame.
            self.dispatch(Some(reason), out)?;
        }
        Ok(())
    }

    fn oversized(&mut self, out: &mut impl Write) -> Result<bool, String> {
        self.fail(&Value::Null, "上游单个 SSE 事件超过 32 MiB。", out)?;
        Ok(true)
    }

    fn dispatch(&mut self, interrupted: Option<&str>, out: &mut impl Write) -> Result<(), String> {
        let raw = std::str::from_utf8(&self.frame);
        let Ok(raw) = raw else {
            return self.fail(
                &Value::Null,
                interrupted.unwrap_or("上游 SSE 编码无效。"),
                out,
            );
        };
        let mut event = "";
        let mut data = String::new();
        for line in raw.trim_start_matches('\u{feff}').split(['\r', '\n']) {
            let Some((field, value)) = line.split_once(':') else {
                continue;
            };
            let value = value.strip_prefix(' ').unwrap_or(value);
            match field {
                "event" => event = value,
                "data" => {
                    if !data.is_empty() {
                        data.push('\n');
                    }
                    data.push_str(value);
                }
                _ => {}
            }
        }

        // Some gateways return an ordinary JSON error under an SSE content
        // type. Extract its diagnostic instead of copying raw credentials.
        let bare = raw.trim_start_matches('\u{feff}').trim();
        let unframed = data.is_empty() && bare.starts_with(['{', '[', '<']);
        if unframed {
            data.push_str(bare);
        }
        let data = data.trim();
        if data == "[DONE]" {
            // Responses needs its own terminal event. A bare Chat sentinel
            // cannot prove the turn completed or any tool ran successfully.
            return self.fail(
                &Value::Null,
                "上游提前结束，未返回 Responses 结束事件。",
                out,
            );
        }
        let error_event = matches!(event, "error" | "response.failed");
        if error_event || (!data.is_empty() && event != "ping") {
            let value = match serde_json::from_str::<Value>(data) {
                Ok(value) => value,
                Err(_) if error_event && !data.is_empty() && !data.starts_with(['{', '[', '<']) => {
                    return self.fail(&Value::Null, data, out);
                }
                Err(_) => {
                    return self.fail(
                        &Value::Null,
                        interrupted.unwrap_or("上游 SSE 数据不是有效 JSON。"),
                        out,
                    );
                }
            };
            let kind = value["type"].as_str().unwrap_or(event);
            self.sequence = value["sequence_number"].as_u64().unwrap_or(self.sequence);
            if error_event
                || matches!(kind, "error" | "response.failed")
                || !value["error"].is_null()
                || !value["response"]["error"].is_null()
                || value["response"]["status"] == "failed"
            {
                let detail = aggregate_errors::detail(&value)
                    .or_else(|| aggregate_errors::detail(&value["response"]))
                    .unwrap_or("上游返回了失败事件。");
                return self.fail(&value, detail, out);
            }
            if unframed {
                return self.fail(&Value::Null, "上游返回了非流式数据。", out);
            }
            if interrupted.is_none() {
                self.sequence = self.sequence.saturating_add(1);
                self.ended = matches!(kind, "response.completed" | "response.incomplete");
            }
        }
        if let Some(reason) = interrupted {
            return self.fail(&Value::Null, reason, out);
        }
        out.write_all(&self.frame).map_err(|e| e.to_string())?;
        self.frame.clear();
        Ok(())
    }

    fn fail(&mut self, value: &Value, detail: &str, out: &mut impl Write) -> Result<(), String> {
        let error = value
            .pointer("/response/error")
            .or_else(|| value.get("error"))
            .filter(|e| e.is_object())
            .unwrap_or(value);
        let status = aggregate_errors::status(value).or_else(|| aggregate_errors::status(error));
        // Codex handles these codes specially (for example, context
        // compaction). Never copy an arbitrary provider error object, which
        // can also contain headers, inputs and diagnostic credentials.
        let code = match error["code"].as_str().or_else(|| error["type"].as_str()) {
            Some(
                code @ ("context_length_exceeded"
                | "insufficient_quota"
                | "credit_balance_exhausted"
                | "api_key_spend_limit_exceeded"
                | "project_spend_limit_exceeded"
                | "organization_spend_limit_exceeded"
                | "budget_reached"
                | "usage_not_included"
                | "model_not_found"
                | "invalid_prompt"
                | "rate_limit_exceeded"
                | "slow_down"
                | "server_is_overloaded"
                | "policy_capacity_unavailable"
                | "inference_hook_denied"
                | "content_policy_violation"
                | "bio_policy"
                | "cyber_policy"
                | "misalignment_policy_violation"),
            ) => code,
            _ => "upstream_error",
        };
        let retry_after = aggregate_errors::retry_after(value);
        let message = self.ctx.message(status, detail, retry_after.as_deref());
        let mut failed = json!({
            "type":"response.failed", "sequence_number":self.sequence,
            "response":{ "object":"response", "status":"failed", "error":{"code":code, "message":message} }
        });
        if let Some(seconds) = retry_after {
            failed["response"]["error"]["headers"] = json!({"retry-after": seconds});
        }
        self.ended = true;
        write!(out, "event: response.failed\ndata: {failed}\n\n").map_err(|e| e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stream() -> Forwarder {
        Forwarder::new(&Context::new("OpenAI", "test-model", "fake-key"))
    }

    fn failed_event(bytes: &[u8]) -> Value {
        let raw = std::str::from_utf8(bytes).unwrap();
        let data = raw.strip_prefix("event: response.failed\ndata: ").unwrap();
        let event: Value = serde_json::from_str(data.strip_suffix("\n\n").unwrap()).unwrap();
        assert_eq!(event["type"], "response.failed");
        assert_eq!(event["response"]["status"], "failed");
        let message = event["response"]["error"]["message"].as_str().unwrap();
        assert!(message.contains("OpenAI") && message.contains("test-model"));
        assert!(!raw.contains("fake-key"));
        event
    }

    #[test]
    fn preserves_native_events_across_fragments_and_stops_at_first_terminal() {
        for ending in ["\n", "\r\n", "\r"] {
            for kind in ["response.completed", "response.incomplete"] {
                let delta = "\u{feff}: keepalive\n\ndata: {\"type\":\"response.output_text.delta\",\ndata: \"delta\":\"回答\"}\n\n".replace('\n', ending);
                let terminal = format!("event: {kind}\ndata: {{\"type\":\"{kind}\"}}\n\n")
                    .replace('\n', ending);
                let mut forwarder = stream();
                let mut out = Vec::new();
                for byte in delta.as_bytes().chunks(1) {
                    assert!(!forwarder.push(byte, &mut out).unwrap());
                }
                assert_eq!(out, delta.as_bytes());
                let with_tail = format!("{terminal}data: [DONE]\n\n: keepalive\n\n");
                for byte in with_tail.as_bytes().chunks(1) {
                    forwarder.push(byte, &mut out).unwrap();
                }
                assert!(forwarder.push(b": heartbeat\n\n", &mut out).unwrap());
                forwarder.finish("late EOF", &mut out).unwrap();
                assert_eq!(out, format!("{delta}{terminal}").as_bytes());
            }
        }
    }

    #[test]
    fn converts_terminal_errors_without_echoing_the_error_envelope_or_tail() {
        let raw = json!({"type":"response.failed","sequence_number":7,
            "response":{"error":{"message":"window exceeded","code":"context_length_exceeded",
            "debug":"fake-key"},"metadata":{"prompt":"never copy me"}}});
        let frame = format!("data: {raw}\r\n\r\ndata: [DONE]\n\n");
        let mut out = Vec::new();
        assert!(stream().push(frame.as_bytes(), &mut out).unwrap());
        let event = failed_event(&out);
        assert_eq!(event["sequence_number"], 7);
        assert_eq!(
            event["response"]["error"]["code"],
            "context_length_exceeded"
        );
        assert!(!event.to_string().contains("never copy me"));
    }

    #[test]
    fn rate_limit_in_mislabeled_json_uses_provider_delay_and_keeps_only_safe_fields() {
        let raw = json!({"error":{"message":"分组请求过多","status":429,
            "code":"rate_limit_exceeded","headers":{"Retry-After":"30","Authorization":"fake-key"}}});
        for prefix in ["", "data: "] {
            let mut out = Vec::new();
            let frame = format!("{prefix}{raw}\n\n");
            assert!(stream().push(frame.as_bytes(), &mut out).unwrap());
            let event = failed_event(&out);
            assert_eq!(
                event["response"]["error"]["headers"],
                json!({"retry-after":"30"})
            );
            let message = event["response"]["error"]["message"].as_str().unwrap();
            assert!(message.contains("分组请求过多"));
            assert!(message.contains("HTTP 429"));
            assert!(message.contains("30 秒"));
        }
    }

    #[test]
    fn error_before_eof_is_preserved_even_when_the_blank_line_is_missing() {
        for ending in ["", "\n\n", "\r\n\r\n"] {
            let mut forwarder = stream();
            let mut out = Vec::new();
            let raw = format!("event: error\ndata: {{\"type\":\"error\",\"message\":\"temporary failure\"}}{ending}");
            assert_eq!(
                forwarder.push(raw.as_bytes(), &mut out).unwrap(),
                !ending.is_empty()
            );
            forwarder.finish("unexpected EOF", &mut out).unwrap();
            let event = failed_event(&out);
            assert!(event["response"]["error"]["message"]
                .as_str()
                .unwrap()
                .contains("temporary failure"));
        }
    }

    #[test]
    fn interrupted_stream_keeps_accepted_bytes_and_one_failure_without_partial_json() {
        let prefix = b"data: {\"type\":\"response.output_text.delta\",\"delta\":\"partial\",\"sequence_number\":5}\n\n";
        for tail in [
            "",
            "data: {\"message\":\"fake-key",
            "data: [DONE]\n\n",
            "data: {\"type\":\"response.completed\"}",
            "data: {invalid}\n\n",
        ] {
            let mut forwarder = stream();
            let mut out = Vec::new();
            assert!(!forwarder.push(prefix, &mut out).unwrap());
            forwarder.push(tail.as_bytes(), &mut out).unwrap();
            forwarder.finish("上游中断", &mut out).unwrap();
            forwarder.finish("second EOF", &mut out).unwrap();
            let failure = failed_event(out.strip_prefix(prefix).unwrap());
            assert_eq!(failure["sequence_number"], 6);
        }
    }

    #[test]
    fn rejects_unbounded_single_event_without_copying_it_to_the_client() {
        let mut out = Vec::new();
        assert!(stream().push(&vec![b'x'; MAX_EVENT + 1], &mut out).unwrap());
        failed_event(&out);
    }
}
