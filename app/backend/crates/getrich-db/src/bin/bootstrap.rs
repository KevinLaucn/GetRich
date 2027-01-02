use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use getrich_core::crypto::{CredentialCrypto, legacy_visitor_signing_key_encoded};
use getrich_db::{
    bootstrap::bootstrap_from_env,
    credential_rotation::{RotationMode, open_rotation_owner, rotate_credentials},
};
use rand::RngCore;
use std::{fs, io::Write, path::Path, process::ExitCode};
use zeroize::Zeroizing;

fn read_key(path: &Path) -> Result<Zeroizing<String>, &'static str> {
    let meta = fs::symlink_metadata(path).map_err(|_| "Credential key file unavailable.")?;
    if !meta.is_file() || meta.len() > 256 {
        return Err("Credential key must be a bounded regular file.");
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o077 != 0 {
            return Err("Credential key file must not be accessible to group/others.");
        }
    }
    let encoded =
        Zeroizing::new(fs::read_to_string(path).map_err(|_| "Credential key file unavailable.")?);
    CredentialCrypto::from_encoded(&encoded).map_err(|_| "Invalid encoded credential key.")?;
    Ok(Zeroizing::new(encoded.trim().to_owned()))
}

fn write_private_key(path: &Path, key: &str) -> Result<(), &'static str> {
    let mut opts = fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts
        .open(path)
        .map_err(|_| "Cannot create private credential key file; no existing files overwritten.")?;
    file.write_all(key.as_bytes())
        .and_then(|_| file.write_all(b"\n"))
        .and_then(|_| file.sync_all())
        .map_err(|_| "Cannot persist private credential key file.")
}

/// Preparatory step does not connect to PostgreSQL. Only a newly created,
/// private directory is allowed, and neither old nor new keys are printed.
fn prepare_keys(old_key_file: &Path, output: &Path) -> Result<(), &'static str> {
    let stable = read_key(old_key_file)?;
    let signing = Zeroizing::new(
        legacy_visitor_signing_key_encoded(&stable)
            .map_err(|_| "Cannot derive compatible visitor signing key.")?,
    );
    let mut fresh = Zeroizing::new([0u8; 32]);
    rand::rng().fill_bytes(&mut *fresh);
    let encryption = Zeroizing::new(URL_SAFE_NO_PAD.encode(fresh.as_slice()));
    CredentialCrypto::from_separated_encoded(&encryption, &stable, &signing)
        .map_err(|_| "Generated key configuration was invalid.")?;
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder
        .create(output)
        .map_err(|_| "Create a new private key directory; existing paths are never replaced.")?;
    let files = [
        (output.join("encryption.key"), encryption.as_str()),
        (output.join("stable-id.key"), stable.as_str()),
        (output.join("visitor-signing.key"), signing.as_str()),
    ];
    let result = files
        .iter()
        .try_for_each(|(path, key)| write_private_key(path, key));
    if result.is_err() {
        // The directory was created by this invocation, never delete or modify
        // an existing user's key path. Any failed cleanup is an incomplete
        // private directory and must not be used for cutover.
        for (path, _) in &files {
            let _ = fs::remove_file(path);
        }
        let _ = fs::remove_dir(output);
    }
    result
}

/// The source or destination may be the original one-key configuration during
/// the initial cutover/reverse. All identity and signing bytes must match the
/// same externally supplied dedicated key files.
fn rotation_crypto(
    enc: &str,
    stable: &str,
    signing: &str,
) -> Result<CredentialCrypto, &'static str> {
    if enc == stable {
        if legacy_visitor_signing_key_encoded(enc).map_err(|_| "Invalid legacy credential key.")?
            != signing
        {
            return Err("Legacy visitor signing key does not match existing identity material.");
        }
        CredentialCrypto::from_encoded(enc).map_err(|_| "Invalid legacy credential key.")
    } else {
        CredentialCrypto::from_separated_encoded(enc, stable, signing)
            .map_err(|_| "Invalid separated credential keys.")
    }
}

async fn offline_command(args: &[String]) -> Result<(), String> {
    match args {
        [command,old_file,dir] if command=="--prepare-credential-keys" => {
            prepare_keys(Path::new(old_file),Path::new(dir)).map_err(str::to_owned)?;
            println!("Prepared three private key files. Database unchanged. Back up independently before offline cutover.");
            Ok(())
        }
        [command,mode,source_file,target_file,stable_file,signing_file] if command=="--rotate-credentials" => {
            let mode=match mode.as_str(){
                "dry-run"=>RotationMode::DryRun,"execute"=>RotationMode::Execute,"verify"=>RotationMode::Verify,
                _=>return Err("Select dry-run, execute or verify explicitly.".into())
            };
            let source_key=read_key(Path::new(source_file)).map_err(str::to_owned)?;
            let target_key=read_key(Path::new(target_file)).map_err(str::to_owned)?;
            let stable_key=read_key(Path::new(stable_file)).map_err(str::to_owned)?;
            let signing_key=read_key(Path::new(signing_file)).map_err(str::to_owned)?;
            let source=rotation_crypto(&source_key,&stable_key,&signing_key).map_err(str::to_owned)?;
            let target=rotation_crypto(&target_key,&stable_key,&signing_key).map_err(str::to_owned)?;
            let mut owner=open_rotation_owner().await.map_err(|error|error.to_string())?;
            let report=rotate_credentials(&mut owner,&source,&target,mode).await.map_err(|error|error.to_string())?;
            println!("Credential verification: source={} target={} mode={:?} already_current={} integration={} oauth_intents={} expired_gmail_intents={} gmail={} vault={} webdav={} wechat={} push={} instagram_messages={}",
                source.key_id(),target.key_id(),mode,report.already_current,report.integration_settings,report.oauth_intents,report.expired_gmail_intents,report.gmail_tokens,report.vault_passwords,report.webdav_passwords,report.wechat_secrets,report.push_subscriptions,report.instagram_messages);
            Ok(())
        }
        _=>Err("Usage: getrich-bootstrap --prepare-credential-keys <original-key-file> <new-private-directory> OR --rotate-credentials <dry-run|execute|verify> <source-encryption-file> <target-encryption-file> <stable-id-file> <visitor-signing-file>. Reverse by swapping source and target files.".into()),
    }
}

#[tokio::main]
async fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if !args.is_empty() {
        return match offline_command(&args).await {
            Ok(()) => ExitCode::SUCCESS,
            Err(error) => {
                eprintln!("{error}");
                ExitCode::FAILURE
            }
        };
    }
    match bootstrap_from_env().await {
        Ok(report) => {
            println!(
                "Database ready: {} migrations applied, {} already recorded; service roles ready.",
                report.applied, report.already_applied
            );
            ExitCode::SUCCESS
        }
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}
