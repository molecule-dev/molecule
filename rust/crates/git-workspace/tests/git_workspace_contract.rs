use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    time::Duration,
};

use molecule_api_git_workspace::{Error, Git, Options, Unreadable, discover, parse_porcelain_z};

fn git(directory: &Path, args: &[&str]) -> Vec<u8> {
    let output = Command::new("/usr/bin/git")
        .current_dir(directory)
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_AUTHOR_NAME", "Rust Git fixture")
        .env("GIT_AUTHOR_EMAIL", "rust-author@example.test")
        .env("GIT_COMMITTER_NAME", "Rust Git fixture")
        .env("GIT_COMMITTER_EMAIL", "rust-author@example.test")
        .args(args)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "isolated Git fixture command failed"
    );
    output.stdout
}

#[test]
fn git_workspace_parses_porcelain_paths_and_rename_pairs() {
    assert_eq!(
        parse_porcelain_z("M  ordinary\0R  new name\0old name\0?? rust fixture\0"),
        ["M  ordinary", "R  new name <- old name", "?? rust fixture"],
    );
}

#[tokio::test]
async fn git_workspace_discovers_bare_repositories_and_verifies_local_bundle_refs() {
    let root = tempfile::tempdir().unwrap();
    let app = root.path().join("rust-working tree");
    fs::create_dir(&app).unwrap();
    git(&app, &["init", "-b", "rust-main"]);
    fs::write(app.join("rust-file.txt"), b"rust git bundle fixture\n").unwrap();
    git(&app, &["add", "rust-file.txt"]);
    git(&app, &["commit", "-m", "Rust fixture"]);
    git(&app, &["branch", "rust-second"]);
    git(
        root.path(),
        &["clone", "--bare", "rust-working tree", "rust-mirror.git"],
    );
    let absent = tempfile::tempdir().unwrap();
    let pointer = root.path().join("rust-external");
    fs::create_dir(&pointer).unwrap();
    fs::write(
        pointer.join(".git"),
        format!("gitdir: {}\n", absent.path().display()),
    )
    .unwrap();

    let found = discover(root.path(), Options::default()).await.unwrap();
    assert_eq!(found.repositories.len(), 2);
    assert_eq!(found.repositories[0].path, PathBuf::from("rust-mirror.git"));
    assert!(found.repositories[0].bare);
    assert_eq!(
        found.repositories[1].path,
        PathBuf::from("rust-working tree")
    );
    assert!(!found.repositories[1].bare);
    assert_eq!(
        found.unreadable,
        [(PathBuf::from("rust-external"), Unreadable::Metadata)]
    );

    let git_provider = Git::new("/usr/bin/git".into(), Duration::from_secs(5)).unwrap();
    let file = root.path().join("rust-mirror.bundle");
    git_provider
        .bundle_repo(&found.repositories[0], &file)
        .await
        .unwrap();
    let contents = fs::read(&file).unwrap();
    assert!(
        contents.starts_with(b"# v2 git bundle\n") || contents.starts_with(b"# v3 git bundle\n")
    );
    assert_eq!(
        git_provider
            .bundle_repo(&found.repositories[0], &file)
            .await,
        Err(Error::ExistingBundle)
    );
    git(
        root.path(),
        &["clone", "--bare", "rust-mirror.bundle", "rust-restored.git"],
    );
    let restored = root.path().join("rust-restored.git");
    assert_eq!(
        git(&app, &["rev-parse", "refs/heads/rust-second"]),
        git(&restored, &["rev-parse", "refs/heads/rust-second"])
    );
}

#[tokio::test]
#[ignore = "requires the published Molecule git-workspace module"]
async fn workspace_bundle_integrity_matches_published_restore_verification() {
    let temporary = tempfile::tempdir().unwrap();
    let root = temporary.path();
    let working = root.join("rust-audit-history");
    fs::create_dir(&working).unwrap();
    git(&working, &["init", "-b", "rust-main"]);
    fs::write(
        working.join("rust-note.txt"),
        b"rust archive restore fixture\n",
    )
    .unwrap();
    git(&working, &["add", "rust-note.txt"]);
    git(&working, &["commit", "-m", "Rust restore fixture"]);
    let parent = String::from_utf8(git(&working, &["rev-parse", "HEAD"])).unwrap();
    let found = discover(root, Options::default()).await.unwrap();
    let provider = Git::new("/usr/bin/git".into(), Duration::from_secs(5)).unwrap();
    let complete = root.join("rust-complete.bundle");
    provider
        .bundle_repo(&found.repositories[0], &complete)
        .await
        .unwrap();
    let data = fs::read(&complete).unwrap();
    let truncated = root.join("rust-truncated.bundle");
    fs::write(&truncated, &data[..data.len() - 16]).unwrap();
    git(
        &working,
        &["commit", "--allow-empty", "-m", "Rust incremental fixture"],
    );
    let incremental = root.join("rust-incremental.bundle");
    git(
        &working,
        &[
            "bundle",
            "create",
            incremental.to_str().unwrap(),
            "refs/heads/rust-main",
            &format!("^{}", parent.trim()),
        ],
    );
    let invalid = root.join("rust-invalid.bundle");
    fs::write(&invalid, b"rust invalid fixture\n").unwrap();
    let native = [
        provider.verify_bundle_restorable(&complete).await,
        provider.verify_bundle_restorable(&truncated).await,
        provider.verify_bundle_restorable(&incremental).await,
        provider.verify_bundle_restorable(&invalid).await,
    ];
    assert_eq!(
        native,
        [
            Ok(()),
            Err(Error::InvalidBundle),
            Err(Error::InvalidBundle),
            Err(Error::InvalidBundle)
        ]
    );

    let module = std::env::var_os("MOLECULE_TEST_GIT_WORKSPACE_JS_MODULE").unwrap();
    let output = tokio::process::Command::new("node")
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap())
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/discovery-reference.mjs"
        ))
        .arg(module)
        .arg(root)
        .arg("bundles")
        .output()
        .await
        .unwrap();
    assert!(
        output.status.success(),
        "published Git bundle fixture failed"
    );
    let expected = serde_json::from_slice::<Vec<serde_json::Value>>(&output.stdout).unwrap();
    assert_eq!(expected[0]["header"], true);
    assert_eq!(expected[1]["header"], true);
    assert_eq!(expected[2]["header"], false);
    assert_eq!(expected[3]["header"], false);
    let restored = expected
        .iter()
        .map(|entry| entry["restorable"].as_bool().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(restored, native.map(|result| result.is_ok()));
}

#[tokio::test]
async fn workspace_bundle_restores_sha256_object_format() {
    let root = tempfile::tempdir().unwrap();
    let repository = root.path().join("rust-sha256");
    fs::create_dir(&repository).unwrap();
    git(
        &repository,
        &["init", "--object-format=sha256", "-b", "rust-main"],
    );
    git(
        &repository,
        &["commit", "--allow-empty", "-m", "Rust SHA-256 fixture"],
    );
    let found = discover(root.path(), Options::default()).await.unwrap();
    let provider = Git::new("/usr/bin/git".into(), Duration::from_secs(5)).unwrap();
    let bundle = root.path().join("rust-sha256.bundle");
    provider
        .bundle_repo(&found.repositories[0], &bundle)
        .await
        .unwrap();
    provider.verify_bundle_restorable(&bundle).await.unwrap();
}

#[cfg(unix)]
#[tokio::test]
#[ignore = "requires the published Molecule git-workspace module"]
async fn workspace_discovery_matches_published_partial_mirror_and_link_reporting() {
    use std::os::unix::fs::symlink;

    let module = std::env::var_os("MOLECULE_TEST_GIT_WORKSPACE_JS_MODULE").unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let root = workspace.path();
    let mirror = root.join("rust-incomplete.git");
    let nested = mirror.join("rust-nested worktree");
    fs::create_dir_all(&nested).unwrap();
    git(&mirror, &["init", "--bare", "-b", "rust-main"]);
    fs::remove_dir_all(mirror.join("refs")).unwrap();
    git(&nested, &["init", "-b", "rust-main"]);

    let valid = root.join("rust-mirror.git");
    fs::create_dir(&valid).unwrap();
    git(&valid, &["init", "--bare", "-b", "rust-main"]);
    let outside = tempfile::tempdir().unwrap();
    symlink(outside.path(), root.join("rust-outside")).unwrap();
    symlink(&nested, root.join("rust-inside")).unwrap();
    symlink(outside.path().join("missing"), root.join("rust-dangling")).unwrap();

    let found = discover(root, Options::default()).await.unwrap();
    let repositories = found
        .repositories
        .iter()
        .map(|repo| (repo.path.to_str().unwrap(), repo.bare))
        .collect::<Vec<_>>();
    let unreadable = found
        .unreadable
        .iter()
        .map(|(path, _)| path.to_str().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(
        repositories,
        [
            ("rust-incomplete.git/rust-nested worktree", false),
            ("rust-mirror.git", true)
        ]
    );
    assert_eq!(unreadable, ["rust-incomplete.git", "rust-outside"]);

    let node = tokio::process::Command::new("node")
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/discovery-reference.mjs"
        ))
        .arg(module)
        .arg(root)
        .output()
        .await
        .unwrap();
    assert!(
        node.status.success(),
        "published git-workspace exited with {}",
        node.status
    );
    let reference: serde_json::Value = serde_json::from_slice(&node.stdout).unwrap();
    let paths = repositories
        .into_iter()
        .map(|(path, bare)| serde_json::json!({"path": path, "bare": bare}))
        .collect::<Vec<_>>();
    assert_eq!(
        reference,
        serde_json::json!({"repositories": paths, "unreadable": unreadable})
    );
}
