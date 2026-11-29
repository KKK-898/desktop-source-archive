use super::{
    claude_desktop_paths, claude_settings_path, is_gaoge_managed_claude_api_key,
    is_gaoge_managed_claude_auth_token, normalize_base_url, ClaudeDesktopPaths,
    CLAUDE_DESKTOP_PROFILE_ID,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{collections::HashMap, fs, path::Path};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Request {
    base_url: String,
    #[serde(default)]
    known_base_urls: Vec<String>,
    #[serde(default)]
    key_groups: HashMap<String, i64>,
}

impl Request {
    fn recognizes_base(&self, url: &str) -> bool {
        let Ok(target) = normalize_base_url(Some(url), "") else {
            return false;
        };
        std::iter::once(&self.base_url)
            .chain(&self.known_base_urls)
            .any(|candidate| normalize_base_url(Some(candidate), "").as_ref() == Ok(&target))
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Status {
    code: Endpoint,
    desktop: Endpoint,
    same_credential: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Endpoint {
    route: &'static str,
    managed: bool,
    group_id: Option<i64>,
    #[serde(skip)]
    credential: String,
}

impl Endpoint {
    fn state(route: &'static str, managed: bool) -> Self {
        Self {
            route,
            managed,
            group_id: None,
            credential: String::new(),
        }
    }

    fn gateway(request: &Request, url: &str, key: &str, managed: bool) -> Self {
        let Ok(base) = normalize_base_url(Some(url), "") else {
            return Self::state("incomplete", managed);
        };
        if key.is_empty() {
            return Self::state("incomplete", managed);
        }
        let current = normalize_base_url(Some(&request.base_url), "").as_ref() == Ok(&base);
        let group_id = if current {
            request
                .key_groups
                .get(&format!("{:x}", Sha256::digest(key.as_bytes())))
                .copied()
        } else {
            None
        };
        Self {
            route: if current { "current" } else { "other" },
            managed,
            group_id,
            credential: key.into(),
        }
    }
}

// Missing files mean unconfigured. Unreadable or malformed files must never be
// mistaken for a clean installation. No path, JSON text or credential is returned.
fn read_settings(path: &Path) -> Result<Value, ()> {
    match fs::read_to_string(path) {
        Ok(text) => serde_json::from_str::<Value>(text.trim_start_matches('\u{feff}'))
            .ok()
            .filter(Value::is_object)
            .ok_or(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Value::Null),
        Err(_) => Err(()),
    }
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap_or("").trim()
}

fn code_endpoint(path: &Path, request: &Request) -> Result<Endpoint, ()> {
    let config = read_settings(path)?;
    let env = &config["env"];
    if !env.is_null() && !env.is_object() {
        return Err(());
    }
    let url = text(env, "ANTHROPIC_BASE_URL");
    let marked = env.as_object().is_some_and(|map| {
        is_gaoge_managed_claude_api_key(map) || is_gaoge_managed_claude_auth_token(map)
    });
    if url.is_empty() {
        return Ok(Endpoint::state(
            if marked { "incomplete" } else { "none" },
            false,
        ));
    }
    let managed = marked && request.recognizes_base(url);
    if !managed
        && url::Url::parse(url).ok().is_some_and(|u| {
            u.scheme() == "https" && u.host_str() == Some("api.anthropic.com") && u.port().is_none()
        })
    {
        return Ok(Endpoint::state("none", false));
    }
    let token = text(env, "ANTHROPIC_AUTH_TOKEN");
    let key = text(env, "ANTHROPIC_API_KEY");
    if !token.is_empty() && !key.is_empty() && token != key {
        // A user API key can coexist with the managed relay bearer. If the
        // app marked both keys as its own but their values diverged, ownership
        // changed after configuration and neither credential is safe to clear.
        let both_managed = env.as_object().is_some_and(|map| {
            is_gaoge_managed_claude_api_key(map) && is_gaoge_managed_claude_auth_token(map)
        });
        return Ok(Endpoint::state("incomplete", managed && !both_managed));
    }
    Ok(Endpoint::gateway(
        request,
        url,
        if token.is_empty() { key } else { token },
        managed,
    ))
}

fn desktop_endpoint(paths: &ClaudeDesktopPaths, request: &Request) -> Result<Endpoint, ()> {
    let normal = read_settings(&paths.normal_config_path)?;
    if text(&normal, "deploymentMode") != "3p" {
        return Ok(Endpoint::state("none", false));
    }
    let threep = read_settings(&paths.threep_config_path)?;
    let meta = read_settings(&paths.meta_path)?;
    let id = text(&meta, "appliedId");
    if text(&threep, "deploymentMode") != "3p" || id.is_empty() {
        return Ok(Endpoint::state("incomplete", false));
    }
    // The active profile can belong to another provider. Never let metadata
    // select a path outside the Claude configuration library.
    if !id
        .bytes()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
    {
        return Err(());
    }
    let profile = read_settings(&paths.config_library_path.join(format!("{id}.json")))?;
    if profile.is_null() {
        return Ok(Endpoint::state("incomplete", false));
    }
    if text(&profile, "inferenceProvider") != "gateway" {
        return Ok(Endpoint::state("other", false));
    }
    let url = text(&profile, "inferenceGatewayBaseUrl");
    Ok(Endpoint::gateway(
        request,
        url,
        text(&profile, "inferenceGatewayApiKey"),
        id == CLAUDE_DESKTOP_PROFILE_ID && request.recognizes_base(url),
    ))
}

#[derive(Debug, PartialEq)]
pub(super) struct DisableTargets {
    pub code: bool,
    pub desktop: bool,
}

pub(super) fn disable_targets(
    code_path: &Path,
    paths: Option<&ClaudeDesktopPaths>,
    request: &Request,
) -> Result<DisableTargets, String> {
    let status = inspect(code_path, paths, request);
    if status.code.route == "unknown" || status.desktop.route == "unknown" {
        return Err("无法读取最新的 Claude 配置，请刷新后重试。".into());
    }
    if !status.code.managed && !status.desktop.managed {
        return Err("没有检测到可退出的高格中转配置，请刷新状态。".into());
    }
    Ok(DisableTargets {
        code: status.code.managed,
        desktop: status.desktop.managed,
    })
}

fn inspect(code_path: &Path, paths: Option<&ClaudeDesktopPaths>, request: &Request) -> Status {
    let code =
        code_endpoint(code_path, request).unwrap_or_else(|_| Endpoint::state("unknown", false));
    let desktop = match paths {
        Some(paths) => {
            desktop_endpoint(paths, request).unwrap_or_else(|_| Endpoint::state("unknown", false))
        }
        None => Endpoint::state("unsupported", false),
    };
    let same_credential = !code.credential.is_empty() && code.credential == desktop.credential;
    Status {
        code,
        desktop,
        same_credential,
    }
}

#[tauri::command]
pub(crate) async fn gaoge_get_claude_relay_status(request: Request) -> Result<Status, String> {
    super::run_blocking_task(move || {
        Ok(inspect(
            &claude_settings_path(),
            claude_desktop_paths().as_ref(),
            &request,
        ))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn write(path: &Path, value: Value) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, serde_json::to_vec(&value).unwrap()).unwrap();
    }

    #[test]
    fn reads_only_active_routes_and_matches_groups_without_exporting_credentials() {
        let tmp = tempfile::tempdir().unwrap();
        let cli = tmp.path().join("settings.json");
        let paths =
            crate::claude_desktop_paths_from_dirs(tmp.path().join("normal"), tmp.path().join("3p"));
        let key = "fixture-do-not-return";
        let request = Request {
            base_url: "https://relay.example/anthropic/".into(),
            known_base_urls: vec![],
            key_groups: HashMap::from([(format!("{:x}", Sha256::digest(key.as_bytes())), 7)]),
        };
        let read = || inspect(&cli, Some(&paths), &request);
        assert_eq!((read().code.route, read().desktop.route), ("none", "none"));
        assert_eq!(inspect(&cli, None, &request).desktop.route, "unsupported");
        write(
            &cli,
            json!({"env":{"ANTHROPIC_BASE_URL":"https://api.anthropic.com","ANTHROPIC_API_KEY":key}}),
        );
        assert_eq!(read().code.route, "none");
        write(
            &cli,
            json!({"env":{"ANTHROPIC_BASE_URL": "https://relay.example/anthropic", "ANTHROPIC_AUTH_TOKEN": key}}),
        );
        assert_eq!(read().code.group_id, Some(7));
        let profile = json!({"inferenceProvider":"gateway","inferenceGatewayBaseUrl":"https://relay.example/anthropic","inferenceGatewayApiKey":key});
        write(&paths.profile_path, profile.clone());
        write(
            &paths.meta_path,
            json!({"appliedId":CLAUDE_DESKTOP_PROFILE_ID}),
        );
        write(&paths.threep_config_path, json!({"deploymentMode":"3p"}));
        write(&paths.normal_config_path, json!({"deploymentMode":"1p"}));
        assert_eq!(read().desktop.route, "none");
        write(&paths.normal_config_path, json!({"deploymentMode":"3p"}));
        let status = read();
        assert!(status.same_credential && status.desktop.managed);
        assert_eq!(status.desktop.group_id, Some(7));
        assert!(!serde_json::to_string(&status).unwrap().contains(key));
        let mut other = profile.clone();
        other["inferenceGatewayApiKey"] = json!("fixture-different");
        write(&paths.profile_path, other.clone());
        assert!(!read().same_credential);
        assert_eq!(read().desktop.group_id, None);
        other["inferenceGatewayBaseUrl"] = json!("https://relay.example/alt-path");
        write(&paths.config_library_path.join("other.json"), other);
        write(&paths.meta_path, json!({"appliedId":"other"}));
        assert_eq!(read().desktop.route, "other");
        assert!(!read().desktop.managed);
        fs::write(&cli, "{").unwrap();
        assert_eq!(read().code.route, "unknown");
        write(&paths.meta_path, json!({"appliedId":"../external"}));
        assert_eq!(read().desktop.route, "unknown");
        write(&paths.meta_path, json!({"appliedId":"missing"}));
        assert_eq!(read().desktop.route, "incomplete");
    }

    #[test]
    fn disable_preserves_foreign_routes_and_skips_stopping_when_unowned_or_unreadable() {
        crate::tests::with_temp_user_home("claude-selective-exit", |_| {
            let cli = crate::claude_settings_path();
            let paths = crate::claude_desktop_paths();
            let request = Request {
                base_url: "https://current.example".into(),
                known_base_urls: vec!["https://old.example".into()],
                key_groups: HashMap::new(),
            };
            let old = json!({"env": {"ANTHROPIC_BASE_URL": "https://old.example/",
                "ANTHROPIC_AUTH_TOKEN":"fixture-token","GAOGE_CLAUDE_AUTH_TOKEN_MANAGED":"1"}});
            let foreign = json!({"env": {"ANTHROPIC_BASE_URL":"https://custom.example",
                "ANTHROPIC_AUTH_TOKEN":"external","GAOGE_CLAUDE_AUTH_TOKEN_MANAGED":"1",
                "ANTHROPIC_MODEL":"user-model"}});
            let run = || {
                crate::gaoge_disable_claude_relay_inner(&request, || {
                    panic!("must preserve unrelated client")
                })
            };
            write(&cli, foreign.clone());
            assert!(run().is_err());
            assert_eq!(read_settings(&cli).unwrap(), foreign);
            let Some(paths) = paths else { return };
            write(&paths.normal_config_path, json!({"deploymentMode":"3p"}));
            write(&paths.threep_config_path, json!({"deploymentMode":"3p"}));
            write(
                &paths.meta_path,
                json!({"appliedId":CLAUDE_DESKTOP_PROFILE_ID}),
            );
            let gateway = |base: &str| {
                json!({"inferenceProvider":"gateway",
                "inferenceGatewayBaseUrl":base,"inferenceGatewayApiKey":"fixture"})
            };
            write(&paths.profile_path, gateway("https://custom.example"));
            assert!(run().is_err());
            assert_eq!(
                read_settings(&paths.profile_path).unwrap(),
                gateway("https://custom.example")
            );
            write(&paths.profile_path, gateway("https://current.example"));
            fs::write(&cli, "{").unwrap();
            assert!(run().is_err());
            assert!(paths.profile_path.exists());
            write(&cli, foreign.clone());
            let result = run().unwrap();
            assert_eq!(result["codeDisabled"], false);
            assert_eq!(result["desktopDisabled"], true);
            assert_eq!(read_settings(&cli).unwrap(), foreign);
            assert!(!paths.profile_path.exists());
            assert!(run().is_err());

            // Select another provider while an unused Gaoge profile remains on disk.
            write(&cli, old);
            write(&paths.normal_config_path, json!({"deploymentMode":"3p"}));
            write(&paths.threep_config_path, json!({"deploymentMode":"3p"}));
            write(&paths.meta_path, json!({"appliedId":"other"}));
            write(&paths.profile_path, gateway("https://old.example"));
            write(
                &paths.config_library_path.join("other.json"),
                gateway("https://custom.example"),
            );
            let result = run().unwrap();
            assert_eq!(result["codeDisabled"], true);
            assert_eq!(result["desktopDisabled"], false);
            assert!(read_settings(&cli).unwrap()["env"]["ANTHROPIC_BASE_URL"].is_null());
            assert_eq!(
                read_settings(&paths.normal_config_path).unwrap()["deploymentMode"],
                "3p"
            );
            assert_eq!(
                read_settings(&paths.meta_path).unwrap()["appliedId"],
                "other"
            );
            assert_eq!(
                read_settings(&paths.profile_path).unwrap(),
                gateway("https://old.example")
            );
            assert!(run().is_err());
        });
    }
}
