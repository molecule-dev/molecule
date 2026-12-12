#![cfg(unix)]

use std::{path::Path, time::Duration};

use molecule_api::project_archive::Error;
use molecule_api_project_archive_process::{capture, command, finish};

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

#[tokio::test]
async fn archive_process_enforces_exact_bounds_timeouts_env_isolation_and_finish() {
    let seconds = Duration::from_secs(3);

    // Exact boundary length succeeds, +1 fails with SizeLimit.
    let mut exact = command(Path::new("/bin/sh"));
    exact.args(["-c", "printf 12345"]);
    assert_eq!(capture(exact, 5, seconds).await.unwrap(), b"12345");

    let mut over_one = command(Path::new("/bin/sh"));
    over_one.args(["-c", "printf 123456"]);
    assert_eq!(capture(over_one, 5, seconds).await, Err(Error::SizeLimit));

    // Non-zero exit and missing binary fail with Unavailable.
    let mut nonzero = command(Path::new("/bin/sh"));
    nonzero.args(["-c", "printf ok; exit 2"]);
    assert_eq!(capture(nonzero, 64, seconds).await, Err(Error::Unavailable));

    let missing = command(Path::new("/nonexistent/molecule-archive-tool"));
    assert_eq!(capture(missing, 64, seconds).await, Err(Error::Unavailable));

    // Timeout terminates hanging child.
    let mut slow = command(Path::new("/bin/sh"));
    slow.args(["-c", "sleep 5"]);
    assert_eq!(
        capture(slow, 64, Duration::from_millis(50)).await,
        Err(Error::Unavailable)
    );

    // Environment isolation: arbitrary parent variables (like HOME/USER) are not inherited.
    let mut env_check = command(Path::new("/bin/sh"));
    env_check.args(["-c", "printf '%s' \"${HOME:-cleared}\""]);
    assert_eq!(capture(env_check, 64, seconds).await.unwrap(), b"cleared");

    // finish(): exit 0 succeeds, non-zero fails, signal fails, timeout fails, missing binary fails.
    let mut ok_cmd = command(Path::new("/bin/sh"));
    ok_cmd.args(["-c", "exit 0"]);
    assert_eq!(finish(&mut ok_cmd, seconds).await, Ok(()));

    let mut bad_cmd = command(Path::new("/bin/sh"));
    bad_cmd.args(["-c", "exit 7"]);
    assert_eq!(finish(&mut bad_cmd, seconds).await, Err(Error::Unavailable));

    let mut sig_cmd = command(Path::new("/bin/sh"));
    sig_cmd.args(["-c", "kill -TERM $$"]);
    assert_eq!(finish(&mut sig_cmd, seconds).await, Err(Error::Unavailable));

    let mut slow_finish = command(Path::new("/bin/sh"));
    slow_finish.args(["-c", "sleep 5"]);
    assert_eq!(
        finish(&mut slow_finish, Duration::from_millis(50)).await,
        Err(Error::Unavailable)
    );

    let mut missing_finish = command(Path::new("/nonexistent/molecule-archive-tool"));
    assert_eq!(
        finish(&mut missing_finish, seconds).await,
        Err(Error::Unavailable)
    );
}
