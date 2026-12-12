use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    time::Duration,
};

use molecule_api_git_workspace::{
    ArchivedRepository, Error, Git, MismatchKind, Options, ReconstructionReport, RestoreHead,
    Unreadable, discover, parse_porcelain_z,
};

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
async fn workspace_reconstruction_checks_hidden_changes_and_nested_mirrors() {
    workspace_reconstruction_contract(false).await;
}

#[tokio::test]
#[ignore = "requires the pinned published Molecule git-workspace module"]
async fn workspace_reconstruction_matches_published_gate() {
    workspace_reconstruction_contract(true).await;
}

async fn workspace_reconstruction_contract(compare_published: bool) {
    let sandbox = tempfile::Builder::new()
        .prefix("rust-git-workspace-")
        .tempdir()
        .unwrap();
    let root = sandbox.path().join("rust-workspace");
    let work = root.join("rust-app");
    fs::create_dir_all(&work).unwrap();
    git(&work, &["init", "-b", "rust-main"]);
    let tracked = work.join("rust-content.txt");
    fs::write(&tracked, b"rust committed fixture\n").unwrap();
    git(&work, &["add", "rust-content.txt"]);
    git(&work, &["commit", "-m", "Rust known workspace"]);
    git(&root, &["clone", "--bare", "rust-app", "rust-mirror.git"]);
    git(&root, &["init", "--bare", "rust-empty.git"]);
    let provider = Git::new("/usr/bin/git".into(), Duration::from_secs(5)).unwrap();
    let discovery = discover(&root, Options::default()).await.unwrap();
    let mut archives = Vec::new();
    for repo in discovery.repositories {
        if repo.path == Path::new("rust-empty.git") {
            continue;
        }
        let bundle = sandbox.path().join(repo.path.with_extension("bundle"));
        provider.bundle_repo(&repo, &bundle).await.unwrap();
        archives.push(ArchivedRepository {
            repository: repo.path,
            bundle,
        });
    }

    let clean = provider
        .verify_workspace_reconstruction(&root, &archives)
        .await
        .unwrap();
    assert!(clean.is_complete(), "{:?}", clean.mismatches);
    assert_eq!(clean.checked_repositories, 2);
    if compare_published {
        compare_reconstruction(&root, &archives, &clean, sandbox.path());
    }

    git(
        &work,
        &["update-index", "--assume-unchanged", "rust-content.txt"],
    );
    fs::write(&tracked, b"rust deliberately hidden fixture\n").unwrap();
    fs::write(work.join("rust-untracked.txt"), b"rust untracked fixture\n").unwrap();
    git(&work, &["branch", "rust-added-after-archive"]);
    git(
        &root,
        &[
            "clone",
            "--bare",
            "rust-app",
            "rust-mirror.git/objects/rust-nested.git",
        ],
    );
    let dirty = provider
        .verify_workspace_reconstruction(&root, &archives)
        .await
        .unwrap();
    assert!(!dirty.is_complete());
    assert_eq!(dirty.checked_repositories, 2);
    for (kind, path) in [
        (
            MismatchKind::UnattestableContent,
            "rust-app/rust-content.txt",
        ),
        (MismatchKind::UncommittedWork, "rust-app"),
        (MismatchKind::Reference, "rust-app"),
        (
            MismatchKind::UnarchivedRepository,
            "rust-mirror.git/objects/rust-nested.git",
        ),
    ] {
        assert!(
            dirty
                .mismatches
                .iter()
                .any(|mismatch| mismatch.kind == kind && mismatch.path == Path::new(path)),
            "{:?}",
            dirty.mismatches
        );
    }
    assert_eq!(
        fs::read(&tracked).unwrap(),
        b"rust deliberately hidden fixture\n"
    );
    if compare_published {
        compare_reconstruction(&root, &archives, &dirty, sandbox.path());
    }

    let corrupt = sandbox.path().join("rust-corrupt.bundle");
    fs::write(&corrupt, b"rust corrupt bundle fixture").unwrap();
    archives[0].bundle = corrupt;
    let incomplete = provider
        .verify_workspace_reconstruction(&root, &archives)
        .await
        .unwrap();
    assert_eq!(incomplete.checked_repositories, 1);
    assert!(
        incomplete
            .mismatches
            .iter()
            .any(|mismatch| mismatch.kind == MismatchKind::UnrestorableBundle)
    );
    if compare_published {
        compare_reconstruction(&root, &archives, &incomplete, sandbox.path());
    }
}

fn compare_reconstruction(
    root: &Path,
    archives: &[ArchivedRepository],
    actual: &ReconstructionReport,
    scratch: &Path,
) {
    let scratch = tempfile::Builder::new()
        .prefix("rust-node-restore-")
        .tempdir_in(scratch)
        .unwrap();
    let archives: Vec<_> = archives.iter().map(|archive| {
        serde_json::json!({"repoPath": archive.repository, "bundlePath": archive.bundle})
    }).collect();
    let module = std::env::var_os("MOLECULE_TEST_GIT_WORKSPACE_JS_MODULE").unwrap();
    let output = Command::new("node")
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap())
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/discovery-reference.mjs"
        ))
        .arg(module)
        .arg(root)
        .arg("reconstruction")
        .arg(scratch.path())
        .arg(serde_json::to_string(&archives).unwrap())
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "published reconstruction fixture failed"
    );
    let expected: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    let mut mismatches: Vec<_> = actual
        .mismatches
        .iter()
        .map(|mismatch| format!("{} {}", mismatch.kind.as_str(), mismatch.path.display()))
        .collect();
    mismatches.sort();
    assert_eq!(
        serde_json::json!({
            "ok": actual.is_complete(),
            "checkedRepos": actual.checked_repositories,
            "mismatches": mismatches,
        }),
        expected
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
    for (reference, fixture) in expected
        .iter()
        .zip([complete, truncated, incremental, invalid])
    {
        assert_eq!(
            provider.verify_bundle(&fixture).await.is_ok(),
            reference["header"]
        );
    }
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
    provider.verify_bundle(&bundle).await.unwrap();
    let destination = root.path().join("rust-restored-sha256");
    provider
        .restore_repo(&bundle, &destination, RestoreHead::Detached)
        .await
        .unwrap();
    assert_eq!(
        git(&destination, &["rev-parse", "--show-object-format"]),
        b"sha256\n"
    );
    assert_eq!(
        git(&repository, &["rev-parse", "HEAD"]),
        git(&destination, &["rev-parse", "HEAD"])
    );
}

async fn restored_workspaces() -> tempfile::TempDir {
    let root = tempfile::tempdir().unwrap();
    let source = root.path().join("rust-source");
    fs::create_dir(&source).unwrap();
    git(&source, &["init", "-b", "rust-main"]);
    let note = source.join("rust-file with space.txt");
    fs::write(&note, b"Rust original checkpoint\n").unwrap();
    git(&source, &["add", "--", "rust-file with space.txt"]);
    git(&source, &["commit", "-m", "Rust checkpoint"]);
    git(&source, &["branch", "rust-aaa"]);
    git(&source, &["tag", "rust-marker"]);
    git(&source, &["notes", "add", "-m", "Rust archived note"]);
    git(
        &source,
        &["update-ref", "refs/remotes/rust-remote/rust-main", "HEAD"],
    );
    fs::write(&note, b"Rust newest stash\n").unwrap();
    git(&source, &["stash", "push", "-m", "Rust newest stash"]);
    let discovery = discover(root.path(), Options::default()).await.unwrap();
    let provider = Git::new("/usr/bin/git".into(), Duration::from_secs(5)).unwrap();
    let worktree = root.path().join("rust-worktree.bundle");
    provider
        .bundle_repo(&discovery.repositories[0], &worktree)
        .await
        .unwrap();
    let rust_branch = root.path().join("rust-native-branch");
    fs::create_dir(&rust_branch).unwrap();
    provider
        .restore_repo(
            &worktree,
            &rust_branch,
            RestoreHead::Branch("rust-main".into()),
        )
        .await
        .unwrap();
    let rust_detached = root.path().join("rust-native-detached");
    provider
        .restore_repo(&worktree, &rust_detached, RestoreHead::Detached)
        .await
        .unwrap();
    let rust_automatic = root.path().join("rust-native-automatic");
    provider
        .restore_repo(&worktree, &rust_automatic, RestoreHead::Automatic)
        .await
        .unwrap();
    assert_eq!(
        git(&rust_branch, &["rev-parse", "--abbrev-ref", "HEAD"]),
        b"rust-main\n"
    );
    assert_eq!(
        git(&rust_detached, &["rev-parse", "--abbrev-ref", "HEAD"]),
        b"HEAD\n"
    );
    assert_eq!(
        git(&rust_automatic, &["rev-parse", "--abbrev-ref", "HEAD"]),
        b"rust-aaa\n"
    );
    for destination in [&rust_branch, &rust_detached, &rust_automatic] {
        assert_eq!(git(destination, &["show-ref"]), git(&source, &["show-ref"]));
        assert_eq!(
            git(destination, &["rev-parse", "HEAD"]),
            git(&source, &["rev-parse", "HEAD"])
        );
        assert_eq!(git(destination, &["remote"]), b"");
        assert_eq!(
            fs::read(destination.join("rust-file with space.txt")).unwrap(),
            b"Rust original checkpoint\n"
        );
        assert!(git(destination, &["status", "--porcelain"]).is_empty());
    }

    let protected = root.path().join("rust-protected");
    fs::create_dir(&protected).unwrap();
    fs::write(protected.join("rust-keep.txt"), b"existing data\n").unwrap();
    assert_eq!(
        provider
            .restore_repo(&worktree, &protected, RestoreHead::Automatic)
            .await,
        Err(Error::ExistingDestination)
    );
    assert_eq!(
        fs::read(protected.join("rust-keep.txt")).unwrap(),
        b"existing data\n"
    );
    let missing_branch = root.path().join("rust-native-missing-branch");
    assert_eq!(
        provider
            .restore_repo(
                &worktree,
                &missing_branch,
                RestoreHead::Branch("rust-missing".into())
            )
            .await,
        Err(Error::InvalidRestoreHead)
    );
    assert!(!missing_branch.exists());

    git(&source, &["symbolic-ref", "HEAD", "refs/heads/rust-unborn"]);
    let unborn = root.path().join("rust-unborn.bundle");
    provider
        .bundle_repo(&discovery.repositories[0], &unborn)
        .await
        .unwrap();
    let rust_unborn = root.path().join("rust-native-unborn");
    provider
        .restore_repo(
            &unborn,
            &rust_unborn,
            RestoreHead::Branch("refs/heads/rust-unborn".into()),
        )
        .await
        .unwrap();
    assert_eq!(
        git(&rust_unborn, &["symbolic-ref", "HEAD"]),
        b"refs/heads/rust-unborn\n"
    );
    assert_eq!(
        git(&rust_unborn, &["show-ref"]),
        git(&source, &["show-ref"])
    );
    assert!(!rust_unborn.join("rust-file with space.txt").exists());
    assert!(git(&rust_unborn, &["ls-files"]).is_empty());
    root
}

#[tokio::test]
async fn workspace_restores_all_refs_and_explicit_head_states_without_overwriting_files() {
    restored_workspaces().await;
}

#[tokio::test]
#[ignore = "requires the published Molecule git-workspace module"]
async fn workspace_restore_matches_published_branches_detached_head_and_unborn_head() {
    let workspace = restored_workspaces().await;
    let root = workspace.path();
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
        .arg("restore")
        .output()
        .await
        .unwrap();
    assert!(
        output.status.success(),
        "published Git restore fixture failed"
    );
    let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(report["restored"], 3);
    for state in ["branch", "detached", "unborn"] {
        let native = root.join(format!("rust-native-{state}"));
        let reference = root.join(format!("rust-node-{state}"));
        assert_eq!(git(&native, &["show-ref"]), git(&reference, &["show-ref"]));
        assert_eq!(
            fs::read(native.join(".git/HEAD")).unwrap(),
            fs::read(reference.join(".git/HEAD")).unwrap()
        );
        assert_eq!(
            git(&native, &["ls-files", "-s"]),
            git(&reference, &["ls-files", "-s"])
        );
        assert_eq!(git(&native, &["remote"]), git(&reference, &["remote"]));
    }
}

#[cfg(unix)]
#[tokio::test]
#[ignore = "requires the published Molecule git-workspace module"]
async fn remote_head_checks_match_live_offsite_and_workspace_mirror_behavior() {
    use std::os::unix::fs::symlink;

    let fixture = tempfile::tempdir().unwrap();
    let parent = fixture.path();
    let workspace = parent.join("rust-workspace");
    let app = workspace.join("rust-app");
    fs::create_dir_all(&app).unwrap();
    git(&app, &["init", "-b", "rust-main"]);
    fs::write(
        app.join("rust-note.txt"),
        b"Rust local remote verification\n",
    )
    .unwrap();
    git(&app, &["add", "rust-note.txt"]);
    git(&app, &["commit", "-m", "Rust local remote fixture"]);
    git(
        &workspace,
        &["clone", "--bare", "rust-app", "rust-local.git"],
    );
    git(
        parent,
        &[
            "clone",
            "--bare",
            "rust-workspace/rust-app",
            "rust outside.git",
        ],
    );
    git(parent, &["init", "--bare", "rust-stale.git"]);
    symlink(
        workspace.join("rust-local.git"),
        parent.join("rust-link.git"),
    )
    .unwrap();
    symlink(&workspace, parent.join("rust-root-alias")).unwrap();
    let file_url = url::Url::from_file_path(parent.join("rust outside.git")).unwrap();
    let sources = [
        ("rust-outside", "../../rust outside.git", true),
        ("rust-file", file_url.as_str(), true),
        ("rust-inside", "../rust-local.git", false),
        ("rust-link", "../../rust-link.git", false),
        ("rust-stale", "../../rust-stale.git", false),
        ("rust-missing", "../../rust-missing.git", false),
    ];
    for (remote, target, _) in sources {
        git(&app, &["remote", "add", remote, target]);
    }
    git(
        &app,
        &["update-ref", "refs/remotes/rust-stale/rust-main", "HEAD"],
    );
    let discovery = discover(&workspace, Options::default()).await.unwrap();
    let repo = discovery
        .repositories
        .iter()
        .find(|repo| repo.path == Path::new("rust-app"))
        .unwrap();
    let provider = Git::new("/usr/bin/git".into(), Duration::from_secs(5)).unwrap();
    let mut observed = serde_json::Map::new();
    for (remote, _, expected) in sources {
        let result = provider.head_on_remote(repo, remote, &workspace).await;
        assert_eq!(result, expected, "{remote}");
        observed.insert(remote.to_owned(), serde_json::Value::Bool(result));
    }
    assert!(
        !provider
            .head_on_remote(repo, "rust-inside", &parent.join("rust-root-alias"))
            .await
    );
    assert!(
        provider
            .head_on_remote(repo, "rust-outside", &parent.join("rust-root-alias"))
            .await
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
        .arg(parent)
        .arg("remote")
        .output()
        .await
        .unwrap();
    assert!(output.status.success(), "published Git remote check failed");
    let reference: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(serde_json::Value::Object(observed), reference);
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

#[cfg(unix)]
#[tokio::test]
async fn checkpoint_repo_defeats_hooks_filters_bare_config_and_refuses_mid_operation() {
    use std::os::unix::fs::PermissionsExt;

    let sandbox = tempfile::tempdir().unwrap();
    let root = sandbox.path();
    let repo_dir = root.join("app");
    fs::create_dir(&repo_dir).unwrap();
    git(&repo_dir, &["init", "-b", "main"]);
    fs::write(repo_dir.join(".gitignore"), b"ignored.log\n").unwrap();
    fs::write(repo_dir.join("seed.txt"), b"seed\n").unwrap();
    git(&repo_dir, &["add", ".gitignore", "seed.txt"]);
    git(&repo_dir, &["commit", "-m", "initial"]);

    // Adversarial config: hide untracked files, fake bare=true, install failing prepare-commit-msg hook,
    // and configure a broken required content filter.
    git(&repo_dir, &["config", "status.showUntrackedFiles", "no"]);
    git(&repo_dir, &["config", "core.bare", "true"]);
    let hooks_dir = repo_dir.join(".githooks");
    fs::create_dir(&hooks_dir).unwrap();
    let hook = hooks_dir.join("prepare-commit-msg");
    fs::write(&hook, b"#!/bin/sh\nexit 1\n").unwrap();
    fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
    git(
        &repo_dir,
        &["config", "core.hooksPath", hooks_dir.to_str().unwrap()],
    );
    git(
        &repo_dir,
        &["config", "filter.lfs.process", "/nonexistent/git-lfs"],
    );
    git(
        &repo_dir,
        &["config", "filter.lfs.clean", "/nonexistent/git-lfs clean"],
    );
    git(
        &repo_dir,
        &["config", "filter.lfs.smudge", "/nonexistent/git-lfs smudge"],
    );
    git(&repo_dir, &["config", "filter.lfs.required", "true"]);
    fs::write(repo_dir.join(".gitattributes"), b"*.bin filter=lfs\n").unwrap();

    // Also create a bare repo to verify checkpoint rejects bare repos.
    git(root, &["clone", "--bare", "app", "mirror.git"]);

    let provider = Git::new("/usr/bin/git".into(), Duration::from_secs(10)).unwrap();
    let discovered = discover(root, Options::default()).await.unwrap();
    let app_repo = discovered
        .repositories
        .iter()
        .find(|r| r.path == Path::new("app"))
        .unwrap();
    let bare_repo = discovered
        .repositories
        .iter()
        .find(|r| r.path == Path::new("mirror.git"))
        .unwrap();

    assert_eq!(
        provider.checkpoint_repo(app_repo, "   ").await,
        Err(Error::EmptyMessage)
    );
    assert_eq!(
        provider.checkpoint_repo(bare_repo, "checkpoint").await,
        Err(Error::BareRepository)
    );

    // Mid-operation check refuses MERGE_HEAD.
    let merge_head = repo_dir.join(".git/MERGE_HEAD");
    fs::write(&merge_head, b"deadbeef\n").unwrap();
    assert_eq!(
        provider.checkpoint_repo(app_repo, "checkpoint").await,
        Err(Error::OperationInProgress)
    );
    fs::remove_file(&merge_head).unwrap();

    // Add untracked tracked-to-be binary file + ignored file.
    fs::write(repo_dir.join("payload.bin"), b"raw-binary-bytes").unwrap();
    fs::write(repo_dir.join("ignored.log"), b"should-stay-ignored\n").unwrap();

    let committed = provider
        .checkpoint_repo(app_repo, "chore: archive checkpoint")
        .await
        .unwrap();
    let sha = committed.expect("dirty repo must produce a checkpoint commit");
    assert_eq!(sha.len(), 40);
    // Fallback author identity used since repo has no user.name / user.email.
    let author = String::from_utf8(git(
        &repo_dir,
        &[
            "-c",
            "core.bare=false",
            "--work-tree",
            repo_dir.to_str().unwrap(),
            "log",
            "-1",
            "--format=%an <%ae>",
        ],
    ))
    .unwrap();
    assert_eq!(
        author.trim(),
        "molecule.dev archiver <archiver@molecule.dev>"
    );
    // Ignored file was not staged; payload.bin was staged.
    let tracked = String::from_utf8(git(
        &repo_dir,
        &[
            "-c",
            "core.bare=false",
            "--work-tree",
            repo_dir.to_str().unwrap(),
            "ls-files",
        ],
    ))
    .unwrap();
    assert!(tracked.contains("payload.bin"));
    assert!(!tracked.contains("ignored.log"));

    // Clean tree returns Ok(None).
    assert_eq!(
        provider
            .checkpoint_repo(app_repo, "chore: second checkpoint")
            .await
            .unwrap(),
        None
    );

    // Bundling + reconstruction gate passes even with core.bare=true and broken filter.lfs!
    let app_bundle = sandbox.path().join("app.bundle");
    let mirror_bundle = sandbox.path().join("mirror.bundle");
    provider.bundle_repo(app_repo, &app_bundle).await.unwrap();
    provider
        .bundle_repo(bare_repo, &mirror_bundle)
        .await
        .unwrap();
    let report = provider
        .verify_workspace_reconstruction(
            root,
            &[
                ArchivedRepository {
                    repository: PathBuf::from("app"),
                    bundle: app_bundle,
                },
                ArchivedRepository {
                    repository: PathBuf::from("mirror.git"),
                    bundle: mirror_bundle,
                },
            ],
        )
        .await
        .unwrap();
    assert!(report.is_complete(), "{:?}", report.mismatches);
}

#[tokio::test]
async fn discover_repos_describes_metadata_remotes_and_nested_skipped_repos() {
    let sandbox = tempfile::tempdir().unwrap();
    let root = sandbox.path();
    let app = root.join("service");
    fs::create_dir(&app).unwrap();
    git(&app, &["init", "-b", "main"]);
    fs::write(app.join("README.md"), b"hello\n").unwrap();
    git(&app, &["add", "README.md"]);
    git(&app, &["commit", "-m", "init"]);
    git(
        &app,
        &[
            "remote",
            "add",
            "origin",
            "https://example.test/org/service.git",
        ],
    );
    git(&app, &["update-ref", "refs/remotes/origin/main", "HEAD"]);
    // Stale tracking ref for a removed remote must NOT appear in remotes_containing_head.
    git(&app, &["update-ref", "refs/remotes/removed/main", "HEAD"]);
    fs::write(app.join("untracked.txt"), b"wip\n").unwrap();

    // Nested repo 2 levels inside skipped node_modules (@scope/pkg/.git) must be reported.
    let vendored = root.join("node_modules/@scope/vendored");
    fs::create_dir_all(&vendored).unwrap();
    git(&vendored, &["init", "-b", "main"]);

    let provider = Git::new("/usr/bin/git".into(), Duration::from_secs(10)).unwrap();
    let discovery = provider
        .discover_repos(root, Options::default())
        .await
        .unwrap();
    assert_eq!(discovery.repositories.len(), 1);
    let desc = &discovery.repositories[0];
    assert_eq!(desc.path, Path::new("service"));
    assert_eq!(desc.branch.as_deref(), Some("main"));
    assert!(desc.head_sha.as_ref().is_some_and(|sha| sha.len() == 40));
    assert!(!desc.bare);
    assert!(desc.dirty);
    assert!(desc.head_on_remote_tracking_ref);
    assert_eq!(desc.remotes_containing_head, ["origin"]);
    assert_eq!(desc.remotes.len(), 1);
    assert_eq!(desc.remotes[0].name, "origin");
    assert_eq!(desc.remotes[0].url, "https://example.test/org/service.git");
    assert!(discovery.unreadable.iter().any(|(path, reason)| {
        path == Path::new("node_modules/@scope/vendored")
            && *reason == Unreadable::Skipped
            && reason.as_str() == "skipped-directory"
    }));
}

#[cfg(unix)]
#[tokio::test]
async fn head_on_remote_and_bundle_integrity_enforce_fail_closed_and_containment() {
    use std::os::unix::fs::symlink;

    let fixture = tempfile::tempdir().unwrap();
    let parent = fixture.path();
    let workspace = parent.join("ws");
    let app = workspace.join("app");
    fs::create_dir_all(&app).unwrap();
    git(&app, &["init", "-b", "main"]);
    fs::write(app.join("note.txt"), b"v1\n").unwrap();
    git(&app, &["add", "note.txt"]);
    git(&app, &["commit", "-m", "v1"]);
    let first_sha = String::from_utf8(git(&app, &["rev-parse", "HEAD"])).unwrap();

    git(&workspace, &["clone", "--bare", "app", "inside.git"]);
    git(parent, &["clone", "--bare", "ws/app", "outside.git"]);
    git(parent, &["init", "--bare", "empty-remote.git"]);
    symlink(workspace.join("inside.git"), parent.join("link-inside.git")).unwrap();

    let file_url = url::Url::from_file_path(parent.join("outside.git")).unwrap();
    for (name, url) in [
        ("outside", "../../outside.git"),
        ("outside-file", file_url.as_str()),
        ("inside", "../inside.git"),
        ("link-inside", "../../link-inside.git"),
        ("stale", "../../empty-remote.git"),
        ("missing", "../../does-not-exist.git"),
    ] {
        git(&app, &["remote", "add", name, url]);
    }
    git(&app, &["update-ref", "refs/remotes/stale/main", "HEAD"]);

    let provider = Git::new("/usr/bin/git".into(), Duration::from_secs(10)).unwrap();
    let discovery = discover(&workspace, Options::default()).await.unwrap();
    let repo = discovery
        .repositories
        .iter()
        .find(|r| r.path == Path::new("app"))
        .unwrap();

    assert!(provider.head_on_remote(repo, "outside", &workspace).await);
    assert!(
        provider
            .head_on_remote(repo, "outside-file", &workspace)
            .await
    );
    assert!(!provider.head_on_remote(repo, "inside", &workspace).await);
    assert!(
        !provider
            .head_on_remote(repo, "link-inside", &workspace)
            .await
    );
    assert!(!provider.head_on_remote(repo, "stale", &workspace).await);
    assert!(!provider.head_on_remote(repo, "missing", &workspace).await);

    // Bundle integrity: complete succeeds, truncated fails restorable (even if header passes),
    // incremental & invalid fail both.
    let complete = parent.join("complete.bundle");
    provider.bundle_repo(repo, &complete).await.unwrap();
    let raw = fs::read(&complete).unwrap();
    let truncated = parent.join("truncated.bundle");
    fs::write(&truncated, &raw[..raw.len() - 16]).unwrap();
    git(&app, &["commit", "--allow-empty", "-m", "v2"]);
    let incremental = parent.join("incremental.bundle");
    git(
        &app,
        &[
            "bundle",
            "create",
            incremental.to_str().unwrap(),
            "refs/heads/main",
            &format!("^{}", first_sha.trim()),
        ],
    );
    let invalid = parent.join("invalid.bundle");
    fs::write(&invalid, b"not a bundle\n").unwrap();

    assert!(provider.verify_bundle(&complete).await.is_ok());
    assert!(provider.verify_bundle_restorable(&complete).await.is_ok());
    assert_eq!(
        provider.verify_bundle_restorable(&truncated).await,
        Err(Error::InvalidBundle)
    );
    assert_eq!(
        provider.verify_bundle(&incremental).await,
        Err(Error::InvalidBundle)
    );
    assert_eq!(
        provider.verify_bundle_restorable(&incremental).await,
        Err(Error::InvalidBundle)
    );
    assert_eq!(
        provider.verify_bundle(&invalid).await,
        Err(Error::InvalidBundle)
    );
    assert_eq!(
        provider.verify_bundle_restorable(&invalid).await,
        Err(Error::InvalidBundle)
    );
}
