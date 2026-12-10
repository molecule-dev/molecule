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
