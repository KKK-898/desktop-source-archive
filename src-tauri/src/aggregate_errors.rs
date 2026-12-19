//! Diagnostics shown by Codex come from error.message. Never put raw URLs,
//! request bodies, arbitrary headers or provider error objects in that field.
use reqwest::header::{HeaderMap, HeaderValue, CONTENT_TYPE, RETRY_AFTER};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicU64, Ordering};

static REQUEST_SEQUENCE: AtomicU64 = AtomicU64::new(1);

#[derive(Clone)]
pub(crate) struct Context {
    provider: String,
    model: String,
    secret: String,
    pub(super) request_id: String,
}

pub(crate) fn detail(value: &Value) -> Option<&str> {
    [
        "/response/error/message",
        "/error/message",
        "/error/detail",
        "/error/error/message",
        "/message",
        "/detail",
        "/error_description",
        "/error",
        "/response/error",
        "/error/status",
        "/error/code",
        "/code",
    ]
    .iter()
    .find_map(|path| {
        value
            .pointer(path)?
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
    })
}

pub(crate) fn status(value: &Value) -> Option<u16> {
    [
        "/response/error/status",
        "/response/error/status_code",
        "/response/error/code",
        "/error/status",
        "/error/status_code",
        "/error/code",
        "/status",
        "/status_code",
        "/code",
    ]
    .iter()
    .find_map(|path| {
        let v = value.pointer(path)?;
        v.as_u64()
            .and_then(|n| u16::try_from(n).ok())
            .or_else(|| v.as_str()?.parse().ok())
            .filter(|n| (400..600).contains(n))
    })
}

fn retry_seconds(value: &Value) -> Option<u64> {
    let hint = value
        .get("retry_after")
        .or_else(|| value.get("retryAfter"))
        .or_else(|| {
            value
                .get("headers")?
                .as_object()?
                .iter()
                .find(|(key, _)| key.eq_ignore_ascii_case("retry-after"))
                .map(|(_, value)| value)
        })?;
    hint.as_u64().or_else(|| hint.as_str()?.trim().parse().ok())
}

pub(crate) fn retry_after(value: &Value) -> Option<String> {
    value
        .pointer("/response/error")
        .and_then(retry_seconds)
        .or_else(|| value.get("error").and_then(retry_seconds))
        .or_else(|| retry_seconds(value))
        .map(|n| n.to_string())
}

fn normalized_retry_after(value: &str) -> Option<String> {
    let value = value.trim();
    if value.bytes().all(|byte| byte.is_ascii_digit()) {
        return value.parse::<u64>().ok().map(|seconds| seconds.to_string());
    }
    // The date parser accepts arbitrary comments. Reformat before display.
    let instant = chrono::DateTime::parse_from_rfc2822(value).ok()?;
    Some(
        instant
            .to_utc()
            .format("%a, %d %b %Y %H:%M:%S GMT")
            .to_string(),
    )
}

fn sanitize(text: &str, secret: &str, limit: usize) -> String {
    if text.len() > 65536 {
        return String::new();
    }
    // Redact before truncation so a boundary cannot reveal part of the key.
    let clean = if secret.is_empty() {
        text.to_owned()
    } else {
        text.replace(secret, "[已隐藏]")
    };
    let lower = clean
        .to_ascii_lowercase()
        .split_whitespace()
        .collect::<String>();
    if clean.trim_start().starts_with(['<', '{', '['])
        || [
            "<html",
            "<!doctype",
            "<script",
            "://",
            "127.0.0.1",
            "localhost:",
            "authorization",
            "bearer",
            "cookie:",
            "cookie=",
            "token=",
            "token:",
            "token\":",
            "password",
            "api_key",
            "api-key",
            "apikey",
            "sk-",
            "eyjh",
            "aiza",
            "gaoge-protocol:",
            "data:image",
            "c:\\",
            ":\\users\\",
            "/users/",
            "/home/",
            "\"input\"",
            "\"messages\"",
        ]
        .iter()
        .any(|s| lower.contains(s))
    {
        return String::new();
    }
    clean
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .filter(|c| {
            !c.is_control() && !matches!(c, '\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
        })
        .take(limit)
        .collect()
}

fn advice(status: Option<u16>, reason: &str) -> (&'static str, &'static str) {
    let lower = reason.to_ascii_lowercase();
    if [
        "insufficient_quota",
        "insufficient balance",
        "quota exceeded",
        "余额不足",
        "额度不足",
    ]
    .iter()
    .any(|s| lower.contains(s))
    {
        return ("当前分组可用额度不足", "请检查该分组的余额和额度。");
    }
    if lower.contains("context_length_exceeded") || lower.contains("maximum context length") {
        return (
            "请求超出模型的上下文窗口",
            "请压缩对话或选择上下文窗口更大的模型。",
        );
    }
    match status {
        Some(401 | 403) => (
            "上游鉴权失败或无权使用该模型",
            "请检查分组密钥和模型访问权限。",
        ),
        Some(402) => ("上游账户可用额度不足", "请检查该分组的余额和额度。"),
        Some(404) => ("未找到模型或接口", "请检查模型名称、分组和接口地址。"),
        Some(408 | 504) => (
            "等待上游响应超时",
            "请检查线路，确认上一轮执行状态后再重发。",
        ),
        Some(413) => ("请求内容过大", "请压缩对话或减小附件。"),
        Some(429) => ("上游请求受到限流", "请稍后重试，或检查分组限额。"),
        Some(400..=499) => ("模型请求被拒绝", "请检查模型、协议及请求参数。"),
        Some(500..=599) => ("上游服务暂时不可用", "请稍后重试或检查该线路。"),
        _ => ("上游响应中断", "请确认上一轮执行状态后再重发。"),
    }
}

impl Context {
    pub(crate) fn new(provider: &str, model: &str, secret: &str) -> Self {
        let label = |s: &str| {
            let text = sanitize(s, secret, 120);
            if text.is_empty() {
                "未知".to_string()
            } else {
                text
            }
        };
        Self {
            provider: label(provider),
            model: label(model),
            secret: secret.into(),
            request_id: format!(
                "aggregate-local-{}",
                REQUEST_SEQUENCE.fetch_add(1, Ordering::Relaxed)
            ),
        }
    }

    pub(crate) fn message(
        &self,
        status: Option<u16>,
        detail: &str,
        retry_after: Option<&str>,
    ) -> String {
        let safe = sanitize(detail, &self.secret, 480);
        let (fallback, hint) = advice(status, &safe);
        let reason = if safe.is_empty() { fallback } else { &safe };
        let code = status
            .map(|s| format!("HTTP {s}"))
            .unwrap_or_else(|| "流式响应失败".into());
        let suggestion = match retry_after.and_then(normalized_retry_after) {
            Some(s) if s.bytes().all(|b| b.is_ascii_digit()) => format!("请在 {s} 秒后重试。"),
            Some(s) => format!("请在 {s} 后重试。"),
            None => hint.into(),
        };
        log::warn!(
            "Aggregate request failed: request_id={} status={:?}",
            self.request_id,
            status
        );
        format!("模型请求失败\n供应商：{}\n模型：{}\n错误代码：{code}\n具体原因：{reason}\n建议：{suggestion}\n本地请求号：{}",
            self.provider, self.model, self.request_id)
    }

    pub(super) fn http_error(
        &self,
        status: u16,
        headers: &HeaderMap,
        body: &[u8],
    ) -> (HeaderMap, Value) {
        let mut safe = HeaderMap::new();
        safe.insert(
            CONTENT_TYPE,
            HeaderValue::from_static("application/json; charset=utf-8"),
        );
        let text = std::str::from_utf8(body).unwrap_or_default().trim();
        let parsed = serde_json::from_str::<Value>(text).ok().or_else(|| {
            text.lines()
                .filter_map(|s| s.strip_prefix("data:"))
                .filter_map(|s| serde_json::from_str(s).ok())
                .find(|v| detail(v).is_some())
        });
        let retry = headers
            .get(RETRY_AFTER)
            .and_then(|v| v.to_str().ok())
            .and_then(normalized_retry_after)
            .or_else(|| parsed.as_ref().and_then(retry_after));
        if let Some(v) = retry.as_ref().and_then(|s| HeaderValue::from_str(s).ok()) {
            safe.insert(RETRY_AFTER, v);
        }
        let reason = match &parsed {
            Some(v) => detail(v).or_else(|| v.as_str()).unwrap_or_default(),
            None if !text.contains('\n') && !text.starts_with("data:") => text,
            None => "",
        };
        let fallback = if self.request_id.starts_with("gemini-local-") {
            "gemini_upstream_http_error"
        } else {
            "upstream_http_error"
        };
        // Preserve known machine-readable codes, never unrelated provider fields.
        let code = parsed
            .as_ref()
            .and_then(|v| v.pointer("/error/code")?.as_str())
            .filter(|s| {
                matches!(
                    *s,
                    "context_length_exceeded"
                        | "insufficient_quota"
                        | "rate_limit_exceeded"
                        | "invalid_api_key"
                        | "model_not_found"
                        | "invalid_request_error"
                        | "server_error"
                        | "content_filter"
                )
            })
            .unwrap_or(fallback);
        let mut error = json!({
            "type":"upstream_error","status":status, "code":code, "requestId":self.request_id,
            "retryable":matches!(status, 408 | 429 | 500..=599),
            "message":self.message(Some(status), reason, retry.as_deref()),
        });
        if let Some(value) = retry {
            error["retryAfter"] = json!(value);
        }
        (safe, json!({"error":error}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn diagnostics_do_not_echo_keys_html_urls_or_sensitive_headers() {
        let ctx = Context::new("OpenAI", "gpt-5.5", "fixture-private-value");
        for detail in [
            "busy fixture-private-value",
            "http://127.0.0.1:1234/path?key=private",
            "Bearer secret",
            "<html>proxy diagnostic</html>",
            "Authorization: abc",
            "key sk-this-is-secret",
            "provider\ncookie: secret",
            "unexpected token = secret",
            "authorization: Bearer secret",
            "hello C:\\Users\\someone",
        ] {
            let text = ctx.message(Some(502), detail, None);
            for term in [
                "private",
                "127.0.0.1",
                "secret",
                "proxy diagnostic",
                "abc",
                "someone",
            ] {
                assert!(!text.contains(term), "{term}");
            }
        }
        assert!(ctx
            .message(Some(429), "请求过多", None)
            .contains("请求过多"));
        assert!(!ctx.message(Some(429), "", None).contains("秒后"));
    }
}
