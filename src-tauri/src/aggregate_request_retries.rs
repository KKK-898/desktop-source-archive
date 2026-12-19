//! Never silently replay an accepted aggregate turn. Preserve explicit overrides.
use super::*;

const REQUEST_RETRIES: &str = "request_max_retries";
const STREAM_RETRIES: &str = "stream_max_retries";

pub(super) fn merge_config(existing: &str, managed: &str) -> Result<String, String> {
    let mut generated = managed
        .parse::<toml_edit::Document>()
        .map_err(|_| "生成的聚合供应商配置不是有效 TOML。".to_string())?;
    let previous = repair_known_codex_config_corruption(existing)
        .parse::<toml_edit::Document>()
        .map_err(|_| "Codex 配置不是有效 TOML，已取消写入以保护原配置。".to_string())?;
    let provider = &mut generated["model_providers"][CODEX_DIRECT_PROVIDER_ID];
    // Codex has two independent retry loops. The stream loop also retries
    // provider failures after an accepted turn, potentially duplicating work.
    provider[REQUEST_RETRIES] = toml_edit::value(0);
    provider[STREAM_RETRIES] = toml_edit::value(0);
    if let Some(prior) = previous
        .get("model_providers")
        .and_then(|p| p.get(CODEX_DIRECT_PROVIDER_ID))
    {
        for key in [REQUEST_RETRIES, STREAM_RETRIES] {
            if let Some(explicit) = prior.get(key) {
                provider[key] = explicit.clone();
            }
        }
    }
    Ok(merge_codex_config(existing, &generated.to_string()))
}

fn restore_target(path: &Path, endpoint: &str, token: &str) -> Result<(), String> {
    let mut remaining_retries = 2;
    loop {
        let existing = read_text_if_exists(path)?;
        let owns_section = split_codex_config(&existing)
            .sections
            .iter()
            .any(|section| {
                model_provider_section_matches(&section.header, CODEX_DIRECT_PROVIDER_ID)
                    && section
                        .lines
                        .iter()
                        .any(|line| line.trim() == CODEX_MANAGED_PROVIDER_MARKER)
            });
        if !owns_section
            || configured_provider(&existing) != CODEX_DIRECT_PROVIDER_ID
            || configured_root_value(&existing, "profile").is_some()
        {
            return Ok(());
        }
        let mut document = existing
            .parse::<toml_edit::Document>()
            .map_err(|_| "Codex 聚合配置不是有效 TOML。".to_string())?;
        let provider = &mut document["model_providers"][CODEX_DIRECT_PROVIDER_ID];
        if (provider.get(REQUEST_RETRIES).is_some() && provider.get(STREAM_RETRIES).is_some())
            || provider
                .get("base_url")
                .and_then(toml_edit::Item::as_str)
                .map(|url| url.trim_end_matches('/'))
                != Some(endpoint)
            || provider
                .get("experimental_bearer_token")
                .and_then(toml_edit::Item::as_str)
                != Some(token)
        {
            return Ok(());
        }
        for key in [REQUEST_RETRIES, STREAM_RETRIES] {
            if provider.get(key).is_none() {
                provider[key] = toml_edit::value(0);
            }
        }
        match write_codex_config_atomic(path, Some(&existing), &document.to_string()) {
            Err(error) if remaining_retries > 0 && is_codex_config_write_conflict(&error) => {
                remaining_retries -= 1;
            }
            result => return result,
        }
    }
}

pub(super) fn restore(state: &AggregateLoginState, targets: &[CodexDirTarget]) {
    let endpoint = format!("http://127.0.0.1:{}/v1", state.router_port);
    for target in targets {
        if let Err(error) = restore_target(
            &target.dir.join("config.toml"),
            &endpoint,
            &state.router_token,
        ) {
            log::warn!("Aggregate provider retry configuration could not be restored: {error}");
        }
    }
}
