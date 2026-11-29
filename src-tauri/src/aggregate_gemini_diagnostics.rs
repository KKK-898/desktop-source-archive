use reqwest::header::{HeaderMap, HeaderValue, CONTENT_TYPE, RETRY_AFTER};
use reqwest::StatusCode;
use serde_json::{json, Map, Value};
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

pub(crate) fn safe_http_error_response(
    status: StatusCode,
    upstream_headers: &HeaderMap,
    request_id: &str,
) -> Result<(HeaderMap, Vec<u8>), String> {
    let retry_after = upstream_headers
        .get(RETRY_AFTER)
        .and_then(|value| value.to_str().ok())
        .and_then(normalized_retry_after);
    let retryable = status == StatusCode::TOO_MANY_REQUESTS || status.is_server_error();
    // Codex shows error.message in the reconnect details. Other JSON fields
    // are available to API consumers, but are absent from the desktop entry.
    let message = format!(
        "{} 本地请求号 {request_id}。",
        user_message(status, retry_after.as_deref())
    );
    let mut error = Map::from_iter([
        ("message".into(), Value::String(message)),
        ("type".into(), Value::String("upstream_error".into())),
        (
            "code".into(),
            Value::String("gemini_upstream_http_error".into()),
        ),
        ("status".into(), json!(status.as_u16())),
        ("retryable".into(), Value::Bool(retryable)),
        ("requestId".into(), Value::String(request_id.to_owned())),
    ]);
    if let Some(value) = &retry_after {
        error.insert("retryAfter".into(), Value::String(value.clone()));
    }
    let body = serde_json::to_vec(&json!({ "error": error }))
        .map_err(|error| format!("序列化 Gemini 上游错误响应失败：{error}"))?;
    let mut headers = HeaderMap::new();
    if let Some(value) = retry_after.and_then(|value| HeaderValue::from_str(&value).ok()) {
        headers.insert(RETRY_AFTER, value);
    }
    headers.insert(
        CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    Ok((headers, body))
}

fn normalized_retry_after(value: &str) -> Option<String> {
    let value = value.trim();
    if value.bytes().all(|byte| byte.is_ascii_digit()) {
        return value.parse::<u64>().ok().map(|seconds| seconds.to_string());
    }
    // The mail-date parser also accepts comments. Emit only a formatted UTC
    // date so no arbitrary upstream text gets into the response or the chat.
    let instant = chrono::DateTime::parse_from_rfc2822(value).ok()?;
    Some(
        instant
            .to_utc()
            .format("%a, %d %b %Y %H:%M:%S GMT")
            .to_string(),
    )
}

fn user_message(status: StatusCode, retry_after: Option<&str>) -> String {
    let retry = match retry_after {
        Some(value) if value.bytes().all(|byte| byte.is_ascii_digit()) => {
            format!("请在 {value} 秒后重试。")
        }
        Some(value) => format!("请在 {value} 后重试。"),
        None => "请稍后重试。".to_owned(),
    };
    match status {
        StatusCode::TOO_MANY_REQUESTS => format!("Gemini 上游请求过多（HTTP 429）。{retry}"),
        status if status.is_server_error() => {
            format!("Gemini 上游暂时不可用（HTTP {}）。{retry}", status.as_u16())
        }
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
            format!(
                "Gemini 上游鉴权失败（HTTP {}）。请检查该分组的上游账号或密钥。",
                status.as_u16()
            )
        }
        StatusCode::NOT_FOUND => {
            "Gemini 上游未找到模型或接口（HTTP 404）。请检查模型与上游地址。".to_owned()
        }
        _ => format!(
            "Gemini 上游拒绝了请求（HTTP {}）。请检查模型与请求参数。",
            status.as_u16()
        ),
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
