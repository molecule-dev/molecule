//! Shared supervision for native database archive programs.

use std::{path::Path, process::Stdio, time::Duration};

use molecule_api::project_archive::Error;
use tokio::{io::AsyncReadExt, process::Command, time::timeout};

/// Build a command without inherited credentials or process output logging.
pub fn command(program: &Path) -> Command {
    let mut command = Command::new(program);
    command
        .env_clear()
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    for safe_var in [
        "PATH",
        "TMPDIR",
        "SSL_CERT_FILE",
        "SSL_CERT_DIR",
        "LANG",
        "LC_ALL",
    ] {
        if let Some(value) = std::env::var_os(safe_var) {
            command.env(safe_var, value);
        }
    }
    command
}

/// Read and bound a dump's stdout, then verify the child completed successfully.
pub async fn capture(
    mut command: Command,
    maximum: usize,
    deadline: Duration,
) -> Result<Vec<u8>, Error> {
    timeout(deadline, async {
        let mut child = command
            .stdout(Stdio::piped())
            .spawn()
            .map_err(|_| Error::Unavailable)?;
        let mut stdout = child.stdout.take().ok_or(Error::Unavailable)?;
        let mut output = Vec::new();
        (&mut stdout)
            .take((maximum as u64).saturating_add(1))
            .read_to_end(&mut output)
            .await
            .map_err(|_| Error::Unavailable)?;
        if output.len() > maximum {
            return Err(Error::SizeLimit);
        }
        if !child
            .wait()
            .await
            .map_err(|_| Error::Unavailable)?
            .success()
        {
            return Err(Error::Unavailable);
        }
        Ok(output)
    })
    .await
    .map_err(|_| Error::Unavailable)?
}

pub async fn finish(command: &mut Command, deadline: Duration) -> Result<(), Error> {
    let status = timeout(deadline, command.status())
        .await
        .map_err(|_| Error::Unavailable)?
        .map_err(|_| Error::Unavailable)?;
    if status.success() {
        Ok(())
    } else {
        Err(Error::Unavailable)
    }
}
