use super::*;

#[test]
fn config_recovery_blocks_every_launch_before_resolving_an_executable() {
    tests::with_temp_user_home("invalid-config-launch", |root| {
        let home = root.join(".codex");
        fs::create_dir_all(&home).unwrap();
        let broken = "private-token-without-an-assignment";
        fs::write(home.join("config.toml"), broken).unwrap();
        let missing_app = root.join("this-application-must-never-launch");
        let errors = [
            launch_codex_app(&missing_app).unwrap_err(),
            launch_codex_normally(&missing_app).unwrap_err(),
            launch_codex_with_cdp(&missing_app, 19876).unwrap_err(),
            launch_codex_executable_with_cdp(&missing_app, 19876).unwrap_err(),
        ];
        for error in errors {
            assert!(error.contains("config.toml"), "{error}");
            assert!(!error.contains(broken), "Configuration contents must not enter errors");
        }
        let fallback = core_failure_with_normal_launch(vec![missing_app], "登录失败");
        assert!(fallback.contains("已停止自动打开"));
        assert!(!fallback.contains("已使用普通方式重新打开"));
        assert_eq!(fs::read_to_string(home.join("config.toml")).unwrap(), broken);
    });
}

#[test]
fn config_recovery_normal_writes_preserve_the_previous_valid_configuration() {
    tests::with_temp_user_home("config-last-good", |root| {
        let home = root.join(".codex");
        fs::create_dir_all(&home).unwrap();
        let path = home.join("config.toml");
        let original = "model = 'original'\n[mcp_servers.personal]\ncommand = 'personal-tool'\n";
        let candidate = "model = 'next'\n";
        fs::write(&path, original).unwrap();
        write_codex_config_atomic(&path, Some(original), candidate).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), candidate);
        assert_eq!(
            fs::read_to_string(home.join("config.toml.gaoge-last-good")).unwrap(),
            original
        );
        let newer = "model = 'newer'\n";
        write_codex_config_atomic(&path, Some(candidate), newer).unwrap();
        assert_eq!(
            fs::read_to_string(home.join("config.toml.gaoge-last-good")).unwrap(),
            candidate
        );
    });
}

#[test]
fn config_recovery_backup_failure_leaves_the_original_configuration_intact() {
    tests::with_temp_user_home("config-backup-failure", |root| {
        let home = root.join(".codex");
        fs::create_dir_all(&home).unwrap();
        let path = home.join("config.toml");
        let original = "model = 'original'\n";
        fs::write(&path, original).unwrap();
        fs::create_dir(home.join("config.toml.gaoge-last-good")).unwrap();
        assert!(write_codex_config_atomic(&path, Some(original), "model = 'next'\n").is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), original);
    });
}
