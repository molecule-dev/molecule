//! Standalone loopback Molecule desktop API server binary.
//!
//! Used by browser-mode development (`npm run dev`) and headless Playwright Chromium E2E runs
//! without requiring GUI or WebKitGTK libraries.

use std::{env, path::PathBuf, process::ExitCode};

use molecule_api_desktop_tauri::{DesktopServerConfig, ctrl_c_or_terminate, run_until_shutdown};

#[tokio::main]
async fn main() -> ExitCode {
    let app_name =
        env::var("MOLECULE_DESKTOP_APP_NAME").unwrap_or_else(|_| "Molecule Desktop".into());
    let identifier =
        env::var("MOLECULE_DESKTOP_IDENTIFIER").unwrap_or_else(|_| "dev.molecule.desktop".into());
    let bind_port = env::var("MOLECULE_DESKTOP_PORT")
        .ok()
        .and_then(|raw| raw.trim().parse::<u16>().ok())
        .unwrap_or(4000);

    let mut config = DesktopServerConfig::for_app(app_name, identifier).with_bind_port(bind_port);

    if let Ok(data_dir) = env::var("MOLECULE_DESKTOP_DATA_DIR")
        && !data_dir.trim().is_empty()
    {
        config = config.with_data_dir(PathBuf::from(data_dir));
    }
    if let Ok(db_path) = env::var("MOLECULE_DESKTOP_DB_PATH")
        && !db_path.trim().is_empty()
    {
        config = config.with_database_path(PathBuf::from(db_path));
    }
    if let Ok(migrations_dir) = env::var("MOLECULE_DESKTOP_MIGRATIONS_DIR")
        && !migrations_dir.trim().is_empty()
    {
        config = config.with_migrations_dir(PathBuf::from(migrations_dir));
    }
    if let Ok(token) = env::var("MOLECULE_DESKTOP_TOKEN")
        && !token.trim().is_empty()
    {
        config = config.with_desktop_token(token);
    }

    match run_until_shutdown(config, ctrl_c_or_terminate()).await {
        Ok(_) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("molecule-desktop-api failed: {error}");
            ExitCode::FAILURE
        }
    }
}
