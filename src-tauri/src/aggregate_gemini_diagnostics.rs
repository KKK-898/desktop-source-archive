use reqwest::StatusCode;
use serde_json::Value;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Instant;

static REQUEST_SEQUENCE: AtomicU64 = AtomicU64::new(1);

pub(crate) struct RequestDiagnostics {
    request_id: String,
    model: String,
    input_count: usize,
    tool_count: usize,
    started: Instant,
    observed_status: Option<u16>,
    finished: bool,
}

impl RequestDiagnostics {
    pub(crate) fn start(payload: &Value, model: &str) -> Self {
        // An inbound request ID is an arbitrary header value and may itself be
        // a credential. Generate a local correlation ID instead of logging it.
        let request_id = format!(
            "gemini-local-{}",
            REQUEST_SEQUENCE.fetch_add(1, Ordering::Relaxed)
        );
        let diagnostics = Self {
            request_id,
            model: safe_identifier(model, 96),
            input_count: match payload.get("input") {
                Some(Value::Array(items)) => items.len(),
                Some(Value::Null) | None => 0,
                Some(_) => 1,
            },
            tool_count: count_tools(payload.get("tools")),
            started: Instant::now(),
            observed_status: None,
            finished: false,
        };
        diagnostics.log("start", None, 0);
        diagnostics
    }

    pub(crate) fn request_id(&self) -> &str {
        &self.request_id
    }

    pub(crate) fn observe_status(&mut self, status: StatusCode) {
        self.observed_status = Some(status.as_u16());
    }

    pub(crate) fn finish(&mut self, outcome: &str, status: Option<StatusCode>, byte_count: usize) {
        if self.finished {
            return;
        }
        self.observed_status = status.map(|value| value.as_u16()).or(self.observed_status);
        self.log(outcome, self.observed_status, byte_count);
        self.finished = true;
    }

    fn log(&self, outcome: &str, status: Option<u16>, byte_count: usize) {
        log::info!(
            "[aggregate-gemini] request_id={} model={} outcome={} status={} input_count={} tool_count={} byte_count={} elapsed_ms={}",
            self.request_id,
            self.model,
            outcome,
            status.map_or_else(|| "none".to_owned(), |value| value.to_string()),
            self.input_count,
            self.tool_count,
            byte_count,
            self.started.elapsed().as_millis(),
        );
    }
}

impl Drop for RequestDiagnostics {
    fn drop(&mut self) {
        if !self.finished {
            self.log("local_error", self.observed_status, 0);
        }
    }
}


fn safe_identifier(value: &str, limit: usize) -> String {
    value
        .chars()
        .take(limit)
        .map(|character| {
            if character.is_ascii_alphanumeric() || matches!(character, '-' | '_' | '.' | ':') {
                character
            } else {
                '_'
            }
        })
        .collect()
}

fn count_tools(value: Option<&Value>) -> usize {
    value
        .and_then(Value::as_array)
        .map(|tools| {
            tools
                .iter()
                .map(|tool| {
                    if tool.get("type").and_then(Value::as_str) == Some("namespace") {
                        tool.get("tools")
                            .and_then(Value::as_array)
                            .map_or(0, Vec::len)
                    } else {
                        1
                    }
                })
                .sum()
        })
        .unwrap_or(0)
}
