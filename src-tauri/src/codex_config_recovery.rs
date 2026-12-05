//! Explicit recovery for invalid desktop configuration, separate from normal writes.
//! Parser diagnostics deliberately exclude source lines, which may contain credentials.
use super::*;

const LAST_GOOD_NAME: &str = "config.toml.gaoge-last-good";

fn required_paths() -> Vec<PathBuf> {
    let mut paths = vec![codex_config_path()];
    let runtime = codex_fuel_runtime_config_path();
    if codex_path_identity(&paths[0]) != codex_path_identity(&runtime) {
        paths.push(runtime);
    }
    paths
}

fn reject_symlink(path: &Path) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_symlink() => {
            Err(format!("配置恢复不支持符号链接：{}", path.display()))
        }
        Ok(metadata) if !metadata.is_file() => {
            Err(format!("配置路径不是普通文件：{}", path.display()))
        }
        Ok(_) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("读取配置文件状态失败 {}：{error}", path.display())),
    }
}

fn read_optional(path: &Path) -> Result<Option<Vec<u8>>, String> {
    reject_symlink(path)?;
    match fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("读取配置失败 {}：{error}", path.display())),
    }
}

fn fingerprint(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn valid_text(bytes: &[u8]) -> Option<&str> {
    let text = std::str::from_utf8(bytes).ok()?;
    text.parse::<toml_edit::Document>().ok()?;
    Some(text)
}

fn location(bytes: &[u8]) -> (usize, usize) {
    let offset = match std::str::from_utf8(bytes) {
        Ok(text) => text
            .parse::<toml_edit::Document>()
            .err()
            .and_then(|error| error.span())
            .map(|span| span.start)
            .unwrap_or(0),
        Err(error) => error.valid_up_to(),
    }
    .min(bytes.len());
    let prefix = &bytes[..offset];
    let line = prefix.iter().filter(|byte| **byte == b'\n').count() + 1;
    let start = prefix
        .iter()
        .rposition(|byte| *byte == b'\n')
        .map_or(0, |i| i + 1);
    let column = String::from_utf8_lossy(&prefix[start..]).chars().count() + 1;
    (line, column)
}

fn known_repair(bytes: &[u8]) -> Option<String> {
    let text = std::str::from_utf8(bytes).ok()?;
    let repaired = repair_known_codex_config_corruption(text);
    (repaired != text && valid_text(repaired.as_bytes()).is_some()).then_some(repaired)
}

fn last_good(path: &Path) -> Result<Option<String>, String> {
    let saved = read_optional(&path.with_file_name(LAST_GOOD_NAME))?;
    Ok(saved.as_deref().and_then(valid_text).map(str::to_string))
}

fn check_paths(paths: &[PathBuf]) -> Result<Value, String> {
    let mut issues = Vec::new();
    for path in paths {
        // Existing valid symlink configurations remain launchable. Only writes
        // and automatic recovery reject links; this check is strictly read-only.
        let bytes = match fs::read(path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => {
                return Err(format!("读取配置失败 {}：{error}", path.display()));
            }
        };
        if valid_text(&bytes).is_some() {
            continue;
        }
        reject_symlink(path)?;
        let (line, column) = location(&bytes);
        let recovery_kind = if known_repair(&bytes).is_some() {
            "known-repair"
        } else if last_good(path)?.is_some() {
            "last-good"
        } else {
            "rebuild"
        };
        issues.push(json!({
            "path": path.to_string_lossy(),
            "fingerprint": fingerprint(&bytes),
            "line": line,
            "column": column,
            "message": if std::str::from_utf8(&bytes).is_ok() {
                "配置不是有效 TOML，请修复后再启动 Codex。"
            } else {
                "配置不是有效 UTF-8 文本，请修复后再启动 Codex。"
            },
            "recoveryKind": recovery_kind,
        }));
    }
    Ok(json!({ "valid": issues.is_empty(), "issues": issues }))
}

pub fn check() -> Result<Value, String> {
    check_paths(&required_paths())
}

fn ensure_paths_launchable(paths: &[PathBuf]) -> Result<(), String> {
    let result = check_paths(paths)?;
    let issues = result["issues"].as_array().expect("check result issues");
    if issues.is_empty() {
        return Ok(());
    }
    let descriptions = issues
        .iter()
        .map(|issue| {
            format!(
                "{}（第 {} 行，第 {} 列）",
                json_str(issue, "path"),
                issue["line"],
                issue["column"]
            )
        })
        .collect::<Vec<_>>()
        .join("\n");
    Err(format!(
        "Codex 配置损坏，已停止自动启动。请先检查并修复配置：\n{descriptions}"
    ))
}

pub fn ensure_launchable() -> Result<(), String> {
    ensure_paths_launchable(&required_paths())
}

fn create_private_file(path: &Path) -> Result<fs::File, String> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options
        .open(path)
        .map_err(|error| format!("创建配置恢复文件失败 {}：{error}", path.display()))
}

fn write_verified_new(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let mut file = create_private_file(path)?;
    file.write_all(bytes)
        .and_then(|_| file.sync_all())
        .map_err(|error| format!("保存配置恢复文件失败 {}：{error}", path.display()))?;
    drop(file);
    if fs::read(path)
        .map_err(|error| format!("校验配置恢复文件失败 {}：{error}", path.display()))?
        != bytes
    {
        return Err(format!("配置恢复文件内容校验失败：{}", path.display()));
    }
    Ok(())
}

/// Called under the normal config writer's locks, before replacing valid content.
pub fn remember_valid_config(path: &Path, config: &str) -> Result<(), String> {
    validate_codex_config_toml(config)?;
    let backup = path.with_file_name(LAST_GOOD_NAME);
    reject_symlink(path)?;
    reject_symlink(&backup)?;
    ensure_parent(&backup)?;
    let temporary = temp_write_path(&backup);
    let result = (|| {
        write_verified_new(&temporary, config.as_bytes())?;
        reject_symlink(&backup)?;
        replace_file_atomically(&temporary, &backup)?;
        let saved =
            read_optional(&backup)?.ok_or_else(|| "最近有效配置保存后丢失。".to_string())?;
        if saved != config.as_bytes() || valid_text(&saved).is_none() {
            return Err("最近有效配置保存后校验失败，已取消配置更新。".to_string());
        }
        Ok(())
    })();
    let _ = fs::remove_file(&temporary);
    result
}

struct RecoveryPlan {
    path: PathBuf,
    original: Vec<u8>,
    candidate: String,
    strategy: &'static str,
    backup: Option<PathBuf>,
}

fn assert_unchanged(path: &Path, expected: &[u8]) -> Result<(), String> {
    if read_optional(path)?.as_deref() != Some(expected) {
        return Err(format!(
            "配置已被其他程序修改，请重新检查后再修复：{}",
            path.display()
        ));
    }
    Ok(())
}

fn rollback_plan(plan: &RecoveryPlan) -> Result<(), String> {
    // A rollback may contain API credentials too; use the same private-file
    // writer and preserve any intervening external edit.
    assert_unchanged(&plan.path, plan.candidate.as_bytes())?;
    let temporary = temp_write_path(&plan.path);
    let result = (|| {
        write_verified_new(&temporary, &plan.original)?;
        assert_unchanged(&plan.path, plan.candidate.as_bytes())?;
        thread::yield_now();
        assert_unchanged(&plan.path, plan.candidate.as_bytes())?;
        replace_file_atomically(&temporary, &plan.path)?;
        assert_unchanged(&plan.path, &plan.original)
    })();
    let _ = fs::remove_file(&temporary);
    result
}

fn prepare_recovery(paths: &[PathBuf], request: &Value) -> Result<Vec<RecoveryPlan>, String> {
    let issues = request
        .get("issues")
        .and_then(Value::as_array)
        .filter(|issues| !issues.is_empty())
        .ok_or_else(|| "缺少配置检查结果，请重新检查。".to_string())?;
    let rebuild = request.get("rebuild").and_then(Value::as_bool) == Some(true);
    let mut seen = HashSet::new();
    let mut plans = Vec::new();
    for issue in issues {
        let requested = issue
            .get("path")
            .and_then(Value::as_str)
            .ok_or_else(|| "缺少配置路径，请重新检查。".to_string())?;
        // Use the trusted path, never an arbitrary path supplied by the renderer.
        let path = paths
            .iter()
            .find(|path| path.to_string_lossy() == requested)
            .ok_or_else(|| "配置恢复目标不属于当前 Codex，请重新检查。".to_string())?;
        if !seen.insert(path.clone()) {
            return Err("重复的配置恢复目标，请重新检查。".to_string());
        }
        let original =
            read_optional(path)?.ok_or_else(|| "配置文件已变化，请重新检查。".to_string())?;
        if issue.get("fingerprint").and_then(Value::as_str) != Some(fingerprint(&original).as_str())
        {
            return Err(format!(
                "配置已被其他程序修改，请重新检查后再修复：{}",
                path.display()
            ));
        }
        if valid_text(&original).is_some() {
            continue;
        }
        let (candidate, strategy) = if let Some(repaired) = known_repair(&original) {
            (repaired, "known-repair")
        } else if let Some(saved) = last_good(path)? {
            (saved, "last-good")
        } else if rebuild {
            // Login will populate managed values. Never guess arbitrary broken TOML.
            (String::new(), "rebuild")
        } else {
            return Err("没有可用的有效配置备份，需要明确确认“备份并重建配置”。".to_string());
        };
        validate_codex_config_toml(&candidate)?;
        plans.push(RecoveryPlan {
            path: path.clone(),
            original,
            candidate,
            strategy,
            backup: None,
        });
    }
    Ok(plans)
}

fn recover_paths(paths: &[PathBuf], request: &Value) -> Result<Value, String> {
    recover_paths_observed(paths, request, |_, _| Ok(()))
}

fn recover_paths_observed(
    paths: &[PathBuf],
    request: &Value,
    mut before_operation: impl FnMut(&str, &Path) -> Result<(), String>,
) -> Result<Value, String> {
    let _process_guard = CODEX_CONFIG_WRITE_LOCK
        .lock()
        .map_err(|_| "Codex 配置写入锁已损坏，请重启后重试。".to_string())?;
    // Validate every request before creating files or publishing any change.
    let mut plans = prepare_recovery(paths, request)?;
    let mut locks = Vec::new();
    for plan in &plans {
        locks.push(acquire_codex_config_write_lock(&plan.path)?);
    }
    for plan in &plans {
        assert_unchanged(&plan.path, &plan.original)?;
    }
    // Save every original first; a backup failure must not replace a config.
    for plan in &mut plans {
        before_operation("backup", &plan.path)?;
        let name = format!(
            "config.toml.broken-{}-{}-{}.bak",
            timestamp_for_path(),
            std::process::id(),
            TEMP_WRITE_SEQUENCE.fetch_add(1, Ordering::Relaxed)
        );
        let backup = plan.path.with_file_name(name);
        write_verified_new(&backup, &plan.original)?;
        plan.backup = Some(backup);
    }
    let mut written = Vec::<usize>::new();
    for (index, plan) in plans.iter().enumerate() {
        let temporary = temp_write_path(&plan.path);
        let result = (|| {
            before_operation("publish", &plan.path)?;
            assert_unchanged(&plan.path, &plan.original)?;
            write_verified_new(&temporary, plan.candidate.as_bytes())?;
            assert_unchanged(&plan.path, &plan.original)?;
            thread::yield_now();
            assert_unchanged(&plan.path, &plan.original)?;
            replace_file_atomically(&temporary, &plan.path)?;
            written.push(index);
            assert_unchanged(&plan.path, plan.candidate.as_bytes())?;
            let saved =
                read_optional(&plan.path)?.ok_or_else(|| "恢复后的配置丢失。".to_string())?;
            if valid_text(&saved).is_none() {
                return Err("恢复后的配置校验失败。".to_string());
            }
            Ok(())
        })();
        let _ = fs::remove_file(&temporary);
        if let Err(error) = result {
            let mut details = vec![error];
            for &written_index in written.iter().rev() {
                let changed = &plans[written_index];
                if let Err(rollback) = rollback_plan(changed) {
                    details.push(rollback);
                }
            }
            details.push(format!(
                "故障原件已备份：{}",
                plans
                    .iter()
                    .filter_map(|plan| plan.backup.as_ref())
                    .map(|path| path.display().to_string())
                    .collect::<Vec<_>>()
                    .join("；")
            ));
            return Err(details.join("\n"));
        }
    }
    Ok(json!({
        "recovered": plans.iter().map(|plan| json!({
            "path": plan.path.to_string_lossy(),
            "backupPath": plan.backup.as_ref().map(|path| path.to_string_lossy()),
            "strategy": plan.strategy,
        })).collect::<Vec<_>>(),
    }))
}

pub fn recover(request: &Value) -> Result<Value, String> {
    recover_paths(&required_paths(), request)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture(bytes: &[u8]) -> (tempfile::TempDir, PathBuf) {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("config.toml");
        fs::write(&path, bytes).unwrap();
        (directory, path)
    }

    fn request(path: &Path, rebuild: bool) -> Value {
        let checked = check_paths(&[path.to_path_buf()]).unwrap();
        json!({ "issues": checked["issues"], "rebuild": rebuild })
    }

    #[test]
    fn config_recovery_unknown_damage_requires_explicit_rebuild() {
        let (_directory, path) = fixture(b"secret-token-with-no-value");
        let before = fs::read(&path).unwrap();
        let error = recover_paths(&[path.clone()], &request(&path, false)).unwrap_err();
        assert!(error.contains("明确确认"));
        assert_eq!(fs::read(&path).unwrap(), before);
        assert_eq!(fs::read_dir(path.parent().unwrap()).unwrap().count(), 1);
    }

    #[test]
    fn config_recovery_rebuild_preserves_original_auth_and_sessions() {
        let (directory, path) = fixture(b"bad\xfftoml\r\n");
        fs::write(directory.path().join("auth.json"), b"synthetic-auth").unwrap();
        fs::create_dir(directory.path().join("sessions")).unwrap();
        fs::write(
            directory.path().join("sessions/history.jsonl"),
            b"synthetic-history",
        )
        .unwrap();
        let result = recover_paths(&[path.clone()], &request(&path, true)).unwrap();
        let recovered = &result["recovered"][0];
        assert_eq!(recovered["strategy"], "rebuild");
        assert_eq!(
            fs::read(recovered["backupPath"].as_str().unwrap()).unwrap(),
            b"bad\xfftoml\r\n"
        );
        assert_eq!(fs::read(&path).unwrap(), b"");
        assert_eq!(
            fs::read(directory.path().join("auth.json")).unwrap(),
            b"synthetic-auth"
        );
        assert_eq!(
            fs::read(directory.path().join("sessions/history.jsonl")).unwrap(),
            b"synthetic-history"
        );
    }

    #[test]
    fn config_recovery_restores_valid_backup_before_rebuild() {
        let (_directory, path) = fixture(b"invalid token");
        let valid = "model = 'fixture'\n[desktop]\nappearanceTheme = 'dark'\n";
        remember_valid_config(&path, valid).unwrap();
        let checked = check_paths(&[path.clone()]).unwrap();
        assert_eq!(checked["issues"][0]["recoveryKind"], "last-good");
        let result = recover_paths(&[path.clone()], &request(&path, false)).unwrap();
        assert_eq!(result["recovered"][0]["strategy"], "last-good");
        assert_eq!(fs::read_to_string(&path).unwrap(), valid);
    }

    #[test]
    fn config_recovery_rejects_stale_fingerprint_and_foreign_paths() {
        let (_directory, path) = fixture(b"broken");
        let old_request = request(&path, true);
        fs::write(&path, "model = 'external'\n").unwrap();
        assert!(recover_paths(&[path.clone()], &old_request)
            .unwrap_err()
            .contains("其他程序"));
        assert_eq!(fs::read_to_string(&path).unwrap(), "model = 'external'\n");
        let foreign =
            json!({"issues":[{"path":"not-an-allowed-path","fingerprint":"x"}],"rebuild":true});
        assert!(recover_paths(&[path], &foreign)
            .unwrap_err()
            .contains("不属于"));
    }

    #[test]
    fn config_recovery_check_and_launch_errors_never_echo_secrets() {
        let secret = "synthetic-private-api-token";
        let (_directory, path) = fixture(format!("model = 'fixture'\n{secret}").as_bytes());
        let checked = check_paths(&[path.clone()]).unwrap();
        assert_eq!(checked["issues"][0]["line"], 2);
        assert!(!checked.to_string().contains(secret));
        let error = ensure_paths_launchable(&[path]).unwrap_err();
        assert!(error.contains("停止自动启动"));
        assert!(!error.contains(secret));
    }

    #[test]
    fn config_recovery_valid_and_missing_configs_need_no_recovery() {
        let (directory, path) = fixture(b"# preserved exactly\r\nmodel = 'fixture'\r\n");
        let before = fs::read(&path).unwrap();
        assert_eq!(check_paths(&[path.clone()]).unwrap()["valid"], true);
        ensure_paths_launchable(&[path.clone(), directory.path().join("absent.toml")]).unwrap();
        let result = recover_paths(
            &[path.clone()],
            &json!({
                "issues":[{"path":path.to_string_lossy(),"fingerprint":fingerprint(&before)}],
                "rebuild":true,
            }),
        )
        .unwrap();
        assert!(result["recovered"].as_array().unwrap().is_empty());
        assert_eq!(fs::read(&path).unwrap(), before);
    }

    #[test]
    fn config_recovery_known_repair_preserves_unrelated_settings() {
        let broken = "[desktop]\nappearanceTheme = 'dark'\n\"low\",\n\"medium\",\n]\nenabled-reasoning-efforts = ['low', 'medium']\n";
        let (_directory, path) = fixture(broken.as_bytes());
        let result = recover_paths(&[path.clone()], &request(&path, false)).unwrap();
        assert_eq!(result["recovered"][0]["strategy"], "known-repair");
        let restored = fs::read_to_string(path).unwrap();
        assert!(restored.contains("appearanceTheme = 'dark'"));
        assert!(valid_text(restored.as_bytes()).is_some());
    }

    #[test]
    fn config_recovery_invalid_backup_never_becomes_a_candidate() {
        let (_directory, path) = fixture(b"broken");
        fs::write(path.with_file_name(LAST_GOOD_NAME), "also broken").unwrap();
        assert_eq!(
            check_paths(&[path.clone()]).unwrap()["issues"][0]["recoveryKind"],
            "rebuild"
        );
        assert!(recover_paths(&[path.clone()], &request(&path, false)).is_err());
        assert!(remember_valid_config(&path, "new broken").is_err());
        assert_eq!(
            fs::read_to_string(path.with_file_name(LAST_GOOD_NAME)).unwrap(),
            "also broken"
        );
    }

    #[test]
    fn config_recovery_valid_backup_failure_preserves_existing_config() {
        let (_directory, path) = fixture(b"model = 'fixture'\n");
        fs::create_dir(path.with_file_name(LAST_GOOD_NAME)).unwrap();
        assert!(remember_valid_config(&path, "model = 'new'\n").is_err());
        assert_eq!(fs::read(&path).unwrap(), b"model = 'fixture'\n");
    }

    #[test]
    fn config_recovery_checks_default_and_runtime_homes_but_not_editor_homes() {
        super::super::tests::with_temp_user_home("config-recovery-runtime-home", |root| {
            let default = root.join(".codex");
            let runtime = root.join("runtime");
            let editor = root.join("unrelated-editor");
            for directory in [&default, &runtime, &editor] {
                fs::create_dir_all(directory).unwrap();
                fs::write(directory.join("config.toml"), "broken").unwrap();
            }
            std::env::set_var("CODEX_HOME", &runtime);
            let checked = check().unwrap();
            assert_eq!(checked["issues"].as_array().unwrap().len(), 2);
            assert!(ensure_launchable().is_err());
            let result = recover(&json!({"issues": checked["issues"], "rebuild": true})).unwrap();
            assert_eq!(result["recovered"].as_array().unwrap().len(), 2);
            assert!(ensure_launchable().is_ok());
            assert_eq!(
                fs::read_to_string(editor.join("config.toml")).unwrap(),
                "broken"
            );
            std::env::set_var("CODEX_HOME", &default);
            assert_eq!(required_paths().len(), 1);
        });
    }

    #[test]
    fn config_recovery_validates_every_target_before_replacing_any() {
        let (_first_directory, first) = fixture(b"first broken");
        let (_second_directory, second) = fixture(b"second broken");
        let paths = vec![first.clone(), second.clone()];
        let checked = check_paths(&paths).unwrap();
        fs::write(&second, "model = 'external'\n").unwrap();
        assert!(recover_paths(
            &paths,
            &json!({
                "issues": checked["issues"], "rebuild": true,
            })
        )
        .is_err());
        assert_eq!(fs::read_to_string(first).unwrap(), "first broken");
        assert_eq!(fs::read_to_string(second).unwrap(), "model = 'external'\n");
    }

    #[test]
    fn config_recovery_backup_failure_never_replaces_a_config() {
        let (_first_directory, first) = fixture(b"first broken");
        let (_second_directory, second) = fixture(b"second broken");
        let paths = vec![first.clone(), second.clone()];
        let checked = check_paths(&paths).unwrap();
        let result = recover_paths_observed(
            &paths,
            &json!({"issues": checked["issues"], "rebuild": true}),
            |stage, path| {
                if stage == "backup" && path == second {
                    Err("synthetic backup failure".to_string())
                } else {
                    Ok(())
                }
            },
        );
        assert!(result.unwrap_err().contains("synthetic backup failure"));
        assert_eq!(fs::read(&first).unwrap(), b"first broken");
        assert_eq!(fs::read(&second).unwrap(), b"second broken");
    }

    #[test]
    fn config_recovery_publish_failure_rolls_back_after_saving_all_originals() {
        let (_first_directory, first) = fixture(b"first broken");
        let (_second_directory, second) = fixture(b"second broken");
        let paths = vec![first.clone(), second.clone()];
        let checked = check_paths(&paths).unwrap();
        let result = recover_paths_observed(
            &paths,
            &json!({"issues": checked["issues"], "rebuild": true}),
            |stage, path| {
                if stage == "publish" {
                    for original in &paths {
                        let backups = fs::read_dir(original.parent().unwrap())
                            .unwrap()
                            .filter_map(Result::ok)
                            .filter(|entry| {
                                entry
                                    .file_name()
                                    .to_string_lossy()
                                    .starts_with("config.toml.broken-")
                            })
                            .collect::<Vec<_>>();
                        assert_eq!(
                            backups.len(),
                            1,
                            "Every original is saved before any replacement"
                        );
                        let expected: &[u8] = if original == &first {
                            b"first broken"
                        } else {
                            b"second broken"
                        };
                        assert_eq!(fs::read(backups[0].path()).unwrap(), expected);
                    }
                    if path == second {
                        assert_eq!(fs::read(&first).unwrap(), b"");
                        return Err("synthetic publish failure".to_string());
                    }
                }
                Ok(())
            },
        );
        assert!(result.unwrap_err().contains("synthetic publish failure"));
        assert_eq!(fs::read(&first).unwrap(), b"first broken");
        assert_eq!(fs::read(&second).unwrap(), b"second broken");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&first).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
    }

    #[test]
    fn config_recovery_reports_long_first_line_without_echoing_source() {
        let broken = format!("{}token", " ".repeat(3490));
        let (_directory, path) = fixture(broken.as_bytes());
        let checked = check_paths(&[path.clone()]).unwrap();
        let issue = &checked["issues"][0];
        assert_eq!(issue["line"], 1);
        let column = issue["column"].as_u64().unwrap();
        assert!((3491..=3496).contains(&column));
        assert!(!checked.to_string().contains("token"));
        assert!(ensure_paths_launchable(&[path]).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn config_recovery_backup_permissions_are_private_and_symlinks_rejected() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let (directory, path) = fixture(b"broken");
        remember_valid_config(&path, "model = 'fixture'\n").unwrap();
        assert_eq!(
            fs::metadata(path.with_file_name(LAST_GOOD_NAME))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
        let result = recover_paths(&[path.clone()], &request(&path, false)).unwrap();
        let backup = result["recovered"][0]["backupPath"].as_str().unwrap();
        assert_eq!(
            fs::metadata(backup).unwrap().permissions().mode() & 0o777,
            0o600
        );
        let linked = directory.path().join("linked.toml");
        symlink(&path, &linked).unwrap();
        assert_eq!(check_paths(&[linked.clone()]).unwrap()["valid"], true);
        assert!(ensure_paths_launchable(&[linked.clone()]).is_ok());
        assert!(remember_valid_config(&linked, "model = 'new'\n").is_err());
        let direct_request = |bytes: &[u8]| {
            json!({
                "issues": [{"path": linked.to_string_lossy(), "fingerprint": fingerprint(bytes)}],
                "rebuild": true,
            })
        };
        assert!(recover_paths(&[linked.clone()], &direct_request(b"model = 'fixture'\n")).is_err());
        fs::write(&path, "broken").unwrap();
        assert!(check_paths(&[linked.clone()]).is_err());
        assert!(recover_paths(&[linked.clone()], &direct_request(b"broken")).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "broken");
    }
}
