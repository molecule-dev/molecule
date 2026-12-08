#![cfg(unix)]

use std::{path::Path, time::Duration};

use molecule_api::project_archive::Error;
use molecule_api_project_archive_process::{capture, command};

#[tokio::test]
async fn archive_process_rejects_signalled_and_oversized_dumps() {
    let seconds = Duration::from_secs(3);
    let mut valid = command(Path::new("/bin/sh"));
    valid.args(["-c", "printf rust-archive-fixture"]);
    assert_eq!(
        capture(valid, 64, seconds).await.unwrap(),
        b"rust-archive-fixture"
    );
    let mut oversized = command(Path::new("/bin/sh"));
    oversized.args(["-c", "printf rust-archive-fixture"]);
    assert_eq!(capture(oversized, 4, seconds).await, Err(Error::SizeLimit));
    let mut signalled = command(Path::new("/bin/sh"));
    signalled.args(["-c", "printf rust-archive-fixture; kill -TERM $$"]);
    assert_eq!(
        capture(signalled, 64, seconds).await,
        Err(Error::Unavailable)
    );
}
