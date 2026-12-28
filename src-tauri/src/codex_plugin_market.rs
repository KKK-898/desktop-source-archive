//! Gaoge plugin marketplace integration, derived from CodexPlusPlus.
//! Upstream revision: ce1767a1a24ac9dc6b9c0f95bed1648d944c89e1.
//! AGPL-3.0 source and attribution: third_party/codex-plus-plus/{plugin_market.rs,LICENSE,NOTICE.md}.
//! Downloads only selected, validated Git trees; never invokes plugin code or service authorization.
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File, OpenOptions};
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use anyhow::{bail, Context};
use base64::Engine;
use fs2::FileExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use toml_edit::{Document as DocumentMut, Item, Table};

pub const MARKETPLACE_NAME: &str = "codex-plus-plugin-market";
const MAX_INDEX_BYTES: usize = 8 * 1024 * 1024;
const MAX_PACKAGE_BYTES: u64 = 512 * 1024 * 1024;
const MAX_PACKAGE_FILES: u64 = 100_000;
const INDEX_TIMEOUT: Duration = Duration::from_secs(35);
const GIT_TIMEOUT: Duration = Duration::from_secs(180);

#[derive(Debug, Clone, Copy)]
struct Source {
    id: &'static str,
    repository: &'static str,
    private: bool,
}

impl Source {
    fn parse(value: &str) -> anyhow::Result<Self> {
        match value {
            "public" => Ok(Self {
                id: "public",
                repository: "BigPizzaV3/CodexPlusPlusPluginCache",
                private: false,
            }),
            // 完整库已改为公开仓库（#2804）：和公开库一样匿名拉取，不需要 gh 登录。
            "full" => Ok(Self {
                id: "full",
                repository: "BigPizzaV3/CodexPlusPlusFullPluginCache",
                private: false,
            }),
            _ => bail!("未知插件市场来源，请选择 public 或 full"),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PluginIndex {
    schema_version: u32,
    repository: String,
    revision: String,
    #[serde(default)]
    updated_at: String,
    plugins: Vec<PluginEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PluginEntry {
    id: String,
    name: String,
    #[serde(default)]
    display_name: String,
    #[serde(default)]
    description: String,
    version: String,
    #[serde(default)]
    author: String,
    #[serde(default)]
    tags: Vec<String>,
    #[serde(default)]
    license: String,
    path: String,
    tree: String,
    bytes: u64,
    #[serde(default)]
    skills: u64,
    #[serde(default)]
    requires_auth: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InstalledPlugin {
    source: String,
    id: String,
    name: String,
    version: String,
    tree: String,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct InstalledState {
    #[serde(default)]
    plugins: BTreeMap<String, InstalledPlugin>,
}

fn market_root(home: &Path) -> PathBuf {
    home.join(".tmp").join(MARKETPLACE_NAME)
}

fn install_key(source: Source, id: &str) -> String {
    format!("{}:{id}", source.id)
}

fn plugin_market_name(source: Source, id: &str) -> String {
    let hash = format!("{:x}", Sha256::digest(install_key(source, id).as_bytes()));
    format!("{MARKETPLACE_NAME}-{}", &hash[..12])
}

fn plugin_market_root(home: &Path, source: Source, id: &str) -> PathBuf {
    market_root(home)
        .join("markets")
        .join(plugin_market_name(source, id))
}

fn package_root(home: &Path, source: Source, plugin: &PluginEntry) -> PathBuf {
    version_root(home, source, &plugin.id, &plugin.name, &plugin.version)
}

fn version_root(home: &Path, source: Source, id: &str, name: &str, version: &str) -> PathBuf {
    home.join("plugins")
        .join("cache")
        .join(plugin_market_name(source, id))
        .join(name)
        .join(version)
}

fn state_path(home: &Path) -> PathBuf {
    market_root(home).join("installed.json")
}

fn index_path(home: &Path, source: Source) -> PathBuf {
    market_root(home).join(format!("index-{}.json", source.id))
}

fn valid_component(value: &str, allow_plus: bool) -> bool {
    !value.is_empty()
        && value.len() <= 160
        && value != "."
        && value != ".."
        && value.as_bytes()[0].is_ascii_alphanumeric()
        && value.bytes().all(|byte| {
            byte.is_ascii_alphanumeric()
                || matches!(byte, b'-' | b'_' | b'.')
                || (allow_plus && byte == b'+')
        })
}

fn valid_hash(value: &str) -> bool {
    value.len() == 40 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

// 远端 ID 是不透明标识，真实目录含有 `plugins~Plugin_...`。
// ID 仅用于散列市场名，不作为磁盘路径段；名称、版本、包路径仍保持严格规则。
fn valid_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 160
        && value.as_bytes()[0].is_ascii_alphanumeric()
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~'))
}

fn validate_package_path(source: Source, value: &str) -> anyhow::Result<()> {
    let parts = value.split('/').collect::<Vec<_>>();
    if parts.iter().any(|part| !valid_component(part, false)) {
        bail!("插件路径含有不安全字符");
    }
    let valid = match source.id {
        "public" => parts.len() == 2 && parts[0] == "plugins",
        "full" => {
            parts.len() == 4
                && parts[0] == "markets"
                && parts[1].len() == 2
                && parts[1].bytes().all(|byte| byte.is_ascii_digit())
                && parts[2] == "plugins"
        }
        _ => false,
    };
    if !valid {
        bail!("插件路径不属于该市场的插件目录");
    }
    Ok(())
}

fn parse_index(bytes: &[u8], source: Source) -> anyhow::Result<PluginIndex> {
    if bytes.len() > MAX_INDEX_BYTES {
        bail!("插件索引超过 8 MiB 限制");
    }
    let index: PluginIndex = serde_json::from_slice(bytes).context("插件市场索引格式错误")?;
    if index.schema_version != 1 || index.repository != source.repository {
        bail!("插件索引版本或仓库来源不匹配");
    }
    if !valid_hash(&index.revision) || index.plugins.len() > 20_000 {
        bail!("插件索引 revision 或条目数量无效");
    }
    let mut ids = BTreeSet::new();
    for plugin in &index.plugins {
        if !valid_id(&plugin.id)
            || !valid_component(&plugin.name, false)
            || !valid_component(&plugin.version, true)
            || !valid_hash(&plugin.tree)
            || plugin.bytes > MAX_PACKAGE_BYTES
        {
            bail!("插件索引包含无效的名称、版本、校验值或大小");
        }
        if !ids.insert(&plugin.id) {
            bail!("插件索引包含重复 id");
        }
        validate_package_path(source, &plugin.path)?;
    }
    Ok(index)
}

fn linked(metadata: &fs::Metadata) -> bool {
    // Windows junctions are reparse points but not necessarily symlinks.
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    metadata.file_type().is_symlink()
}

/// 已有目录逐层检查，避免缓存路径通过符号链接写到市场之外。
fn ensure_directory(home: &Path, target: &Path) -> anyhow::Result<()> {
    let relative = target
        .strip_prefix(home)
        .context("插件缓存路径超出 CODEX_HOME")?;
    let mut current = home.to_path_buf();
    for component in relative.components() {
        if !matches!(component, Component::Normal(_)) {
            bail!("插件缓存路径包含非法目录段");
        }
        current.push(component);
        match fs::symlink_metadata(&current) {
            Ok(metadata) if metadata.is_dir() && !linked(&metadata) => {}
            Ok(_) => bail!("插件缓存目录被文件或符号链接占用"),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                fs::create_dir(&current).context("无法创建插件缓存目录")?;
            }
            Err(error) => return Err(error).context("无法检查插件缓存目录"),
        }
    }
    Ok(())
}

fn prepare_home(home: &Path) -> anyhow::Result<PathBuf> {
    fs::create_dir_all(home).context("无法创建 CODEX_HOME")?;
    let home = home.canonicalize().context("无法定位 CODEX_HOME")?;
    ensure_directory(&home, &market_root(&home))?;
    Ok(home)
}

fn check_regular_file(path: &Path) -> anyhow::Result<()> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_file() && !linked(&metadata) => Ok(()),
        Ok(_) => bail!("插件市场文件被目录或符号链接占用"),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error).context("无法检查插件市场文件"),
    }
}

fn write_json(path: &Path, value: &impl Serialize) -> anyhow::Result<()> {
    check_regular_file(path)?;
    atomic_write(path, &serde_json::to_vec_pretty(value)?).context("无法保存插件市场状态")
}

fn read_state(home: &Path) -> anyhow::Result<InstalledState> {
    let path = state_path(home);
    check_regular_file(&path)?;
    match fs::read(&path) {
        Ok(bytes) => {
            let state: InstalledState =
                serde_json::from_slice(&bytes).context("插件安装记录损坏")?;
            for (key, plugin) in &state.plugins {
                let source = Source::parse(&plugin.source)?;
                if key != &install_key(source, &plugin.id)
                    || !valid_id(&plugin.id)
                    || !valid_component(&plugin.name, false)
                    || !valid_component(&plugin.version, true)
                    || !valid_hash(&plugin.tree)
                {
                    bail!("插件安装记录包含无效路径");
                }
            }
            Ok(state)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(InstalledState::default()),
        Err(error) => Err(error).context("无法读取插件安装记录"),
    }
}

fn gh_binary() -> PathBuf {
    PathBuf::from("gh")
}

/// 子进程输出有大小与时间上限；原始 stderr 可能含凭据，绝不向 UI 透传。
async fn command_output(
    command: &mut Command,
    limit: usize,
    timeout: Duration,
    error_message: &str,
) -> anyhow::Result<Vec<u8>> {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    let mut child = command.spawn().with_context(|| error_message.to_owned())?;
    let stdout = child.stdout.take().context("无法读取下载命令输出")?;
    let result = tokio::time::timeout(timeout, async {
        let mut output = Vec::new();
        stdout
            .take(limit as u64 + 1)
            .read_to_end(&mut output)
            .await?;
        if output.len() > limit {
            bail!("下载命令输出超过大小限制");
        }
        let status = child.wait().await?;
        if !status.success() {
            bail!("{error_message}");
        }
        Ok::<_, anyhow::Error>(output)
    })
    .await;
    match result {
        Ok(result) => result,
        Err(_) => bail!("下载超时，请稍后重试"),
    }
}

async fn fetch_index(source: Source) -> anyhow::Result<Vec<u8>> {
    let raw = format!(
        "https://raw.githubusercontent.com/{}/main/plugin-index.json",
        source.repository
    );
    // raw.githubusercontent.com 在部分网络里连不上，但 api.github.com 可达（#2804）：
    // 再匿名走 contents 接口取一次原文。
    let api = format!(
        "https://api.github.com/repos/{}/contents/plugin-index.json?ref=main",
        source.repository
    );
    // 插件索引走 GitHub raw，和更新检查一样必须尊重系统代理，否则在需要代理的
    // 网络里会一直超时、表现为插件市场空白或加载失败（#1329 / #2442）。
    let client = market_http_client("GaogeFree/plugin-market", INDEX_TIMEOUT, INDEX_TIMEOUT)
        .context("无法建立插件市场连接")?;
    if let Some(bytes) = fetch_index_over_http(&client, &[&raw, &api]).await? {
        return Ok(bytes);
    }
    if !source.private {
        bail!("无法获取插件市场索引，请检查网络或稍后重试");
    }
    let endpoint = format!(
        "repos/{}/contents/plugin-index.json?ref=main",
        source.repository
    );
    command_output(
        Command::new(gh_binary()).args([
            "api",
            &endpoint,
            "-H",
            "Accept: application/vnd.github.raw+json",
        ]),
        MAX_INDEX_BYTES,
        INDEX_TIMEOUT,
        "完整市场需要 GitHub 仓库访问权限；请先安装 gh 并运行 gh auth login",
    )
    .await
}

/// 依次匿名请求各地址，返回第一个取到的索引；都取不到时返回 `None`。超过大小上限直接报错。
async fn fetch_index_over_http(
    client: &reqwest::Client,
    urls: &[&str],
) -> anyhow::Result<Option<Vec<u8>>> {
    'urls: for url in urls {
        let Ok(mut response) = client
            .get(*url)
            .header(reqwest::header::ACCEPT, "application/vnd.github.raw+json")
            .send()
            .await
        else {
            continue;
        };
        if !response.status().is_success() {
            continue;
        }
        if response.content_length().unwrap_or_default() > MAX_INDEX_BYTES as u64 {
            bail!("插件索引超过 8 MiB 限制");
        }
        let mut bytes = Vec::new();
        loop {
            match response.chunk().await {
                Ok(Some(chunk)) => {
                    if bytes.len() + chunk.len() > MAX_INDEX_BYTES {
                        bail!("插件索引超过 8 MiB 限制");
                    }
                    bytes.extend_from_slice(&chunk);
                }
                Ok(None) => return Ok(Some(bytes)),
                // 读到一半断开：换下一个地址再试。
                Err(_) => continue 'urls,
            }
        }
    }
    Ok(None)
}

async fn load_index(
    home: &Path,
    source: Source,
    refresh: bool,
) -> anyhow::Result<(PluginIndex, bool)> {
    let path = index_path(home, source);
    check_regular_file(&path)?;
    if !refresh {
        if let Ok(bytes) = fs::read(&path) {
            if let Ok(index) = parse_index(&bytes, source) {
                return Ok((index, true));
            }
        }
    }
    let bytes = fetch_index(source).await?;
    let index = parse_index(&bytes, source)?;
    atomic_write(&path, &bytes).context("无法缓存插件市场索引")?;
    Ok((index, false))
}

fn plugin_payload(
    home: &Path,
    source: Source,
    plugin: &PluginEntry,
    state: &InstalledState,
    enabled: &BTreeMap<String, bool>,
) -> Value {
    let local = state
        .plugins
        .get(&install_key(source, &plugin.id))
        .filter(|installed| {
            let root = version_root(
                home,
                source,
                &installed.id,
                &installed.name,
                &installed.version,
            );
            existing_directory_chain(home, &root).unwrap_or(false)
        });
    let mut result = serde_json::to_value(plugin).unwrap_or_else(|_| json!({}));
    result["installed"] = json!(local.is_some());
    result["managed"] = json!(local.is_some());
    result["installable"] = json!(!plugin.path.is_empty());
    let key = format!("{}@{}", plugin.name, plugin_market_name(source, &plugin.id));
    result["enabled"] = json!(local.is_some() && enabled.get(&key).copied().unwrap_or(false));
    result["marketplaceName"] = json!(plugin_market_name(source, &plugin.id));
    result["installedVersion"] = json!(local.map(|item| item.version.as_str()).unwrap_or_default());
    if let Some(installed) = local {
        // Use the installed version, even when the index advertises a newer one.
        let directory = version_root(
            home,
            source,
            &installed.id,
            &installed.name,
            &installed.version,
        );
        if let Ok(names) =
            plugin_manifest(&directory).and_then(|manifest| skill_names(&directory, &manifest))
        {
            result["installedSkills"] = json!(names);
        }
    }
    result["updateAvailable"] = json!(local
        .map(|item| item.version != plugin.version || !item.tree.eq_ignore_ascii_case(&plugin.tree))
        .unwrap_or(false));
    result
}

pub async fn list_plugins(home: &Path, source: &str, refresh: bool) -> anyhow::Result<Value> {
    let source = Source::parse(source)?;
    let home = prepare_home(home)?;
    let index = load_index(&home, source, refresh).await;
    catalog_snapshot(&home, source, index)
}

fn catalog_snapshot(
    home: &Path,
    source: Source,
    index: anyhow::Result<(PluginIndex, bool)>,
) -> anyhow::Result<Value> {
    let state = read_state(home)?;
    let enabled = configured_plugin_enabled(home)?;
    let mut warnings = Vec::new();
    let (index, cached) = match index {
        Ok(value) => value,
        Err(error) => {
            if let Some(index) = cached_index(home, source) {
                warnings.push("插件市场刷新失败，当前显示上次同步的目录。");
                (index, true)
            } else if state.plugins.values().any(|item| item.source == source.id) {
                warnings.push("暂时无法读取插件市场，仅显示本机已安装的插件。");
                (
                    PluginIndex {
                        schema_version: 1,
                        repository: source.repository.to_owned(),
                        revision: String::new(),
                        updated_at: String::new(),
                        plugins: vec![],
                    },
                    true,
                )
            } else {
                return Err(error);
            }
        }
    };
    let mut plugins = index
        .plugins
        .iter()
        .map(|plugin| {
            if let Some(installed) = state.plugins.get(&install_key(source, &plugin.id)) {
                if installed.name != plugin.name {
                    warnings.push("市场目录中有插件名称与本机记录不符，已保留本机版本。");
                    let entry = installed_fallback(home, source, installed);
                    return plugin_payload(home, source, &entry, &state, &enabled);
                }
            }
            plugin_payload(home, source, plugin, &state, &enabled)
        })
        .collect::<Vec<_>>();
    // Keep locally installed entries manageable when an upstream index drops them.
    for installed in state
        .plugins
        .values()
        .filter(|item| item.source == source.id)
    {
        if !index.plugins.iter().any(|entry| entry.id == installed.id) {
            let entry = installed_fallback(home, source, installed);
            plugins.push(plugin_payload(home, source, &entry, &state, &enabled));
        }
    }
    Ok(json!({
        "status": "ok",
        "message": if cached { "已读取本地插件索引。" } else { "插件索引已刷新。" },
        "source": source.id, "repository": source.repository,
        "revision": index.revision, "updatedAt": index.updated_at,
        "codexHome": home.to_string_lossy(), "warnings": warnings,
        "total": plugins.len(), "plugins": plugins, "cached": cached,
    }))
}

struct InstallLock {
    _file: File,
}

fn acquire_install_lock(home: &Path) -> anyhow::Result<InstallLock> {
    acquire_lock(
        home,
        "install.lock",
        "另一个窗口正在安装插件，请等待完成后重试",
    )
}

fn acquire_lock(home: &Path, name: &str, message: &str) -> anyhow::Result<InstallLock> {
    let path = market_root(home).join(name);
    check_regular_file(&path)?;
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path)
        .context("无法创建插件安装锁")?;
    file.try_lock_exclusive()
        .with_context(|| message.to_owned())?;
    Ok(InstallLock { _file: file })
}

fn set_status(
    home: &Path,
    source: Source,
    id: &str,
    busy: bool,
    stage: &str,
    message: &str,
) -> anyhow::Result<()> {
    write_json(
        &status_path(home, source, id),
        &json!({ "status": "ok", "source": source.id, "id": id, "busy": busy, "stage": stage, "message": message }),
    )
}

fn status_path(home: &Path, source: Source, id: &str) -> PathBuf {
    market_root(home).join(format!("status-{}.json", plugin_market_name(source, id)))
}

pub fn install_status(home: &Path, source: &str, id: &str) -> anyhow::Result<Value> {
    let source = Source::parse(source)?;
    if !valid_id(id) {
        bail!("插件 id 无效");
    }
    let home = prepare_home(home)?;
    let path = status_path(&home, source, id);
    check_regular_file(&path)?;
    let mut value: Value = match fs::read(&path) {
        Ok(bytes) => serde_json::from_slice(&bytes).context("安装状态格式错误")?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(
                json!({ "status": "ok", "source": source.id, "id": id, "busy": false, "stage": "failed", "message": "没有该插件的安装记录，请重新安装。" }),
            );
        }
        Err(error) => return Err(error).context("无法读取安装状态"),
    };
    if value["source"] != source.id || value["id"] != id {
        return Ok(
            json!({ "status": "ok", "source": source.id, "id": id, "busy": false, "stage": "failed", "message": "没有该插件的安装记录，请重新安装。" }),
        );
    }
    if value["busy"].as_bool().unwrap_or(false) && acquire_install_lock(&home).is_ok() {
        value["busy"] = json!(false);
        value["stage"] = json!("failed");
        value["message"] = json!("上一次安装已中断，可重新安装。");
    }
    if value["stage"] == "complete" {
        if let Ok(state) = read_state(&home) {
            if let Some(plugin) = state
                .plugins
                .values()
                .find(|plugin| plugin.source == source.id && plugin.id == id)
            {
                value["installedVersion"] = json!(plugin.version);
                value["restartRequired"] = json!(true);
                value["nativeResult"] = native_install_result();
                if let Ok(bytes) = fs::read(index_path(&home, source)) {
                    if let Ok(index) = parse_index(&bytes, source) {
                        if let Some(entry) = index.plugins.iter().find(|entry| entry.id == id) {
                            value["plugin"] = plugin_payload(
                                &home,
                                source,
                                entry,
                                &state,
                                &configured_plugin_enabled(&home)?,
                            );
                        }
                    }
                }
            }
        }
    }
    Ok(value)
}

async fn github_token() -> Option<String> {
    let output = command_output(
        Command::new(gh_binary()).args(["auth", "token", "--hostname", "github.com"]),
        16 * 1024,
        Duration::from_secs(10),
        "GitHub 登录信息不可用",
    )
    .await
    .ok()?;
    let token = String::from_utf8(output).ok()?.trim().to_owned();
    if token.is_empty() || token.contains(['\r', '\n']) {
        None
    } else {
        Some(token)
    }
}

fn git_command(work: &Path, token: Option<&str>, proxy: Option<&str>) -> Command {
    git_command_with_binary(Path::new("git"), work, token, proxy)
}

fn git_command_with_binary(
    git: &Path,
    work: &Path,
    token: Option<&str>,
    proxy: Option<&str>,
) -> Command {
    let mut command = Command::new(git);
    command
        .current_dir(work)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env(
            "GIT_CONFIG_GLOBAL",
            if cfg!(windows) { "NUL" } else { "/dev/null" },
        )
        .env_remove("GIT_CONFIG_PARAMETERS")
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .env_remove("GIT_COMMON_DIR")
        .env_remove("GIT_OBJECT_DIRECTORY")
        .env_remove("GIT_ALTERNATE_OBJECT_DIRECTORIES")
        .env_remove("GIT_CONFIG")
        .env_remove("GIT_TEMPLATE_DIR")
        .env_remove("GIT_TRACE")
        .env_remove("GIT_TRACE_CURL")
        .env_remove("GIT_CURL_VERBOSE")
        .env_remove("GIT_TRACE2")
        .env_remove("GIT_TRACE2_EVENT")
        .env_remove("GIT_TRACE2_PERF")
        .env("GIT_TRACE_REDACT", "1")
        .env("GIT_LFS_SKIP_SMUDGE", "1")
        .args([
            "-c",
            "core.autocrlf=false",
            "-c",
            "core.protectNTFS=true",
            "-c",
            "init.templateDir=",
        ])
        .arg("-c")
        .arg(format!(
            "core.hooksPath={}",
            work.join("no-hooks").display()
        ));
    let mut count = 0;
    if let Some(token) = token {
        // 凭据只传给本次 Git 子进程，不写 Git 配置，也不进入命令行或日志。
        let credentials =
            base64::engine::general_purpose::STANDARD.encode(format!("x-access-token:{token}"));
        command
            .env("GIT_CONFIG_KEY_0", "http.https://github.com/.extraheader")
            .env(
                "GIT_CONFIG_VALUE_0",
                format!("AUTHORIZATION: basic {credentials}"),
            );
        count += 1;
    }
    if let Some(proxy) = proxy {
        command
            .env(format!("GIT_CONFIG_KEY_{count}"), "http.proxy")
            .env(format!("GIT_CONFIG_VALUE_{count}"), proxy);
        count += 1;
    }
    command.env("GIT_CONFIG_COUNT", count.to_string());
    command
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum GitFailure {
    Missing,
    Network,
    Access,
    LocalPermission,
    Other,
}

impl GitFailure {
    fn message(self, private: bool) -> &'static str {
        match self {
            Self::Missing => "未找到 Git，请安装 Git 并重新启动 Gaoge Free",
            Self::Network => {
                "Git 网络连接失败，请检查代理、DNS、证书或网络连接；此错误不需要重新登录 gh"
            }
            Self::Access if private => {
                "完整市场仓库访问未授权，请运行 gh auth login 并确认该账号具有仓库访问权限"
            }
            Self::Access => {
                "插件市场仓库访问被拒绝，请检查仓库可用性或网络访问限制；插件市场不需要 gh 登录"
            }
            Self::LocalPermission => {
                "Git 无法读写本地插件缓存或配置，请检查目录权限、磁盘空间及安全软件拦截"
            }
            Self::Other => "Git 下载失败，请检查 Git 安装及插件缓存；请勿仅因该错误重新登录 gh",
        }
    }
}

fn classify_git_failure(stderr: &[u8]) -> GitFailure {
    let text = String::from_utf8_lossy(stderr).to_ascii_lowercase();
    if [
        "could not create",
        "unable to create",
        "cannot create",
        "no space left",
    ]
    .iter()
    .any(|value| text.contains(value))
    {
        return GitFailure::LocalPermission;
    }
    if [
        "authentication failed",
        "repository not found",
        "could not read username",
        "terminal prompts disabled",
        "returned error: 401",
        "returned error: 403",
        "returned error: 404",
    ]
    .iter()
    .any(|value| text.contains(value))
    {
        return GitFailure::Access;
    }
    if ["permission denied", "access is denied"]
        .iter()
        .any(|value| text.contains(value))
    {
        return GitFailure::LocalPermission;
    }
    if [
        "could not resolve",
        "failed to connect",
        "couldn't connect",
        "connection timed out",
        "connection reset",
        "connection refused",
        "proxy connect",
        "proxy authentication",
        "proxy tunneling",
        "proxy after connect",
        "connect tunnel",
        "http code 407",
        "returned error: 407",
        "ssl certificate",
        "certificate verify",
        "schannel",
        "tls",
        "recv failure",
        "rpc failed",
        "http/2",
        "network is unreachable",
    ]
    .iter()
    .any(|value| text.contains(value))
    {
        return GitFailure::Network;
    }
    GitFailure::Other
}

struct GitOutput {
    status: std::process::ExitStatus,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
}

async fn git_output(
    command: &mut Command,
    limit: usize,
    private: bool,
) -> anyhow::Result<GitOutput> {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    // Linux 上刚写完的可执行文件可能还被并发 fork 出的子进程短暂持有写句柄，exec 会报
    // ETXTBSY（ExecutableFileBusy）；这只是瞬时状态，稍等重试几次。
    let mut busy_retries = 0_u64;
    let mut child = loop {
        match command.spawn() {
            Ok(child) => break child,
            Err(error)
                if error.kind() == std::io::ErrorKind::ExecutableFileBusy && busy_retries < 5 =>
            {
                busy_retries += 1;
                tokio::time::sleep(Duration::from_millis(20 * busy_retries)).await;
            }
            Err(error) => {
                return Err(anyhow::anyhow!(match error.kind() {
                    std::io::ErrorKind::NotFound => GitFailure::Missing,
                    std::io::ErrorKind::PermissionDenied => GitFailure::LocalPermission,
                    _ => GitFailure::Other,
                }
                .message(private)));
            }
        }
    };
    let mut stdout = child.stdout.take().context("无法读取 Git 输出")?;
    let mut stderr = child.stderr.take().context("无法读取 Git 错误分类")?;
    tokio::time::timeout(GIT_TIMEOUT, async {
        let read_stdout = async {
            let mut bytes = Vec::new();
            (&mut stdout)
                .take(limit as u64 + 1)
                .read_to_end(&mut bytes)
                .await?;
            anyhow::ensure!(bytes.len() <= limit, "Git 输出超过大小限制");
            Ok::<_, anyhow::Error>(bytes)
        };
        let read_stderr = async {
            let mut bytes = Vec::new();
            let mut chunk = [0; 4096];
            loop {
                let count = stderr.read(&mut chunk).await?;
                if count == 0 {
                    break;
                }
                let retained = count.min((16 * 1024_usize).saturating_sub(bytes.len()));
                bytes.extend_from_slice(&chunk[..retained]);
            }
            Ok::<_, anyhow::Error>(bytes)
        };
        let (stdout, stderr) = tokio::try_join!(read_stdout, read_stderr)?;
        Ok::<_, anyhow::Error>(GitOutput {
            status: child.wait().await?,
            stdout,
            stderr,
        })
    })
    .await
    .map_err(|_| anyhow::anyhow!("Git 下载超时，请检查网络与代理后重试"))?
}

async fn git_config_proxy(git: &Path, work: &Path, url: &str) -> anyhow::Result<Option<String>> {
    for scope in ["--global", "--system"] {
        // config 只读取代理白名单，不执行 hooks、credential helper 或用户脚本。
        let command = git_command(work, None, None);
        let mut query = Command::new(git);
        for (key, value) in command.as_std().get_envs() {
            // 查询沿用用户的配置来源，安装命令仍隔离 global/system。
            if key == "GIT_CONFIG_NOSYSTEM" || key == "GIT_CONFIG_GLOBAL" {
                continue;
            }
            match value {
                Some(value) => {
                    query.env(key, value);
                }
                None => {
                    query.env_remove(key);
                }
            }
        }
        query.current_dir(work).args([
            "config",
            scope,
            "--includes",
            "--null",
            "--get-urlmatch",
            "http.proxy",
            url,
        ]);
        let output = tokio::time::timeout(
            Duration::from_secs(10),
            git_output(&mut query, 16 * 1024, false),
        )
        .await
        .context("读取 Git 代理设置超时")??;
        if output.status.success() {
            let value = std::str::from_utf8(&output.stdout).context("Git 代理配置编码无效")?;
            let value = value.strip_suffix('\0').unwrap_or(value).to_string();
            anyhow::ensure!(!value.contains(['\r', '\n', '\0']), "Git 代理配置格式无效");
            return Ok(Some(value)); // 显式空值表示直连，不能再套用系统代理。
        }
        let text = String::from_utf8_lossy(&output.stderr).to_ascii_lowercase();
        if output.status.code() != Some(1)
            && !(text.contains("unable to read config file") && text.contains("no such file"))
        {
            anyhow::bail!("无法读取 Git 代理设置，请检查 Git 配置文件权限或语法");
        }
    }
    Ok(None)
}

async fn resolve_git_proxy_with(
    git: &Path,
    work: &Path,
    url: &str,
    has_proxy_env: bool,
    system_proxy: impl FnOnce() -> Option<String>,
) -> anyhow::Result<Option<String>> {
    if has_proxy_env {
        return Ok(None);
    }
    let proxy = git_config_proxy(git, work, url).await?;
    Ok(proxy.or_else(system_proxy))
}

async fn resolve_git_proxy(work: &Path, url: &str) -> anyhow::Result<Option<String>> {
    let has_proxy_env = has_git_proxy_environment(url, |key| std::env::var_os(key));
    resolve_git_proxy_with(
        Path::new("git"),
        work,
        url,
        has_proxy_env,
        // 按仓库地址求值，Windows PAC / 自动检测代理也能生效（#2475）
        || None,
    )
    .await
}

fn has_git_proxy_environment(
    url: &str,
    value: impl Fn(&str) -> Option<std::ffi::OsString>,
) -> bool {
    // libcurl 的 HTTPS 请求不使用 HTTP_PROXY；不能因此跳过真正有效的 Git/system 代理。
    let keys = if url.starts_with("https://") {
        ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"]
    } else {
        ["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]
    };
    keys.iter()
        .any(|key| value(key).is_some_and(|value| !value.is_empty()))
}

async fn run_git(
    work: &Path,
    token: Option<&str>,
    proxy: Option<&str>,
    private: bool,
    args: &[&str],
) -> anyhow::Result<Vec<u8>> {
    let output = git_output(
        git_command(work, token, proxy).args(args),
        64 * 1024,
        private,
    )
    .await?;
    anyhow::ensure!(
        output.status.success(),
        "{}",
        classify_git_failure(&output.stderr).message(private)
    );
    Ok(output.stdout)
}

async fn download_package(
    home: &Path,
    source: Source,
    index: &PluginIndex,
    plugin: &PluginEntry,
) -> anyhow::Result<DownloadedPackage> {
    let downloads = market_root(home).join("downloads");
    ensure_directory(home, &downloads)?;
    let temporary = tempfile::Builder::new()
        .prefix("download-")
        .tempdir_in(&downloads)
        .context("无法创建插件下载临时目录")?;
    let work = temporary.path().to_path_buf();
    let token = if source.private {
        github_token().await
    } else {
        None
    };
    let token = token.as_deref();
    let url = format!("https://github.com/{}.git", source.repository);
    let proxy = resolve_git_proxy(&work, &url).await?;
    let proxy = proxy.as_deref();
    run_git(&work, token, proxy, source.private, &["init", "--quiet"]).await?;
    run_git(
        &work,
        token,
        proxy,
        source.private,
        &["remote", "add", "origin", &url],
    )
    .await?;
    // 先取固定 revision 的树元数据，blob:none 保证没有整库插件文件下载。
    run_git(
        &work,
        token,
        proxy,
        source.private,
        &[
            "fetch",
            "--quiet",
            "--depth=1",
            "--filter=blob:none",
            "origin",
            &index.revision,
        ],
    )
    .await?;
    let tree_spec = format!("{}:{}", index.revision, plugin.path);
    let tree = run_git(
        &work,
        token,
        proxy,
        source.private,
        &["rev-parse", &tree_spec],
    )
    .await?;
    if !String::from_utf8_lossy(&tree)
        .trim()
        .eq_ignore_ascii_case(&plugin.tree)
    {
        bail!("插件目录校验失败，仓库内容与索引不一致");
    }
    let files = git_output(
        git_command(&work, token, proxy).args(["ls-tree", "-r", "-z", &plugin.tree]),
        16 * 1024 * 1024,
        source.private,
    )
    .await?;
    anyhow::ensure!(
        files.status.success(),
        "{}",
        classify_git_failure(&files.stderr).message(source.private)
    );
    validate_git_files(&files.stdout)?;
    run_git(
        &work,
        token,
        proxy,
        source.private,
        &["sparse-checkout", "init", "--no-cone"],
    )
    .await?;
    // 非 cone 模式避免顺便检出根目录和祖先目录的其他文件。
    let pattern = format!("/{}/", plugin.path);
    run_git(
        &work,
        token,
        proxy,
        source.private,
        &["sparse-checkout", "set", "--no-cone", "--", &pattern],
    )
    .await?;
    run_git(
        &work,
        token,
        proxy,
        source.private,
        &["checkout", "--quiet", "--detach", &index.revision],
    )
    .await?;
    Ok(DownloadedPackage {
        path: work.join(&plugin.path),
        _temporary: temporary,
    })
}

fn unsafe_payload_name(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    name == ".git"
        || name == ".env"
        || (name.starts_with(".env.")
            && !matches!(
                name.as_str(),
                ".env.example" | ".env.sample" | ".env.template" | ".env.dist"
            ))
}

fn validate_git_files(bytes: &[u8]) -> anyhow::Result<()> {
    let mut count = 0;
    for record in bytes
        .split(|byte| *byte == 0)
        .filter(|item| !item.is_empty())
    {
        count += 1;
        if count > MAX_PACKAGE_FILES {
            bail!("插件文件数量超过限制");
        }
        let record = std::str::from_utf8(record).context("插件 Git 文件名不是有效 UTF-8")?;
        let (metadata, path) = record
            .split_once('\t')
            .context("插件 Git 文件清单格式错误")?;
        let parts = metadata.split_whitespace().collect::<Vec<_>>();
        if parts.len() != 3 || !matches!(parts[0], "100644" | "100755") || parts[1] != "blob" {
            bail!("插件包含符号链接、子模块或非普通 Git 文件，拒绝安装");
        }
        if path.starts_with('/')
            || path.contains('\\')
            || path.split('/').any(|part| {
                part.is_empty() || matches!(part, "." | "..") || unsafe_payload_name(part)
            })
        {
            bail!("插件包含不安全路径或凭据文件，拒绝安装");
        }
    }
    if count == 0 {
        bail!("插件 Git 目录为空");
    }
    Ok(())
}

fn inspect_payload(
    directory: &Path,
    depth: usize,
    bytes: &mut u64,
    files: &mut u64,
) -> anyhow::Result<()> {
    if depth > 64 {
        bail!("插件目录层级超过限制");
    }
    let metadata = fs::symlink_metadata(directory).context("无法检查插件目录")?;
    if linked(&metadata) || !metadata.is_dir() {
        bail!("插件包目录不是普通目录");
    }
    for entry in fs::read_dir(directory).context("无法读取插件目录")? {
        let entry = entry.context("无法读取插件文件")?;
        let name = entry.file_name();
        let name = name.to_str().context("插件文件名不是有效 UTF-8")?;
        if unsafe_payload_name(name) {
            bail!("插件包含 Git 目录或可能含凭据的 .env 文件，拒绝安装");
        }
        let metadata = fs::symlink_metadata(entry.path()).context("无法检查插件文件")?;
        if linked(&metadata) {
            bail!("插件包含符号链接，拒绝安装");
        }
        if metadata.is_dir() {
            inspect_payload(&entry.path(), depth + 1, bytes, files)?;
        } else if metadata.is_file() {
            *files += 1;
            *bytes = bytes.checked_add(metadata.len()).context("插件大小溢出")?;
            if *bytes > MAX_PACKAGE_BYTES || *files > MAX_PACKAGE_FILES {
                bail!("插件文件大小或数量超过限制");
            }
        } else {
            bail!("插件包含非普通文件，拒绝安装");
        }
    }
    Ok(())
}

fn plugin_manifest(directory: &Path) -> anyhow::Result<Value> {
    for relative in [
        ".codex-plugin/plugin.json",
        ".claude-plugin/plugin.json",
        "plugin.json",
    ] {
        let path = directory.join(relative);
        if existing_directory_chain(directory, path.parent().context("插件清单缺少父目录")?)?
            && path.exists()
        {
            check_regular_file(&path)?;
            let metadata = fs::metadata(&path).context("无法读取插件清单")?;
            if metadata.len() > 1024 * 1024 {
                bail!("插件清单超过大小限制");
            }
            return serde_json::from_slice(&fs::read(path)?).context("插件清单格式错误");
        }
    }
    bail!("插件包中没有 plugin.json 清单")
}

// Read folder names only. SKILL.md is untrusted content and does not need to
// be loaded (or executed) to expose the installed plugin's skill inventory.
fn skill_names(directory: &Path, manifest: &Value) -> anyhow::Result<BTreeSet<String>> {
    let roots = match manifest.get("skills") {
        None | Some(Value::Null) => vec!["skills"],
        Some(Value::String(path)) => vec![path.as_str()],
        Some(Value::Array(paths)) => paths
            .iter()
            .map(|item| item.as_str().context("插件技能清单包含无效路径"))
            .collect::<anyhow::Result<Vec<_>>>()?,
        _ => bail!("插件技能清单格式错误"),
    };
    let mut names = BTreeSet::new();
    let mut seen = BTreeSet::new();
    let mut inspected = 0;
    for relative in roots {
        if relative.trim().is_empty()
            || relative.contains([':', '\\'])
            || !Path::new(relative)
                .components()
                .all(|part| matches!(part, Component::CurDir | Component::Normal(_)))
        {
            bail!("插件技能路径必须位于插件目录内");
        }
        let root = directory.join(relative);
        if !seen.insert(root.clone()) || !existing_directory_chain(directory, &root)? {
            continue;
        }
        let mut add_skill = |folder: &Path| -> anyhow::Result<bool> {
            let path = folder.join("SKILL.md");
            check_regular_file(&path)?;
            if !path.is_file() {
                return Ok(false);
            }
            let name = folder
                .file_name()
                .and_then(|value| value.to_str())
                .context("插件技能目录名无效")?;
            names.insert(name.to_owned());
            Ok(true)
        };
        if add_skill(&root)? {
            continue;
        }
        for entry in fs::read_dir(root).context("无法检查插件技能目录")? {
            inspected += 1;
            if inspected > MAX_PACKAGE_FILES {
                bail!("插件技能清单超过限制");
            }
            let entry = entry?;
            let metadata = fs::symlink_metadata(entry.path())?;
            if linked(&metadata) {
                bail!("插件技能目录包含链接");
            }
            if metadata.is_dir() {
                add_skill(&entry.path())?;
            }
        }
    }
    Ok(names)
}

fn validate_payload(directory: &Path, plugin: &PluginEntry) -> anyhow::Result<()> {
    let mut bytes = 0;
    let mut files = 0;
    inspect_payload(directory, 0, &mut bytes, &mut files)?;
    let manifest = plugin_manifest(directory)?;
    if manifest["name"] != plugin.name || manifest["version"] != plugin.version {
        bail!("插件包的名称或版本与索引不一致");
    }
    skill_names(directory, &manifest)?;
    Ok(())
}

fn ensure_table<'a>(document: &'a mut DocumentMut, key: &str) -> anyhow::Result<&'a mut Table> {
    if document.get(key).is_none() {
        document[key] = Item::Table(Table::new());
    }
    document[key]
        .as_table_mut()
        .context("现有插件配置不是 TOML 表，拒绝覆盖")
}

fn config_bytes(home: &Path) -> anyhow::Result<Option<Vec<u8>>> {
    let path = home.join("config.toml");
    check_regular_file(&path)?;
    match fs::read(&path) {
        Ok(contents) => Ok(Some(contents)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => return Err(error).context("无法读取 Codex 配置"),
    }
}

fn updated_config(
    home: &Path,
    source: Source,
    plugin: &PluginEntry,
) -> anyhow::Result<(Option<Vec<u8>>, String)> {
    let original = config_bytes(home)?;
    let contents = std::str::from_utf8(original.as_deref().unwrap_or_default())
        .context("Codex 配置不是有效 UTF-8")?;
    // 不把解析错误携带的配置片段透传，避免错误信息暴露用户凭据。
    let mut document = contents
        .parse::<DocumentMut>()
        .map_err(|_| anyhow::anyhow!("Codex 配置格式错误，请先修复 config.toml"))?;
    let marketplaces = ensure_table(&mut document, "marketplaces")?;
    let market_name = plugin_market_name(source, &plugin.id);
    if marketplaces.get(&market_name).is_none() {
        marketplaces[&market_name] = Item::Table(Table::new());
    }
    let market = marketplaces[&market_name]
        .as_table_mut()
        .context("独立市场配置冲突，拒绝覆盖")?;
    if let Some(existing) = market.get("source") {
        if existing.as_str()
            != Some(
                plugin_market_root(home, source, &plugin.id)
                    .to_string_lossy()
                    .as_ref(),
            )
        {
            bail!("同名市场已指向其他目录，拒绝覆盖现有配置");
        }
    }
    market["source_type"] = toml_edit::value("local");
    market["source"] = toml_edit::value(
        plugin_market_root(home, source, &plugin.id)
            .to_string_lossy()
            .as_ref(),
    );
    let plugins = ensure_table(&mut document, "plugins")?;
    let key = format!("{}@{market_name}", plugin.name);
    if plugins.get(&key).is_none() {
        plugins[&key] = Item::Table(Table::new());
    }
    let plugin = plugins[&key]
        .as_table_mut()
        .context("插件启用配置冲突，拒绝覆盖")?;
    // New installs default to enabled. Updating a disabled plugin must not
    // reactivate its skills, MCP servers or other integrations.
    match plugin.get("enabled") {
        None => plugin["enabled"] = toml_edit::value(true),
        Some(value) if value.as_bool().is_none() => {
            bail!("插件启用配置不是布尔值，请检查 config.toml")
        }
        _ => {}
    }
    Ok((original, document.to_string()))
}

fn write_config_if_unchanged(
    home: &Path,
    original: Option<&[u8]>,
    updated: &str,
) -> anyhow::Result<()> {
    if config_bytes(home)?.as_deref() != original {
        bail!("Codex 配置已被其他窗口更新，请重试；未覆盖新的配置");
    }
    let expected =
        std::str::from_utf8(original.unwrap_or_default()).context("Codex 配置不是有效 UTF-8")?;
    super::write_codex_config_atomic(&home.join("config.toml"), Some(expected), updated)
        .map_err(anyhow::Error::msg)
        .context("无法更新插件配置")
}

fn optional_file_bytes(path: &Path) -> anyhow::Result<Option<Vec<u8>>> {
    check_regular_file(path)?;
    match fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error).context("无法读取插件市场文件"),
    }
}

fn restore_metadata_if_unchanged(
    path: &Path,
    before: Option<&[u8]>,
    candidate: &[u8],
) -> anyhow::Result<()> {
    if optional_file_bytes(path)?.as_deref() != Some(candidate) {
        return Ok(()); // Another manager changed this file; never overwrite it.
    }
    match before {
        Some(bytes) => atomic_write(path, bytes),
        None => fs::remove_file(path).context("无法撤回插件市场元数据"),
    }
}

fn publish_install_metadata(
    home: &Path,
    manifest_path: &Path,
    manifest: &[u8],
    state: &[u8],
    original_config: Option<&[u8]>,
    config: &str,
) -> anyhow::Result<()> {
    let manifest_before = optional_file_bytes(manifest_path)?;
    let state_path = state_path(home);
    let state_before = optional_file_bytes(&state_path)?;
    let result = (|| {
        atomic_write(manifest_path, manifest)?;
        atomic_write(&state_path, state)?;
        // The config CAS is the final publication step. A failed update restores
        // the old manifest, so the prior enabled version does not silently change.
        write_config_if_unchanged(home, original_config, config)
    })();
    if let Err(error) = result {
        let manifest_restore =
            restore_metadata_if_unchanged(manifest_path, manifest_before.as_deref(), manifest);
        let state_restore =
            restore_metadata_if_unchanged(&state_path, state_before.as_deref(), state);
        if manifest_restore.is_err() || state_restore.is_err() {
            bail!("{error}; 插件元数据回滚未完成，请重新安装此插件完成修复");
        }
        return Err(error);
    }
    Ok(())
}

fn receipt_matches(home: &Path, source: Source, plugin: &PluginEntry) -> bool {
    let path = plugin_market_root(home, source, &plugin.id).join("ready.json");
    if check_regular_file(&path).is_err() {
        return false;
    }
    fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<InstalledPlugin>(&bytes).ok())
        .is_some_and(|item| {
            item.source == source.id
                && item.id == plugin.id
                && item.name == plugin.name
                && item.version == plugin.version
                && item.tree.eq_ignore_ascii_case(&plugin.tree)
        })
}

fn market_manifest(home: &Path, source: Source, plugin: &PluginEntry) -> Value {
    let path = package_root(home, source, plugin);
    let plugins = vec![json!({
        "name": plugin.name,
        "source": { "source": "local", "path": path.to_string_lossy() },
        "policy": { "installation": "AVAILABLE", "authentication": "ON_USE" },
        "category": "Productivity",
    })];
    json!({ "name": plugin_market_name(source, &plugin.id), "interface": { "displayName": format!("Codex 插件市场 · {}", plugin.display_name) }, "plugins": plugins })
}

fn commit_install(
    home: &Path,
    source: Source,
    plugin: &PluginEntry,
    downloaded: Option<&Path>,
) -> anyhow::Result<Value> {
    let _config_lock = acquire_lock(
        home,
        "config.lock",
        "另一个窗口正在更新插件配置，请稍后重试",
    )?;
    let mut state = read_state(home)?;
    if state
        .plugins
        .get(&install_key(source, &plugin.id))
        .is_some_and(|item| item.name != plugin.name)
    {
        bail!("插件标识对应的名称已变更，已保留原插件，请核对来源后再安装");
    }
    let target = package_root(home, source, plugin);
    let (original_config, config) = updated_config(home, source, plugin)?;
    ensure_directory(home, target.parent().context("插件缓存路径无父目录")?)?;
    let installed = InstalledPlugin {
        source: source.id.to_owned(),
        id: plugin.id.clone(),
        name: plugin.name.clone(),
        version: plugin.version.clone(),
        tree: plugin.tree.clone(),
    };
    let target_exists = match fs::symlink_metadata(&target) {
        Ok(metadata) if metadata.is_dir() && !linked(&metadata) => true,
        Ok(_) => bail!("插件安装位置被文件或符号链接占用，拒绝覆盖"),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
        Err(error) => return Err(error).context("无法检查插件安装位置"),
    };
    if target_exists {
        let same = state
            .plugins
            .get(&install_key(source, &plugin.id))
            .is_some_and(|item| {
                item.version == plugin.version && item.tree.eq_ignore_ascii_case(&plugin.tree)
            });
        if !same && !receipt_matches(home, source, plugin) {
            bail!("同名同版本的插件缓存已存在，拒绝覆盖；请使用新的插件版本");
        }
        validate_payload(&target, plugin)?;
    } else {
        let downloaded = downloaded.context("插件下载目录不存在")?;
        validate_payload(downloaded, plugin)?;
        let receipt_dir = plugin_market_root(home, source, &plugin.id);
        ensure_directory(home, &receipt_dir)?;
        // 先记录已校验下载，配置或状态写失败后可以继续完成，避免覆盖缓存。
        write_json(&receipt_dir.join("ready.json"), &installed)?;
        // 仅移动本次下载目录；从不清除既有版本或用户文件。
        fs::rename(downloaded, &target).context("无法保存已下载的插件")?;
    }
    state
        .plugins
        .insert(install_key(source, &plugin.id), installed);
    let manifest_dir = plugin_market_root(home, source, &plugin.id).join(".agents/plugins");
    ensure_directory(home, &manifest_dir)?;
    publish_install_metadata(
        home,
        &manifest_dir.join("marketplace.json"),
        &serde_json::to_vec_pretty(&market_manifest(home, source, plugin))?,
        &serde_json::to_vec_pretty(&state)?,
        original_config.as_deref(),
        &config,
    )?;
    let item = plugin_payload(
        home,
        source,
        plugin,
        &state,
        &configured_plugin_enabled(home)?,
    );
    Ok(json!({
        "status": "ok", "message": if item["enabled"] == true {
            "插件文件已安装并启用，重启 Codex 后加载。"
        } else {
            "插件文件已更新，已保留停用状态。"
        },
        "plugin": item, "restartRequired": true,
    }))
}

pub async fn install_plugin(home: &Path, source: &str, id: &str) -> anyhow::Result<Value> {
    let source = Source::parse(source)?;
    if !valid_id(id) {
        bail!("插件 id 无效");
    }
    let home = prepare_home(home)?;
    let _lock = acquire_install_lock(&home)?;
    set_status(&home, source, id, true, "fetching", "正在读取插件索引…")?;
    let result = async {
        let (index, _) = load_index(&home, source, false).await?;
        let plugin = index
            .plugins
            .iter()
            .find(|plugin| plugin.id == id)
            .context("插件市场中未找到该插件，请刷新索引")?;
        let state = read_state(&home)?;
        let existing = state
            .plugins
            .get(&install_key(source, &plugin.id))
            .is_some_and(|item| {
                item.version == plugin.version
                    && item.tree.eq_ignore_ascii_case(&plugin.tree)
                    && package_root(&home, source, plugin).is_dir()
            });
        if existing
            || (package_root(&home, source, plugin).is_dir()
                && receipt_matches(&home, source, plugin))
        {
            return commit_install(&home, source, plugin, None);
        }
        // 下载之前先验证当前配置，避免无意义下载或覆盖不可解析配置。
        updated_config(&home, source, plugin)?;
        set_status(&home, source, id, true, "fetching", "正在下载所选插件…")?;
        let downloaded = download_package(&home, source, &index, plugin).await?;
        set_status(&home, source, id, true, "fetching", "正在校验并启用插件…")?;
        commit_install(&home, source, plugin, Some(&downloaded.path))
    }
    .await;
    match &result {
        Ok(_) => {
            if let Err(error) = set_status(
                &home,
                source,
                id,
                false,
                "complete",
                "插件已安装，重启 Codex 后加载。",
            ) {
                log::warn!(
                    "Plugin install completed but progress status could not be saved: {error}"
                );
            }
        }
        Err(error) => {
            let _ = set_status(&home, source, id, false, "failed", &error.to_string());
        }
    }
    result
}

/// 判断市场名是否属于本插件市场的散列命名空间（`codex-plus-plugin-market-<12 位十六进制>`）。
fn owned_market_name(name: &str) -> bool {
    name.strip_prefix(MARKETPLACE_NAME)
        .and_then(|rest| rest.strip_prefix('-'))
        .is_some_and(|hash| hash.len() == 12 && hash.bytes().all(|byte| byte.is_ascii_hexdigit()))
}

/// 只删除安装时创建的命名空间目录：必须是 `allowed_root` 的直接子目录、名称属于本市场，
/// 且从 CODEX_HOME 起的每一层都不是符号链接，避免顺着链接删到市场之外。
fn owned_directory_present(
    home: &Path,
    allowed_root: &Path,
    target: &Path,
) -> anyhow::Result<bool> {
    let name = target
        .file_name()
        .and_then(|name| name.to_str())
        .context("插件目录名称无效")?;
    if target.parent() != Some(allowed_root) || !owned_market_name(name) {
        bail!("插件目录不在插件市场的安装位置内，拒绝删除");
    }
    let relative = target
        .strip_prefix(home)
        .context("插件目录超出 CODEX_HOME，拒绝删除")?;
    let mut current = home.to_path_buf();
    for component in relative.components() {
        if !matches!(component, Component::Normal(_)) {
            bail!("插件目录包含非法目录段，拒绝删除");
        }
        current.push(component);
        match fs::symlink_metadata(&current) {
            Ok(metadata) if metadata.is_dir() && !linked(&metadata) => {}
            Ok(_) => bail!("插件目录被文件或符号链接占用，拒绝删除"),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
            Err(error) => return Err(error).context("无法检查插件目录"),
        }
    }
    Ok(true)
}

fn existing_directory_chain(home: &Path, target: &Path) -> anyhow::Result<bool> {
    let relative = target
        .strip_prefix(home)
        .context("插件目录超出 CODEX_HOME")?;
    let mut current = home.to_path_buf();
    for component in relative.components() {
        if !matches!(component, Component::Normal(_)) {
            bail!("插件目录包含非法目录段");
        }
        current.push(component);
        match fs::symlink_metadata(&current) {
            Ok(metadata) if metadata.is_dir() && !linked(&metadata) => {}
            Ok(_) => bail!("插件目录被文件或符号链接占用，拒绝启停"),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
            Err(error) => return Err(error).context("无法检查插件目录"),
        }
    }
    Ok(true)
}

fn remove_owned_directory(home: &Path, allowed_root: &Path, target: &Path) -> anyhow::Result<bool> {
    if !owned_directory_present(home, allowed_root, target)? {
        return Ok(false);
    }
    // remove_dir_all 不跟随目录内的符号链接，只删除链接本身。
    fs::remove_dir_all(target).context("无法删除插件目录")?;
    Ok(true)
}

/// 生成去掉该插件市场条目与插件启用条目后的配置；无改动时返回 None。
fn config_without_plugin(
    home: &Path,
    source: Source,
    id: &str,
) -> anyhow::Result<(Option<Vec<u8>>, Option<String>)> {
    let original = config_bytes(home)?;
    let Some(bytes) = original.as_deref() else {
        return Ok((None, None));
    };
    let contents = std::str::from_utf8(bytes).context("Codex 配置不是有效 UTF-8")?;
    // 同安装：不透传解析错误里的配置片段。
    let mut document = contents
        .parse::<DocumentMut>()
        .map_err(|_| anyhow::anyhow!("Codex 配置格式错误，请先修复 config.toml"))?;
    let market_name = plugin_market_name(source, id);
    let mut changed = false;
    if let Some(marketplaces) = document
        .get_mut("marketplaces")
        .and_then(Item::as_table_like_mut)
    {
        let expected_source = plugin_market_root(home, source, id);
        if let Some(market) = marketplaces.get(&market_name) {
            let registered = market
                .get("source")
                .and_then(Item::as_str)
                .context("插件市场注册不完整，拒绝删除")?;
            if market.get("source_type").and_then(Item::as_str) != Some("local")
                || Path::new(registered) != expected_source
            {
                bail!("同名插件市场已指向其他位置，拒绝更改或卸载");
            }
        }
        let owned = marketplaces.contains_key(&market_name);
        if owned {
            marketplaces.remove(&market_name);
            changed = true;
        }
        if changed && marketplaces.is_empty() {
            document.remove("marketplaces");
        }
    }
    if let Some(plugins) = document
        .get_mut("plugins")
        .and_then(Item::as_table_like_mut)
    {
        let suffix = format!("@{market_name}");
        let keys = plugins
            .iter()
            .map(|(key, _)| key.to_owned())
            .filter(|key| key.ends_with(&suffix))
            .collect::<Vec<_>>();
        for key in &keys {
            plugins.remove(key);
        }
        if !keys.is_empty() {
            changed = true;
            if plugins.is_empty() {
                document.remove("plugins");
            }
        }
    }
    Ok((original, changed.then(|| document.to_string())))
}

/// 卸载与安装对称，只撤销安装写入的内容：
/// `plugins/cache/<市场名>/`、`.tmp/codex-plus-plugin-market/markets/<市场名>/`、
/// config.toml 中的 `[marketplaces.<市场名>]` 与 `[plugins."<插件>@<市场名>"]`、安装记录和状态文件。
pub fn uninstall_plugin(home: &Path, source: &str, id: &str) -> anyhow::Result<Value> {
    let source = Source::parse(source)?;
    if !valid_id(id) {
        bail!("插件 id 无效");
    }
    let home = prepare_home(home)?;
    let _lock = acquire_lock(&home, "install.lock", "正在安装插件，请等待完成后再卸载")?;
    let _config_lock = acquire_lock(
        &home,
        "config.lock",
        "另一个窗口正在更新插件配置，请稍后重试",
    )?;
    let mut state = read_state(&home)?;
    let market_name = plugin_market_name(source, id);
    let cache_parent = home.join("plugins").join("cache");
    let cache_root = cache_parent.join(&market_name);
    let markets_parent = market_root(&home).join("markets");
    let receipt_root = plugin_market_root(&home, source, id);
    let (original_config, config) = config_without_plugin(&home, source, id)?;
    let recorded = state.plugins.remove(&install_key(source, id)).is_some();
    // 改动任何东西之前先校验两个目录，路径异常时整个卸载不生效。
    let cache_present = owned_directory_present(&home, &cache_parent, &cache_root)?;
    let receipt_present = owned_directory_present(&home, &markets_parent, &receipt_root)?;
    if !recorded && config.is_none() && !cache_present && !receipt_present {
        bail!("该插件未通过插件市场安装，无需卸载");
    }
    // 先撤销配置，Codex 不再加载该插件；配置被其他窗口改过时不删任何文件。
    if let Some(config) = config {
        if config_bytes(&home)?.as_deref() != original_config.as_deref() {
            bail!("Codex 配置已被其他窗口更新，请重试卸载；未覆盖新的配置");
        }
        write_config_if_unchanged(&home, original_config.as_deref(), &config)?;
    }
    remove_owned_directory(&home, &cache_parent, &cache_root)?;
    remove_owned_directory(&home, &markets_parent, &receipt_root)?;
    if recorded {
        write_json(&state_path(&home), &state)?;
    }
    let status = status_path(&home, source, id);
    check_regular_file(&status)?;
    match fs::remove_file(&status) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error).context("无法清除插件安装状态"),
    }
    let plugin = cached_index(&home, source).and_then(|index| {
        index
            .plugins
            .iter()
            .find(|entry| entry.id == id)
            .map(|entry| {
                plugin_payload(
                    &home,
                    source,
                    entry,
                    &state,
                    &configured_plugin_enabled(&home).unwrap_or_default(),
                )
            })
    });
    Ok(json!({
        "status": "ok", "message": "插件已卸载，重启 Codex 后生效。",
        "source": source.id, "id": id, "plugin": plugin, "restartRequired": true,
    }))
}

fn native_install_result() -> Value {
    json!({ "authPolicy": "ON_USE", "appsNeedingAuth": [], "mcpServersNeedingAuth": [] })
}

fn configured_plugin_enabled(home: &Path) -> anyhow::Result<BTreeMap<String, bool>> {
    let bytes = config_bytes(home)?;
    let contents = std::str::from_utf8(bytes.as_deref().unwrap_or_default())
        .context("Codex 配置不是有效 UTF-8")?;
    let document = contents
        .parse::<DocumentMut>()
        .map_err(|_| anyhow::anyhow!("Codex 配置格式错误，请先修复 config.toml"))?;
    Ok(document
        .get("plugins")
        .and_then(Item::as_table)
        .map(|plugins| {
            plugins
                .iter()
                .filter_map(|(name, entry)| {
                    entry
                        .as_table()
                        .and_then(|table| table.get("enabled"))
                        .and_then(Item::as_bool)
                        .map(|enabled| (name.to_owned(), enabled))
                })
                .collect()
        })
        .unwrap_or_default())
}

fn cached_index(home: &Path, source: Source) -> Option<PluginIndex> {
    let path = index_path(home, source);
    check_regular_file(&path).ok()?;
    parse_index(&fs::read(path).ok()?, source).ok()
}

fn installed_fallback(home: &Path, source: Source, installed: &InstalledPlugin) -> PluginEntry {
    let mut plugin = PluginEntry {
        id: installed.id.clone(),
        name: installed.name.clone(),
        display_name: installed.name.clone(),
        description: String::new(),
        version: installed.version.clone(),
        author: String::new(),
        tags: vec![],
        license: String::new(),
        path: String::new(),
        tree: installed.tree.clone(),
        bytes: 0,
        skills: 0,
        requires_auth: false,
    };
    let directory = package_root(home, source, &plugin);
    if !existing_directory_chain(home, &directory).unwrap_or(false) {
        return plugin;
    }
    if let Ok(manifest) = plugin_manifest(&directory) {
        plugin.display_name = manifest
            .pointer("/interface/displayName")
            .and_then(Value::as_str)
            .unwrap_or(&installed.name)
            .to_owned();
        plugin.description = manifest
            .get("description")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        plugin.author = manifest
            .pointer("/author/name")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
    }
    plugin
}

struct DownloadedPackage {
    path: PathBuf,
    _temporary: tempfile::TempDir,
}

fn atomic_write(path: &Path, bytes: &[u8]) -> anyhow::Result<()> {
    super::write_bytes_atomic(path, bytes).map_err(anyhow::Error::msg)
}

fn market_http_client(
    user_agent: &str,
    connect_timeout: Duration,
    timeout: Duration,
) -> anyhow::Result<reqwest::Client> {
    // Reqwest retains standard HTTP(S)/ALL_PROXY handling; Git also retains its configured proxy.
    reqwest::Client::builder()
        .user_agent(user_agent)
        .connect_timeout(connect_timeout)
        .timeout(timeout)
        .build()
        .context("无法建立插件市场连接")
}

pub fn set_plugin_enabled(
    home: &Path,
    source: &str,
    id: &str,
    enabled: bool,
) -> anyhow::Result<Value> {
    let source = Source::parse(source)?;
    if !valid_id(id) {
        bail!("插件 id 无效");
    }
    let home = prepare_home(home)?;
    let _install_lock = acquire_install_lock(&home)?;
    let _config_lock = acquire_lock(
        &home,
        "config.lock",
        "另一个窗口正在更新插件配置，请稍后重试",
    )?;
    let state = read_state(&home)?;
    let installed = state
        .plugins
        .get(&install_key(source, id))
        .context("该插件尚未通过插件市场安装")?;
    let cache_parent = home.join("plugins").join("cache");
    let cache_market = cache_parent.join(plugin_market_name(source, id));
    if !owned_directory_present(&home, &cache_parent, &cache_market)? {
        bail!("插件文件缺失，请重新安装");
    }
    let installed_path = cache_market.join(&installed.name).join(&installed.version);
    // Check name/version too, before installed_fallback reads any manifest.
    if !existing_directory_chain(&home, &installed_path)? {
        bail!("插件文件缺失，请重新安装");
    }
    let plugin = installed_fallback(&home, source, installed);
    // A broken skill manifest should not trap the user with an enabled plugin.
    if enabled {
        validate_payload(&installed_path, &plugin)?;
    }
    let (original, config) = updated_config(&home, source, &plugin)?;
    let mut document = config
        .parse::<DocumentMut>()
        .map_err(|_| anyhow::anyhow!("Codex 配置格式错误，请先修复 config.toml"))?;
    let key = format!("{}@{}", plugin.name, plugin_market_name(source, id));
    document["plugins"][&key]["enabled"] = toml_edit::value(enabled);
    write_config_if_unchanged(&home, original.as_deref(), &document.to_string())?;
    Ok(json!({
        "status": "ok", "source": source.id, "id": id, "enabled": enabled,
        "message": if enabled { "插件已启用，新建聊天或重启 ChatGPT 后生效。" } else { "插件已停用，新建聊天或重启 ChatGPT 后生效。" },
        "restartRequired": true,
        "plugin": plugin_payload(&home, source, &plugin, &state, &configured_plugin_enabled(&home)?),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn entry() -> PluginEntry {
        PluginEntry {
            id: "plugin_test".into(),
            name: "sample".into(),
            display_name: "Sample".into(),
            description: "sample plugin".into(),
            version: "1.0.0".into(),
            author: "Test".into(),
            tags: vec![],
            license: "MIT".into(),
            path: "plugins/sample".into(),
            tree: "a".repeat(40),
            bytes: 128,
            skills: 1,
            requires_auth: false,
        }
    }

    fn index(plugin: PluginEntry) -> PluginIndex {
        PluginIndex {
            schema_version: 1,
            repository: Source::parse("public").unwrap().repository.into(),
            revision: "b".repeat(40),
            updated_at: "2026-10-08".into(),
            plugins: vec![plugin],
        }
    }

    fn write_payload(path: &Path, plugin: &PluginEntry) {
        fs::create_dir_all(path.join(".codex-plugin")).unwrap();
        fs::write(
            path.join(".codex-plugin/plugin.json"),
            serde_json::to_vec(
                &json!({ "name": plugin.name, "version": plugin.version, "skills": "./skills/" }),
            )
            .unwrap(),
        )
        .unwrap();
        fs::create_dir_all(path.join("skills/sample")).unwrap();
        fs::write(
            path.join("skills/sample/SKILL.md"),
            "---\nname: sample\ndescription: test\n---\nTest skill\n",
        )
        .unwrap();
    }

    #[test]
    fn index_rejects_traversal_repository_mismatch_and_duplicate_ids() {
        let source = Source::parse("public").unwrap();
        let mut manifest = index(entry());
        assert!(parse_index(&serde_json::to_vec(&manifest).unwrap(), source).is_ok());
        for path in [
            "plugins/../secrets",
            "plugins/../../auth.json",
            "plugins\\sample",
            "/plugins/sample",
            "plugins/[sample]",
        ] {
            manifest.plugins[0].path = path.into();
            assert!(
                parse_index(&serde_json::to_vec(&manifest).unwrap(), source).is_err(),
                "{path}"
            );
        }
        manifest.plugins[0] = entry();
        manifest.repository = "somebody/else".into();
        assert!(parse_index(&serde_json::to_vec(&manifest).unwrap(), source).is_err());
        manifest.repository = source.repository.into();
        manifest.plugins.push(entry());
        assert!(parse_index(&serde_json::to_vec(&manifest).unwrap(), source).is_err());
    }

    #[tokio::test]
    async fn listing_cached_index_does_not_create_or_download_packages() {
        let temp = tempfile::tempdir().unwrap();
        let home = prepare_home(temp.path()).unwrap();
        let source = Source::parse("public").unwrap();
        fs::write(
            index_path(&home, source),
            serde_json::to_vec(&index(entry())).unwrap(),
        )
        .unwrap();
        let payload = list_plugins(&home, "public", false).await.unwrap();
        assert_eq!(payload["total"], 1);
        assert_eq!(payload["cached"], true);
        assert_eq!(payload["plugins"][0]["installed"], false);
        assert!(!home.join("plugins").exists());
        assert!(!market_root(&home).join("downloads").exists());
    }

    #[test]
    fn install_preserves_other_config_and_only_installs_selected_package() {
        let temp = tempfile::tempdir().unwrap();
        let home = prepare_home(temp.path()).unwrap();
        let original = "# Keep this comment\nmodel = \"original-model\"\n\n[model_providers.relay]\nbase_url = \"https://example.test/v1\"\n\n[plugins.\"other@existing-market\"]\nenabled = false\n";
        fs::write(home.join("config.toml"), original).unwrap();
        let source = Source::parse("public").unwrap();
        let plugin = entry();
        let download = home.join(".tmp/downloaded");
        write_payload(&download, &plugin);
        let untouched = home.join(".tmp/other-plugin");
        fs::create_dir_all(&untouched).unwrap();
        fs::write(untouched.join("keep.txt"), "kept").unwrap();
        let payload = commit_install(&home, source, &plugin, Some(&download)).unwrap();
        assert_eq!(payload["plugin"]["installed"], true);
        assert!(package_root(&home, source, &plugin)
            .join("skills/sample/SKILL.md")
            .is_file());
        assert!(untouched.join("keep.txt").is_file());
        let config = fs::read_to_string(home.join("config.toml")).unwrap();
        assert!(config.contains("# Keep this comment"));
        let document = config.parse::<DocumentMut>().unwrap();
        assert_eq!(document["model"].as_str(), Some("original-model"));
        assert_eq!(
            document["plugins"]["other@existing-market"]["enabled"].as_bool(),
            Some(false)
        );
        let plugin_key = format!("sample@{}", plugin_market_name(source, &plugin.id));
        assert_eq!(
            document["plugins"][&plugin_key]["enabled"].as_bool(),
            Some(true)
        );
        assert!(commit_install(&home, source, &plugin, None).is_ok());
        assert_eq!(read_state(&home).unwrap().plugins.len(), 1);
    }

    #[test]
    fn uninstall_after_install_restores_files_config_and_records() {
        // #2701：卸载要把安装写入的缓存、市场目录、配置条目与记录全部撤销，其他内容原样保留。
        let temp = tempfile::tempdir().unwrap();
        let home = prepare_home(temp.path()).unwrap();
        let original = "# Keep this comment\nmodel = \"original-model\"\n\n[model_providers.relay]\nbase_url = \"https://example.test/v1\"\n\n[marketplaces.user-market]\nsource_type = \"local\"\nsource = \"/somewhere/user-market\"\n\n[plugins.\"other@existing-market\"]\nenabled = false\n";
        fs::write(home.join("config.toml"), original).unwrap();
        let source = Source::parse("public").unwrap();
        let plugin = entry();
        fs::write(
            index_path(&home, source),
            serde_json::to_vec(&index(plugin.clone())).unwrap(),
        )
        .unwrap();
        // 安装前已存在的其他插件缓存与市场目录不能被卸载波及。
        let other_cache = home.join("plugins/cache/existing-market/other/1.0.0");
        fs::create_dir_all(&other_cache).unwrap();
        fs::write(other_cache.join("keep.txt"), "kept").unwrap();
        let other_market = market_root(&home).join("markets/user-market");
        fs::create_dir_all(&other_market).unwrap();
        fs::write(other_market.join("keep.txt"), "kept").unwrap();

        let download = home.join(".tmp/downloaded");
        write_payload(&download, &plugin);
        commit_install(&home, source, &plugin, Some(&download)).unwrap();
        set_status(&home, source, &plugin.id, false, "complete", "done").unwrap();
        let market_name = plugin_market_name(source, &plugin.id);
        assert!(package_root(&home, source, &plugin).is_dir());
        assert!(plugin_market_root(&home, source, &plugin.id).is_dir());
        assert!(fs::read_to_string(home.join("config.toml"))
            .unwrap()
            .contains(&market_name));

        let payload = uninstall_plugin(&home, "public", &plugin.id).unwrap();
        assert_eq!(payload["status"], "ok");
        assert_eq!(payload["plugin"]["installed"], false);
        assert_eq!(payload["plugin"]["installedVersion"], "");
        assert_eq!(
            fs::read_to_string(home.join("config.toml")).unwrap(),
            original
        );
        assert!(!home.join("plugins/cache").join(&market_name).exists());
        assert!(!plugin_market_root(&home, source, &plugin.id).exists());
        assert!(read_state(&home).unwrap().plugins.is_empty());
        assert!(!status_path(&home, source, &plugin.id).exists());
        assert_eq!(
            install_status(&home, "public", &plugin.id).unwrap()["stage"],
            "failed"
        );
        assert!(other_cache.join("keep.txt").is_file());
        assert!(other_market.join("keep.txt").is_file());
        let listed = plugin_payload(
            &home,
            source,
            &plugin,
            &read_state(&home).unwrap(),
            &configured_plugin_enabled(&home).unwrap(),
        );
        assert_eq!(listed["installed"], false);
        // 已卸载后再次卸载要明确报错，不碰任何文件。
        assert!(uninstall_plugin(&home, "public", &plugin.id).is_err());
        assert_eq!(
            fs::read_to_string(home.join("config.toml")).unwrap(),
            original
        );
        // 卸载后可以重新安装。
        let download = home.join(".tmp/reinstall");
        write_payload(&download, &plugin);
        commit_install(&home, source, &plugin, Some(&download)).unwrap();
        assert!(package_root(&home, source, &plugin).is_dir());
    }

    #[test]
    fn uninstall_without_prior_config_drops_created_tables_and_keeps_other_variant() {
        let temp = tempfile::tempdir().unwrap();
        let home = prepare_home(temp.path()).unwrap();
        let source = Source::parse("public").unwrap();
        let first = entry();
        let mut second = first.clone();
        second.id = "plugin_second".into();
        second.tree = "c".repeat(40);
        let first_download = home.join(".tmp/first");
        let second_download = home.join(".tmp/second");
        write_payload(&first_download, &first);
        write_payload(&second_download, &second);
        commit_install(&home, source, &first, Some(&first_download)).unwrap();
        commit_install(&home, source, &second, Some(&second_download)).unwrap();

        uninstall_plugin(&home, "public", &second.id).unwrap();
        assert!(package_root(&home, source, &first).is_dir());
        assert!(!package_root(&home, source, &second).exists());
        let document = fs::read_to_string(home.join("config.toml"))
            .unwrap()
            .parse::<DocumentMut>()
            .unwrap();
        assert_eq!(document["marketplaces"].as_table().unwrap().len(), 1);
        assert_eq!(document["plugins"].as_table().unwrap().len(), 1);
        let first_key = format!("sample@{}", plugin_market_name(source, &first.id));
        assert_eq!(
            document["plugins"][&first_key]["enabled"].as_bool(),
            Some(true)
        );
        let state = read_state(&home).unwrap();
        assert_eq!(state.plugins.len(), 1);
        assert!(state.plugins.contains_key(&install_key(source, &first.id)));

        uninstall_plugin(&home, "public", &first.id).unwrap();
        let config = fs::read_to_string(home.join("config.toml")).unwrap();
        assert!(!config.contains("marketplaces"));
        assert!(!config.contains("plugins"));
        assert!(fs::read_dir(home.join("plugins/cache"))
            .unwrap()
            .next()
            .is_none());
    }

    #[test]
    fn uninstall_refuses_unowned_paths_and_rejects_invalid_ids() {
        let temp = tempfile::tempdir().unwrap();
        let home = prepare_home(temp.path()).unwrap();
        assert!(uninstall_plugin(&home, "public", "../../auth.json").is_err());
        assert!(uninstall_plugin(&home, "elsewhere", "plugin_test").is_err());
        assert!(uninstall_plugin(&home, "public", "plugin_test").is_err());
        assert!(owned_market_name("codex-plus-plugin-market-0123456789ab"));
        assert!(!owned_market_name("codex-plus-plugin-market"));
        assert!(!owned_market_name(
            "codex-plus-plugin-market-0123456789ab-extra"
        ));
        assert!(!owned_market_name("existing-market"));
        let cache = home.join("plugins/cache");
        let foreign = cache.join("existing-market");
        fs::create_dir_all(&foreign).unwrap();
        assert!(remove_owned_directory(&home, &cache, &foreign).is_err());
        let nested = cache.join("codex-plus-plugin-market-0123456789ab");
        assert!(remove_owned_directory(&home, &home, &nested).is_err());
        assert!(foreign.is_dir());
    }

    #[cfg(unix)]
    #[test]
    fn uninstall_does_not_follow_symlinked_plugin_directories() {
        use std::os::unix::fs::symlink;
        let temp = tempfile::tempdir().unwrap();
        let home = prepare_home(temp.path().join("home").as_path()).unwrap();
        let outside = temp.path().join("outside");
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("keep.txt"), "kept").unwrap();
        let source = Source::parse("public").unwrap();
        let plugin = entry();
        let download = home.join(".tmp/downloaded");
        write_payload(&download, &plugin);
        commit_install(&home, source, &plugin, Some(&download)).unwrap();
        let config = fs::read_to_string(home.join("config.toml")).unwrap();
        // 安装后缓存目录被替换成指向外部的链接：卸载必须整体拒绝，不跟随删除，也不先改配置。
        let cache_root = home
            .join("plugins/cache")
            .join(plugin_market_name(source, &plugin.id));
        fs::rename(&cache_root, temp.path().join("moved")).unwrap();
        symlink(&outside, &cache_root).unwrap();
        assert!(uninstall_plugin(&home, "public", &plugin.id).is_err());
        assert!(outside.join("keep.txt").is_file());
        assert_eq!(
            fs::read_to_string(home.join("config.toml")).unwrap(),
            config
        );
        assert_eq!(read_state(&home).unwrap().plugins.len(), 1);
        assert!(plugin_market_root(&home, source, &plugin.id).is_dir());
    }

    #[test]
    fn failed_payload_does_not_mark_plugin_installed_or_change_config() {
        let temp = tempfile::tempdir().unwrap();
        let home = prepare_home(temp.path()).unwrap();
        fs::write(home.join("config.toml"), "model = \"original\"\n").unwrap();
        let plugin = entry();
        let download = home.join(".tmp/downloaded");
        write_payload(&download, &plugin);
        fs::write(download.join(".env"), "SECRET=dummy").unwrap();
        assert!(commit_install(
            &home,
            Source::parse("public").unwrap(),
            &plugin,
            Some(&download)
        )
        .is_err());
        let source = Source::parse("public").unwrap();
        assert_eq!(
            plugin_payload(
                &home,
                source,
                &plugin,
                &read_state(&home).unwrap(),
                &configured_plugin_enabled(&home).unwrap()
            )["installed"],
            false
        );
        assert_eq!(
            fs::read_to_string(home.join("config.toml")).unwrap(),
            "model = \"original\"\n"
        );
        assert!(!package_root(&home, source, &plugin).exists());
    }

    #[test]
    fn invalid_toml_error_does_not_echo_credentials() {
        let temp = tempfile::tempdir().unwrap();
        let home = prepare_home(temp.path()).unwrap();
        fs::write(
            home.join("config.toml"),
            "api_key = \"private-test-value\"\nbroken = [\n",
        )
        .unwrap();
        let error = updated_config(&home, Source::parse("public").unwrap(), &entry())
            .unwrap_err()
            .to_string();
        assert!(!error.contains("private-test-value"));
    }

    #[cfg(unix)]
    #[test]
    fn payload_rejects_symlinks_and_preserves_executable_permissions() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let temp = tempfile::tempdir().unwrap();
        let home = prepare_home(temp.path()).unwrap();
        let plugin = entry();
        let download = home.join(".tmp/downloaded");
        write_payload(&download, &plugin);
        symlink("/tmp", download.join("outside")).unwrap();
        assert!(validate_payload(&download, &plugin).is_err());
        // 链接包与可执行包分别使用独立下载目录，不删除用户文件。
        let executable = home.join(".tmp/executable");
        write_payload(&executable, &plugin);
        fs::write(executable.join("run.sh"), "#!/bin/sh\nexit 0\n").unwrap();
        fs::set_permissions(executable.join("run.sh"), fs::Permissions::from_mode(0o755)).unwrap();
        commit_install(
            &home,
            Source::parse("public").unwrap(),
            &plugin,
            Some(&executable),
        )
        .unwrap();
        assert_eq!(
            fs::metadata(
                package_root(&home, Source::parse("public").unwrap(), &plugin).join("run.sh")
            )
            .unwrap()
            .permissions()
            .mode()
                & 0o777,
            0o755
        );
    }

    #[test]
    fn simultaneous_installs_are_locked_and_stale_status_is_detected() {
        let temp = tempfile::tempdir().unwrap();
        let home = prepare_home(temp.path()).unwrap();
        let source = Source::parse("public").unwrap();
        let lock = acquire_install_lock(&home).unwrap();
        assert!(acquire_install_lock(&home).is_err());
        set_status(
            &home,
            source,
            "plugin_test",
            true,
            "fetching",
            "downloading",
        )
        .unwrap();
        assert_eq!(
            install_status(&home, "public", "plugin_test").unwrap()["busy"],
            true
        );
        drop(lock);
        let status = install_status(&home, "public", "plugin_test").unwrap();
        assert_eq!(status["busy"], false);
        assert_eq!(status["stage"], "failed");
    }

    #[test]
    fn same_name_variants_keep_separate_marketplaces_and_install_records() {
        let temp = tempfile::tempdir().unwrap();
        let home = prepare_home(temp.path()).unwrap();
        let source = Source::parse("public").unwrap();
        let first = entry();
        let mut second = first.clone();
        second.id = "plugin_second".into();
        second.tree = "c".repeat(40);
        let first_download = home.join(".tmp/first");
        let second_download = home.join(".tmp/second");
        write_payload(&first_download, &first);
        write_payload(&second_download, &second);
        commit_install(&home, source, &first, Some(&first_download)).unwrap();
        commit_install(&home, source, &second, Some(&second_download)).unwrap();
        assert_ne!(
            package_root(&home, source, &first),
            package_root(&home, source, &second)
        );
        assert_eq!(read_state(&home).unwrap().plugins.len(), 2);
        let document = fs::read_to_string(home.join("config.toml"))
            .unwrap()
            .parse::<DocumentMut>()
            .unwrap();
        assert_eq!(document["plugins"].as_table().unwrap().len(), 2);
        assert_eq!(document["marketplaces"].as_table().unwrap().len(), 2);
    }

    #[test]
    fn enabling_a_plugin_preserves_mcp_servers_and_other_user_tables() {
        // #353：切换插件启用状态时只应增改 marketplaces/plugins，用户手写的
        // mcp_servers、skills 等表必须原样保留。
        let temp = tempfile::tempdir().unwrap();
        let home = prepare_home(temp.path()).unwrap();
        let source = Source::parse("public").unwrap();
        let plugin = entry();
        let original = r#"model = "qwen3-coder"

[mcp_servers.memory]
command = "npx"
args = ["-y", "@modelcontextprotocol/server-memory"]

[skills.custom]
enabled = true
"#;
        fs::write(home.join("config.toml"), original).unwrap();

        let (_, updated) = updated_config(&home, source, &plugin).unwrap();
        let document = updated.parse::<DocumentMut>().unwrap();
        assert_eq!(
            document["mcp_servers"]["memory"]["command"].as_str(),
            Some("npx")
        );
        assert_eq!(
            document["mcp_servers"]["memory"]["args"]
                .as_array()
                .map(|values| values.len()),
            Some(2)
        );
        assert_eq!(
            document["skills"]["custom"]["enabled"].as_bool(),
            Some(true)
        );
        assert_eq!(document["model"].as_str(), Some("qwen3-coder"));
    }

    #[test]
    fn changed_config_is_not_overwritten_and_ready_cache_can_resume() {
        let temp = tempfile::tempdir().unwrap();
        let home = prepare_home(temp.path()).unwrap();
        let source = Source::parse("public").unwrap();
        let plugin = entry();
        fs::write(home.join("config.toml"), "model = \"first\"\n").unwrap();
        let (original, updated) = updated_config(&home, source, &plugin).unwrap();
        fs::write(home.join("config.toml"), "model = \"newer\"\n").unwrap();
        assert!(write_config_if_unchanged(&home, original.as_deref(), &updated).is_err());
        assert_eq!(
            fs::read_to_string(home.join("config.toml")).unwrap(),
            "model = \"newer\"\n"
        );
        let download = home.join(".tmp/downloaded");
        write_payload(&download, &plugin);
        commit_install(&home, source, &plugin, Some(&download)).unwrap();
        // 模拟已完成缓存/配置但尚未提交安装记录，可从 ready receipt 恢复。
        write_json(&state_path(&home), &InstalledState::default()).unwrap();
        assert!(commit_install(&home, source, &plugin, None).is_ok());
        assert_eq!(read_state(&home).unwrap().plugins.len(), 1);
    }

    #[test]
    fn git_tree_rejects_symlinks_submodules_and_credential_paths_before_checkout() {
        let hash = "a".repeat(40);
        assert!(
            validate_git_files(format!("100755 blob {hash}\tscripts/run.sh\0").as_bytes()).is_ok()
        );
        for record in [
            format!("120000 blob {hash}\tout\0"),
            format!("160000 commit {hash}\tsubmodule\0"),
            format!("100644 blob {hash}\t.env\0"),
            format!("100644 blob {hash}\t../auth.json\0"),
        ] {
            assert!(validate_git_files(record.as_bytes()).is_err());
        }
    }

    #[test]
    fn install_status_is_kept_separately_for_each_plugin() {
        let temp = tempfile::tempdir().unwrap();
        let home = prepare_home(temp.path()).unwrap();
        let source = Source::parse("public").unwrap();
        set_status(&home, source, "plugin_first", false, "complete", "done").unwrap();
        let _lock = acquire_install_lock(&home).unwrap();
        set_status(
            &home,
            source,
            "plugin_second",
            true,
            "fetching",
            "downloading",
        )
        .unwrap();
        assert_eq!(
            install_status(&home, "public", "plugin_first").unwrap()["stage"],
            "complete"
        );
        assert_eq!(
            install_status(&home, "public", "plugin_second").unwrap()["busy"],
            true
        );
        assert_eq!(
            install_status(&home, "public", "plugin_missing").unwrap()["stage"],
            "failed"
        );
    }

    #[test]
    fn marketplace_toggle_reads_and_preserves_real_config_state() {
        let temp = tempfile::tempdir().unwrap();
        let home = prepare_home(temp.path()).unwrap();
        let source = Source::parse("public").unwrap();
        let plugin = entry();
        let original = r#"# preserved
model = "my-model"
[mcp_servers.other]
command = "kept"
[plugins."other@manual"]
enabled = false
"#;
        fs::write(home.join("config.toml"), original).unwrap();
        let download = home.join(".tmp/downloaded");
        write_payload(&download, &plugin);
        commit_install(&home, source, &plugin, Some(&download)).unwrap();
        let result = set_plugin_enabled(&home, "public", &plugin.id, false).unwrap();
        assert_eq!(result["plugin"]["enabled"], false);
        assert_eq!(result["plugin"]["managed"], true);
        let config = fs::read_to_string(home.join("config.toml")).unwrap();
        let doc = config.parse::<DocumentMut>().unwrap();
        assert!(config.contains("# preserved"));
        assert_eq!(doc["model"].as_str(), Some("my-model"));
        assert_eq!(
            doc["mcp_servers"]["other"]["command"].as_str(),
            Some("kept")
        );
        assert_eq!(
            doc["plugins"]["other@manual"]["enabled"].as_bool(),
            Some(false)
        );
        let result = set_plugin_enabled(&home, "public", &plugin.id, true).unwrap();
        assert_eq!(result["plugin"]["enabled"], true);
        assert!(set_plugin_enabled(&home, "public", "not_installed", true).is_err());
    }

    #[tokio::test]
    async fn marketplace_listing_retains_removed_entries_and_real_disabled_state() {
        let temp = tempfile::tempdir().unwrap();
        let home = prepare_home(temp.path()).unwrap();
        let source = Source::parse("public").unwrap();
        let plugin = entry();
        let download = home.join(".tmp/downloaded");
        write_payload(&download, &plugin);
        commit_install(&home, source, &plugin, Some(&download)).unwrap();
        set_plugin_enabled(&home, "public", &plugin.id, false).unwrap();
        let mut index = index(plugin.clone());
        index.plugins.clear();
        fs::write(
            index_path(&home, source),
            serde_json::to_vec(&index).unwrap(),
        )
        .unwrap();
        let listed = list_plugins(&home, "public", false).await.unwrap();
        assert_eq!(listed["total"], 1);
        assert_eq!(listed["plugins"][0]["id"], plugin.id);
        assert_eq!(listed["plugins"][0]["installed"], true);
        assert_eq!(listed["plugins"][0]["enabled"], false);
        assert_eq!(listed["plugins"][0]["installable"], false);
        assert_eq!(listed["codexHome"], home.to_string_lossy().as_ref());
        uninstall_plugin(&home, "public", &plugin.id).unwrap();
        assert_eq!(
            list_plugins(&home, "public", false).await.unwrap()["total"],
            0
        );
    }

    #[test]
    fn marketplace_foreign_same_suffix_source_blocks_uninstall_and_toggle() {
        let temp = tempfile::tempdir().unwrap();
        let home = prepare_home(temp.path()).unwrap();
        let source = Source::parse("public").unwrap();
        let plugin = entry();
        let download = home.join(".tmp/downloaded");
        write_payload(&download, &plugin);
        commit_install(&home, source, &plugin, Some(&download)).unwrap();
        let path = home.join("config.toml");
        let mut doc = fs::read_to_string(&path)
            .unwrap()
            .parse::<DocumentMut>()
            .unwrap();
        let market = plugin_market_name(source, &plugin.id);
        let foreign = temp.path().join("foreign").join(&market);
        doc["marketplaces"][&market]["source"] =
            toml_edit::value(foreign.to_string_lossy().as_ref());
        let before = doc.to_string();
        fs::write(&path, &before).unwrap();
        assert!(uninstall_plugin(&home, "public", &plugin.id).is_err());
        assert!(set_plugin_enabled(&home, "public", &plugin.id, false).is_err());
        assert_eq!(fs::read_to_string(path).unwrap(), before);
        assert!(package_root(&home, source, &plugin).is_dir());
        assert!(read_state(&home)
            .unwrap()
            .plugins
            .contains_key(&install_key(source, &plugin.id)));
    }

    #[test]
    fn marketplace_missing_config_snapshot_is_still_compare_and_swap() {
        let temp = tempfile::tempdir().unwrap();
        let home = prepare_home(temp.path()).unwrap();
        let (original, changed) =
            updated_config(&home, Source::parse("public").unwrap(), &entry()).unwrap();
        assert!(original.is_none());
        let concurrent = "model = \"changed-elsewhere\"\n";
        fs::write(home.join("config.toml"), concurrent).unwrap();
        assert!(write_config_if_unchanged(&home, original.as_deref(), &changed).is_err());
        assert_eq!(
            fs::read_to_string(home.join("config.toml")).unwrap(),
            concurrent
        );
    }

    #[test]
    fn marketplace_failed_update_restores_manifest_and_state_without_undoing_foreign_config() {
        let temp = tempfile::tempdir().unwrap();
        let home = prepare_home(temp.path()).unwrap();
        let source = Source::parse("public").unwrap();
        let plugin = entry();
        let download = home.join(".tmp/downloaded");
        write_payload(&download, &plugin);
        commit_install(&home, source, &plugin, Some(&download)).unwrap();
        let manifest_path =
            plugin_market_root(&home, source, &plugin.id).join(".agents/plugins/marketplace.json");
        let manifest_before = fs::read(&manifest_path).unwrap();
        let state_before = fs::read(state_path(&home)).unwrap();
        let original_config = config_bytes(&home).unwrap();
        let concurrent = "model = \"concurrent-config\"\n";
        fs::write(home.join("config.toml"), concurrent).unwrap();
        let result = publish_install_metadata(
            &home,
            &manifest_path,
            b"new manifest",
            b"new state",
            original_config.as_deref(),
            "model = \"candidate\"\n",
        );
        assert!(result.is_err());
        assert_eq!(fs::read(&manifest_path).unwrap(), manifest_before);
        assert_eq!(fs::read(state_path(&home)).unwrap(), state_before);
        assert_eq!(
            fs::read_to_string(home.join("config.toml")).unwrap(),
            concurrent
        );
    }

    #[test]
    fn marketplace_rollback_preserves_later_manager_metadata() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("manifest.json");
        fs::write(&path, "later manager").unwrap();
        restore_metadata_if_unchanged(&path, Some(b"old"), b"candidate").unwrap();
        assert_eq!(fs::read_to_string(path).unwrap(), "later manager");
    }

    #[cfg(unix)]
    #[test]
    fn marketplace_toggle_rejects_linked_cache_name_and_version_ancestors() {
        use std::os::unix::fs::symlink;
        for depth in 0..3 {
            let temp = tempfile::tempdir().unwrap();
            let home = prepare_home(temp.path()).unwrap();
            let source = Source::parse("public").unwrap();
            let plugin = entry();
            let download = home.join(".tmp/downloaded");
            write_payload(&download, &plugin);
            commit_install(&home, source, &plugin, Some(&download)).unwrap();
            let mut linked = home
                .join("plugins/cache")
                .join(plugin_market_name(source, &plugin.id));
            if depth >= 1 {
                linked.push(&plugin.name);
            }
            if depth >= 2 {
                linked.push(&plugin.version);
            }
            let outside = tempfile::tempdir().unwrap();
            let moved = outside.path().join("moved");
            fs::rename(&linked, &moved).unwrap();
            symlink(&moved, &linked).unwrap();
            let before = fs::read(home.join("config.toml")).unwrap();
            assert!(
                set_plugin_enabled(&home, "public", &plugin.id, true).is_err(),
                "depth {depth}"
            );
            assert_eq!(fs::read(home.join("config.toml")).unwrap(), before);
            assert!(moved.is_dir());
        }
    }

    #[test]
    fn marketplace_update_preserves_disabled_state_and_local_skill_files() {
        let temp = tempfile::tempdir().unwrap();
        let home = prepare_home(temp.path()).unwrap();
        let source = Source::parse("public").unwrap();
        let plugin = entry();
        let download = home.join(".tmp/downloaded");
        write_payload(&download, &plugin);
        commit_install(&home, source, &plugin, Some(&download)).unwrap();
        set_plugin_enabled(&home, "public", &plugin.id, false).unwrap();
        let old_skill = package_root(&home, source, &plugin).join("skills/sample/SKILL.md");
        fs::write(&old_skill, "local edits").unwrap();
        let newer = PluginEntry {
            version: "2.0.0".into(),
            tree: "f".repeat(40),
            ..plugin
        };
        write_payload(&download, &newer);
        let result = commit_install(&home, source, &newer, Some(&download)).unwrap();
        assert_eq!(result["plugin"]["installedVersion"], "2.0.0");
        assert_eq!(result["plugin"]["enabled"], false);
        assert_eq!(result["plugin"]["installedSkills"], json!(["sample"]));
        assert_eq!(fs::read_to_string(old_skill).unwrap(), "local edits");
        let renamed = PluginEntry {
            name: "other".into(),
            ..newer
        };
        let snapshot =
            catalog_snapshot(&home, source, Ok((index(renamed.clone()), false))).unwrap();
        assert_eq!(snapshot["plugins"][0]["name"], "sample");
        assert_eq!(snapshot["plugins"][0]["installable"], false);
        assert!(commit_install(&home, source, &renamed, None).is_err());
    }

    #[test]
    fn marketplace_offline_uses_only_verified_cache_or_local_receipts_for_that_source() {
        let temp = tempfile::tempdir().unwrap();
        let home = prepare_home(temp.path()).unwrap();
        let source = Source::parse("public").unwrap();
        let plugin = entry();
        let download = home.join(".tmp/downloaded");
        write_payload(&download, &plugin);
        commit_install(&home, source, &plugin, Some(&download)).unwrap();
        let offline = |source| catalog_snapshot(&home, source, Err(anyhow::anyhow!("offline")));
        assert!(offline(Source::parse("full").unwrap()).is_err());
        fs::write(index_path(&home, source), b"broken").unwrap();
        let local = offline(source).unwrap();
        assert_eq!(local["plugins"][0]["installable"], false);
        assert_eq!(local["plugins"][0]["installedSkills"], json!(["sample"]));
        fs::write(
            index_path(&home, source),
            serde_json::to_vec(&index(plugin)).unwrap(),
        )
        .unwrap();
        let cached = offline(source).unwrap();
        assert_eq!(cached["cached"], true);
        assert!(cached["warnings"][0].is_string());
        assert_eq!(cached["plugins"][0]["installable"], true);
    }

    #[test]
    fn marketplace_validates_skill_roots_before_install_and_allows_disabling_broken_packages() {
        let temp = tempfile::tempdir().unwrap();
        let home = prepare_home(temp.path()).unwrap();
        let source = Source::parse("public").unwrap();
        let plugin = entry();
        let download = home.join(".tmp/downloaded");
        write_payload(&download, &plugin);
        let names =
            skill_names(&download, &json!({"skills":["./skills/","skills/sample"]})).unwrap();
        assert_eq!(names.into_iter().collect::<Vec<_>>(), vec!["sample"]);
        for invalid in [
            json!("../other"),
            json!("C:/other"),
            json!("/tmp"),
            json!(["./skills", 3]),
        ] {
            assert!(skill_names(&download, &json!({"skills":invalid})).is_err());
        }
        commit_install(&home, source, &plugin, Some(&download)).unwrap();
        let manifest = package_root(&home, source, &plugin).join(".codex-plugin/plugin.json");
        write_json(
            &manifest,
            &json!({"name":plugin.name,"version":plugin.version,"skills":"../other"}),
        )
        .unwrap();
        set_plugin_enabled(&home, source.id, &plugin.id, false).unwrap();
        assert!(set_plugin_enabled(&home, source.id, &plugin.id, true).is_err());
    }

    #[test]
    fn marketplace_toggle_missing_version_does_not_recreate_package_directories() {
        let temp = tempfile::tempdir().unwrap();
        let home = prepare_home(temp.path()).unwrap();
        let source = Source::parse("public").unwrap();
        let plugin = entry();
        let download = home.join(".tmp/downloaded");
        write_payload(&download, &plugin);
        commit_install(&home, source, &plugin, Some(&download)).unwrap();
        let package = package_root(&home, source, &plugin);
        fs::rename(&package, home.join("moved-version")).unwrap();
        let before = fs::read(home.join("config.toml")).unwrap();
        assert!(set_plugin_enabled(&home, "public", &plugin.id, true).is_err());
        assert!(!package.exists());
        assert_eq!(fs::read(home.join("config.toml")).unwrap(), before);
    }
}
