//! One exchange per incoming request. The router owns no session, retry queue
//! or shared selection. Dropping a response cancels its pending reads.
use super::{
    aggregate_errors::{self, Context},
    aggregate_gemini_diagnostics::RequestDiagnostics,
    aggregate_protocol::{self, Protocol, StreamAdapter},
    aggregate_sse::Forwarder,
    aggregate_upstream_url, codex_response_compat,
    codex_response_stream::{self, PrefixProbe, Rejection, Verdict},
    is_aggregate_anthropic_route, write_aggregate_response_head, AggregateProviderRoute,
    GAOGE_USER_AGENT,
};
use reqwest::{
    header::{HeaderMap, HeaderValue, CONTENT_TYPE},
    RequestBuilder, Response, StatusCode,
};
use serde_json::{json, Value};
use std::{collections::HashMap, io::Write, time::Duration};
use tokio::time::{timeout, timeout_at, Instant};

const CONNECT: Duration = Duration::from_secs(10);
const RESPONSE_HEAD: Duration = Duration::from_secs(90);
const STREAM_IDLE: Duration = Duration::from_secs(180);
const ERROR_BODY: Duration = Duration::from_secs(2);
const MAX_JSON: usize = 32 * 1024 * 1024;

pub(super) struct Failure {
    status: u16,
    detail: String,
}

impl Failure {
    pub(super) fn invalid(detail: impl Into<String>) -> Self {
        Self {
            status: 400,
            detail: detail.into(),
        }
    }

    fn timeout(reason: &str) -> Self {
        Self {
            status: 504,
            detail: reason.into(),
        }
    }

    fn network(error: reqwest::Error) -> Self {
        use std::error::Error;
        if error.is_timeout() {
            return Self::timeout(if error.is_connect() {
                "连接上游超时（10 秒）"
            } else {
                "上游长时间未返回数据"
            });
        }
        // Classify the underlying cause without displaying the URL, proxy,
        // credentials, certificate, or a provider-controlled error chain.
        let mut cause = error.source();
        let mut reason = if error.is_connect() {
            "无法连接到供应商，请检查线路和代理设置"
        } else if error.is_builder() {
            "供应商请求参数或认证头无效"
        } else {
            "上游连接中断，未收到完整响应"
        };
        while let Some(e) = cause {
            let message = e.to_string().to_ascii_lowercase();
            if let Some(io) = e.downcast_ref::<std::io::Error>() {
                use std::io::ErrorKind;
                match io.kind() {
                    ErrorKind::ConnectionRefused => reason = "供应商或代理拒绝了连接",
                    ErrorKind::ConnectionReset => reason = "上游连接被重置",
                    ErrorKind::TimedOut => return Self::timeout("连接上游超时"),
                    _ => {}
                }
            }
            if message.contains("dns") || message.contains("lookup address") {
                reason = "无法解析供应商或代理的域名";
            } else if message.contains("certificate") || message.contains("tls") {
                reason = "上游 TLS 握手或证书验证失败";
            }
            cause = e.source();
        }
        reason.to_string().into()
    }

    pub(super) fn respond(self, out: &mut impl Write, ctx: &Context, codex: bool) -> String {
        let message = ctx.message(Some(self.status), &self.detail, None);
        let kind = if self.status == 400 {
            "invalid_request_error"
        } else {
            "upstream_error"
        };
        let body = json!({"error":{"type":kind,"message":message,"status":self.status,"requestId":ctx.request_id}});
        let _ = write_error(out, self.status, HeaderMap::new(), &body, codex);
        message
    }
}

impl From<String> for Failure {
    fn from(detail: String) -> Self {
        Self {
            status: 502,
            detail,
        }
    }
}

// The desktop app-server identifies itself using its initialize client name.
// Other HTTP consumers retain the upstream status and structured JSON.
pub(super) fn is_codex(headers: &HashMap<String, String>) -> bool {
    let ua = headers
        .get("user-agent")
        .map(String::as_str)
        .unwrap_or_default();
    headers
        .get("originator")
        .is_some_and(|name| !name.is_empty() && ua.starts_with(&format!("{name}/")))
        || ua.to_ascii_lowercase().starts_with("codex")
        || ua.to_ascii_lowercase().starts_with("chatgpt")
}

fn write_error(
    out: &mut impl Write,
    status: u16,
    mut headers: HeaderMap,
    body: &Value,
    codex: bool,
) -> Result<usize, String> {
    // On Codex 0.178 the client discards 429 bodies, retries many ordinary
    // errors up to five times and prints the loopback URL. A turn rejection
    // (400 text/plain) surfaces the actual error verbatim, without replay.
    // Preserve native context-limit errors for automatic compaction.
    let (wire_status, content_type, bytes) =
        if codex && body["error"]["code"] != "context_length_exceeded" {
            headers.insert("x-aggregate-error-status", HeaderValue::from(status));
            (
                400,
                "text/plain; charset=utf-8",
                body["error"]["message"]
                    .as_str()
                    .unwrap_or("模型请求失败")
                    .as_bytes()
                    .to_vec(),
            )
        } else {
            (
                status,
                "application/json; charset=utf-8",
                body.to_string().into_bytes(),
            )
        };
    headers.insert(CONTENT_TYPE, HeaderValue::from_static(content_type));
    write_aggregate_response_head(
        out,
        StatusCode::from_u16(wire_status).unwrap_or(StatusCode::BAD_GATEWAY),
        &headers,
    )?;
    out.write_all(&bytes)
        .and_then(|_| out.flush())
        .map_err(|e| e.to_string())?;
    Ok(bytes.len())
}

fn event_stream(response: &Response) -> bool {
    response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|h| h.to_str().ok())
        .is_some_and(|s| {
            s.split(';')
                .next()
                .unwrap_or_default()
                .trim()
                .eq_ignore_ascii_case("text/event-stream")
        })
}

fn request(
    client: &reqwest::Client,
    route: &AggregateProviderRoute,
    url: String,
    headers: &HashMap<String, String>,
    streaming: bool,
    anthropic_fast: bool,
) -> RequestBuilder {
    let native = route.protocol == Protocol::Responses;
    let accept = if native {
        headers
            .get("accept")
            .map(String::as_str)
            .unwrap_or("text/event-stream")
    } else if streaming {
        "text/event-stream"
    } else {
        "application/json"
    };
    let mut request = client
        .post(url)
        .header("content-type", "application/json")
        .header("accept", accept)
        .header("user-agent", GAOGE_USER_AGENT);
    request = match route.protocol {
        Protocol::GeminiGenerateContent => request.header("x-goog-api-key", &route.api_key),
        Protocol::AnthropicMessages => request
            .header("x-api-key", &route.api_key)
            .header("anthropic-version", "2023-06-01"),
        _ => request.bearer_auth(&route.api_key),
    };
    if native && is_aggregate_anthropic_route(&route.provider_id, &route.upstream_platform) {
        request = request.header("x-api-key", &route.api_key).header(
            "anthropic-version",
            headers
                .get("anthropic-version")
                .map(String::as_str)
                .unwrap_or("2023-06-01"),
        );
        let mut beta = headers.get("anthropic-beta").cloned().unwrap_or_default();
        if anthropic_fast
            && !beta
                .split(',')
                .any(|v| v.trim().eq_ignore_ascii_case("fast-mode-2026-02-01"))
        {
            if !beta.is_empty() {
                beta.push(',');
            }
            beta.push_str("fast-mode-2026-02-01");
        }
        if !beta.is_empty() {
            request = request.header("anthropic-beta", beta);
        }
    }
    for (name, value) in headers {
        if !native
            && !matches!(
                name.as_str(),
                "accept-language" | "x-request-id" | "idempotency-key"
            )
        {
            continue;
        }
        if matches!(
            name.as_str(),
            "host"
                | "authorization"
                | "x-api-key"
                | "x-goog-api-key"
                | "cookie"
                | "proxy-authorization"
                | "chatgpt-account-id"
                | "content-length"
                | "content-type"
                | "accept"
                | "connection"
                | "transfer-encoding"
                | "accept-encoding"
                | "expect"
                | "user-agent"
                | "anthropic-beta"
                | "anthropic-version"
        ) {
            continue;
        }
        if let (Ok(name), Ok(value)) = (
            reqwest::header::HeaderName::from_bytes(name.as_bytes()),
            HeaderValue::from_str(value),
        ) {
            request = request.header(name, value);
        }
    }
    request
}

// Collect only bounded diagnostic data. Never authorize recovery from
// incomplete or truncated error bodies, even if a prefix looks like JSON.
async fn read_error(response: &mut Response) -> (Vec<u8>, bool) {
    let mut bytes = Vec::new();
    let deadline = Instant::now() + ERROR_BODY;
    loop {
        match timeout_at(deadline, response.chunk()).await {
            Ok(Ok(None)) => return (bytes, true),
            Ok(Ok(Some(chunk)))
                if bytes.len() + chunk.len() <= codex_response_stream::PREFIX_LIMIT =>
            {
                bytes.extend_from_slice(&chunk);
            }
            _ => return (Vec::new(), false),
        }
    }
}

async fn next(response: &mut Response) -> Result<Option<impl AsRef<[u8]>>, Failure> {
    timeout(STREAM_IDLE, response.chunk())
        .await
        .map_err(|_| Failure::timeout("上游连续 180 秒未返回数据"))?
        .map_err(Failure::network)
}

fn repair(kind: Rejection, payload: &mut Value) -> bool {
    match kind {
        Rejection::ToolPair => codex_response_compat::recover_tool_context(payload) > 0,
        Rejection::SearchType => codex_response_compat::normalize_search_history(payload) > 0,
    }
}

// Until the first accepted event, inspect only the bounded prefix. If the
// probe expires, resume the very same body. No second reader or background
// network task survives a completed or cancelled exchange.
async fn probe(response: &mut Response) -> (Vec<u8>, Option<Rejection>, Option<String>) {
    let mut bytes = Vec::new();
    let mut probe = PrefixProbe::new();
    let deadline = Instant::now() + codex_response_stream::PROBE_TIMEOUT;
    loop {
        match timeout_at(deadline, response.chunk()).await {
            Ok(Ok(Some(chunk))) => {
                bytes.extend_from_slice(&chunk);
                match probe.feed(&chunk) {
                    Verdict::Pending => (),
                    Verdict::Forward => return (bytes, None, None),
                    Verdict::Rejected(kind) => return (bytes, Some(kind), None),
                }
            }
            Err(_) => return (bytes, None, None),
            Ok(Ok(None)) => return (bytes, None, Some("上游提前结束，未收到完整回复".into())),
            Ok(Err(e)) => return (bytes, None, Some(Failure::network(e).detail)),
        }
    }
}

async fn forward_native_stream(
    out: &mut impl Write,
    ctx: &Context,
    mut response: Response,
    prefix: Vec<u8>,
    mut interrupted: Option<String>,
) -> Result<(), Failure> {
    let mut forwarder = Forwarder::new(ctx);
    write_aggregate_response_head(out, response.status(), response.headers())?;
    let mut ended = forwarder.push(&prefix, out)?;
    out.flush().map_err(|e| e.to_string())?;
    while !ended && interrupted.is_none() {
        match next(&mut response).await {
            Ok(Some(chunk)) => {
                ended = forwarder.push(chunk.as_ref(), out)?;
                out.flush().map_err(|e| e.to_string())?;
            }
            Ok(None) => interrupted = Some("上游提前结束，未收到完整回复".into()),
            Err(e) => interrupted = Some(e.detail),
        }
    }
    if let Some(reason) = interrupted {
        forwarder.finish(&reason, out)?;
        out.flush().map_err(|e| e.to_string())?;
    }
    Ok(())
}

async fn forward_converted_stream(
    out: &mut impl Write,
    ctx: &Context,
    mut response: Response,
    protocol: Protocol,
    payload: &Value,
    diagnostics: &mut Option<RequestDiagnostics>,
) -> Result<(), Failure> {
    let status = response.status();
    let mut adapter = StreamAdapter::new(protocol, payload)?.with_error_context(ctx.clone());
    write_aggregate_response_head(out, status, response.headers())?;
    let mut count = 0usize;
    loop {
        let converted = match next(&mut response).await {
            Ok(Some(chunk)) => adapter.push(chunk.as_ref()),
            Ok(None) => adapter.finish(),
            Err(e) => Err(e.detail),
        };
        let output = converted.unwrap_or_else(|error| adapter.abort(&error));
        out.write_all(&output)
            .and_then(|_| out.flush())
            .map_err(|e| e.to_string())?;
        count = count.saturating_add(output.len());
        if let Some(outcome) = adapter.terminal_status() {
            if let Some(d) = diagnostics {
                d.finish(outcome, Some(status), count);
            }
            return Ok(());
        }
    }
}

pub(super) async fn client_disconnected(peer: Option<std::net::TcpStream>) {
    use std::io::ErrorKind;
    let Some(peer) = peer else {
        return std::future::pending().await;
    };
    // Request parsing has finished. A short bounded peek on this request's
    // own thread leaves the blocking write side and its timeout unchanged.
    if peer
        .set_read_timeout(Some(Duration::from_millis(1)))
        .is_err()
    {
        return std::future::pending().await;
    }
    loop {
        tokio::time::sleep(Duration::from_millis(750)).await;
        match peer.peek(&mut [0_u8]) {
            Ok(0) => return,
            Err(e)
                if matches!(
                    e.kind(),
                    ErrorKind::ConnectionAborted
                        | ErrorKind::ConnectionReset
                        | ErrorKind::NotConnected
                ) =>
            {
                return
            }
            _ => (),
        }
    }
}

pub(super) async fn forward(
    out: &mut impl Write,
    path: &str,
    headers: &HashMap<String, String>,
    mut payload: Value,
    route: &AggregateProviderRoute,
    anthropic_fast: bool,
    ctx: &mut Context,
) -> Result<(), Failure> {
    let streaming = payload["stream"].as_bool().unwrap_or(false);
    let native = route.protocol == Protocol::Responses;
    let model = payload["model"].as_str().unwrap_or(&route.upstream_model);
    let endpoint = if native {
        aggregate_upstream_url(&route.base_url, path)
    } else {
        aggregate_protocol::endpoint(route.protocol, &route.base_url, path, model, streaming)
    }
    .map_err(Failure::invalid)?;
    let adapted = if native {
        None
    } else {
        Some(
            aggregate_protocol::prepare_request(route.protocol, &payload)
                .map_err(Failure::invalid)?,
        )
    };
    let mut diagnostics = route
        .protocol
        .is_gemini()
        .then(|| RequestDiagnostics::start(&payload, model));
    if let Some(d) = &diagnostics {
        ctx.request_id = d.request_id().to_owned();
    }
    let client = reqwest::Client::builder()
        .connect_timeout(CONNECT)
        .retry(reqwest::retry::never())
        .gzip(true)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(Failure::network)?;
    let codex = is_codex(headers);
    let mut may_repair = native && codex_response_stream::recoverable_input(&payload);
    loop {
        let post = request(
            &client,
            route,
            endpoint.clone(),
            headers,
            streaming,
            anthropic_fast,
        )
        .json(adapted.as_ref().unwrap_or(&payload));
        let mut response = timeout(RESPONSE_HEAD, post.send())
            .await
            .map_err(|_| Failure::timeout("等待上游响应头超时（90 秒）"))?
            .map_err(Failure::network)?;
        let status = response.status();
        if let Some(d) = &mut diagnostics {
            d.observe_status(status);
        }
        let sse = event_stream(&response);
        let mut prefix = Vec::new();
        let mut interrupted = None;
        if may_repair && sse && matches!(status.as_u16(), 200 | 400 | 422) {
            let (bytes, rejected, reason) = probe(&mut response).await;
            if rejected.is_some_and(|kind| repair(kind, &mut payload)) {
                may_repair = false;
                continue;
            }
            prefix = bytes;
            interrupted = reason;
        }
        if !status.is_success() {
            let (bytes, complete) = if !prefix.is_empty() || interrupted.is_some() {
                (prefix, false)
            } else {
                read_error(&mut response).await
            };
            if may_repair && complete && !sse && matches!(status.as_u16(), 400 | 422) {
                let rejected = if codex_response_compat::is_search_type_rejection(&bytes) {
                    Some(Rejection::SearchType)
                } else if codex_response_compat::is_tool_pair_rejection(&bytes) {
                    Some(Rejection::ToolPair)
                } else {
                    None
                };
                if rejected.is_some_and(|kind| repair(kind, &mut payload)) {
                    may_repair = false;
                    continue;
                }
            }
            let (safe, body) = ctx.http_error(status.as_u16(), response.headers(), &bytes);
            let count = write_error(out, status.as_u16(), safe, &body, codex)?;
            if let Some(d) = &mut diagnostics {
                d.finish("upstream_http_error", Some(status), count);
            }
            return Ok(());
        }
        if sse {
            if native {
                return forward_native_stream(out, ctx, response, prefix, interrupted).await;
            }
            if !streaming {
                return Err("上游返回流式响应，但请求未启用流式输出。"
                    .to_string()
                    .into());
            }
            return forward_converted_stream(
                out,
                ctx,
                response,
                route.protocol,
                &payload,
                &mut diagnostics,
            )
            .await;
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = next(&mut response).await? {
            if bytes.len() + chunk.as_ref().len() > MAX_JSON {
                return Err("上游响应超过 32 MiB 限制。".to_string().into());
            }
            bytes.extend_from_slice(chunk.as_ref());
        }
        let value = serde_json::from_slice::<Value>(&bytes);
        if let Ok(value) = &value {
            if aggregate_protocol::is_provider_error(value) {
                let code = aggregate_errors::status(value).unwrap_or(502);
                let (safe, body) = ctx.http_error(code, response.headers(), &bytes);
                write_error(out, code, safe, &body, codex)?;
                return Ok(());
            }
        }
        let mut response_headers = response.headers().clone();
        let output = if native {
            if streaming
                && !path
                    .split('?')
                    .next()
                    .unwrap_or("")
                    .trim_end_matches('/')
                    .ends_with("/compact")
            {
                return Err(
                    "供应商未按请求返回 Responses 流式事件，请检查该模型的流式支持。"
                        .to_owned()
                        .into(),
                );
            }
            bytes
        } else {
            let value =
                value.map_err(|_| "上游没有返回有效 JSON，请检查模型接口及协议。".to_owned())?;
            if streaming {
                response_headers.insert(
                    CONTENT_TYPE,
                    HeaderValue::from_static("text/event-stream; charset=utf-8"),
                );
                aggregate_protocol::convert_response_sse(route.protocol, &value, &payload)?
            } else {
                response_headers.insert(
                    CONTENT_TYPE,
                    HeaderValue::from_static("application/json; charset=utf-8"),
                );
                serde_json::to_vec(&aggregate_protocol::convert_response(
                    route.protocol,
                    &value,
                    &payload,
                )?)
                .map_err(|e| e.to_string())?
            }
        };
        write_aggregate_response_head(out, status, &response_headers)?;
        out.write_all(&output)
            .and_then(|_| out.flush())
            .map_err(|e| e.to_string())?;
        if let Some(d) = &mut diagnostics {
            d.finish("success", Some(status), output.len());
        }
        return Ok(());
    }
}
