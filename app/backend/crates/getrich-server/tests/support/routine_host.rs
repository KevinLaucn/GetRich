// The server normally spawns its own already running image. On macOS the
// integration harness is a separate binary and the OS may spend several
// seconds verifying the freshly linked app on its first launch. Load it once
// with empty stdin before testing the actual per-script deadline.
pub fn start() {
    #[cfg(target_os = "macos")]
    {
        static FIRST: std::sync::Once = std::sync::Once::new();
        FIRST.call_once(|| {
            let child = std::process::Command::new(env!("CARGO_BIN_EXE_getrich-app"))
                .arg("--routine-script")
                .env_clear()
                .stdin(std::process::Stdio::null())
                .output()
                .unwrap();
            assert_eq!(child.stdout, [1]);
            assert_eq!(child.status.code(), Some(1));
        });
    }
}
