"""Native disposable repositories, scoped bundles, and checkout comparison."""

import shutil

import pytest
from molecule_api.git_workspace import GitWorkspace, GitWorkspaceError, local_git

pytestmark = pytest.mark.skipif(
    shutil.which("git") is None, reason="Requires native Git"
)


async def git(root, *args):
    result = await local_git(args, root)
    assert result.code == 0, f"Git fixture operation {args[0]} failed"
    return result.stdout.strip()


async def initialize(root):
    root.mkdir()
    await git(root, "init", "-b", "main")
    await git(root, "config", "user.name", "Molecule Fixture")
    await git(root, "config", "user.email", "fixture@example.test")


async def test_original_and_python_restore_each_others_native_bundles(
    tmp_path, run_original_provider
):
    workspace, scratch = tmp_path / "workspace", tmp_path / "scratch"
    workspace.mkdir()
    scratch.mkdir()
    repo = workspace / "project with spaces"
    await initialize(repo)
    (repo / "tracked.txt").write_bytes(b"contents\n")
    (repo / "pointer").symlink_to("tracked.txt")
    service = GitWorkspace()
    head = await service.checkpoint_repo(repo, "Shared fixture")
    await git(repo, "branch", "archive")
    await git(repo, "tag", "release")
    python_bundle, node_bundle = scratch / "python.bundle", scratch / "node.bundle"
    await service.bundle_repo(repo, python_bundle)
    truncated = scratch / "truncated.bundle"
    truncated.write_bytes(python_bundle.read_bytes()[:64])
    observed = await service.discover_repos(workspace)
    archive = [{"repoPath": repo.name, "bundlePath": str(python_bundle)}]
    reference = await run_original_provider(
        "utilities/git-workspace",
        """
        const {execFile} = await import('node:child_process');
        const fs = await import('node:fs/promises');
        const {join} = await import('node:path');
        const exec = (args,options={}) => new Promise((resolve,reject) => {
          execFile('git',args,{cwd:options.cwd??data.scratch,maxBuffer:4*1024*1024},
            (error,stdout,stderr)=> {
              if (error && typeof error.code !== 'number') return reject(error);
              resolve({exitCode:error?.code??0,stdout,stderr});
            });
        });
        const discovery = await provider.discoverRepos(exec,data.workspace);
        const header = await provider.verifyBundle(exec,data.pythonBundle,join(data.scratch,'node-verify'));
        const broken = await provider.verifyBundleRestorable(exec,data.truncated,join(data.scratch,'node-broken'));
        const healthy = await provider.verifyWorkspaceReconstruction(exec,data.workspace,data.archives,data.scratch);
        const restored = join(data.scratch,'node-restore');
        await provider.restoreRepo(exec,data.pythonBundle,restored,{headBranch:'archive'});
        const ref = (await exec(['rev-parse','refs/tags/release'],{cwd:restored})).stdout.trim();
        const branch = (await exec(['branch','--show-current'],{cwd:restored})).stdout.trim();
        const file = await fs.readFile(join(restored,'tracked.txt'),'utf8');
        const link = await fs.readlink(join(restored,'pointer'));
        await provider.bundleRepo(exec,data.repo,data.nodeBundle);
        await exec(['update-index','--assume-unchanged','tracked.txt'],{cwd:data.repo});
        const hiddenScratch = join(data.scratch,'node-hidden');
        await fs.mkdir(hiddenScratch);
        const hidden = await provider.verifyWorkspaceReconstruction(exec,data.workspace,data.archives,hiddenScratch);
        process.stdout.write(JSON.stringify({discovery,header,broken,healthy,ref,branch,file,link,
          hidden:hidden.mismatches.map(({kind,path})=>[kind,path])}));
        """,
        {
            "workspace": str(workspace),
            "repo": str(repo),
            "scratch": str(scratch),
            "pythonBundle": str(python_bundle),
            "nodeBundle": str(node_bundle),
            "truncated": str(truncated),
            "archives": archive,
        },
    )
    restored = scratch / "python-restore"
    await service.restore_repo(node_bundle, restored, head_branch="archive")
    assert await git(restored, "rev-parse", "refs/tags/release") == head
    assert await git(restored, "branch", "--show-current") == "archive"
    assert (restored / "tracked.txt").read_bytes() == b"contents\n"
    assert (restored / "pointer").readlink().as_posix() == "tracked.txt"
    broken = await service.verify_bundle_restorable(
        truncated, scratch / "python-broken"
    )
    assert not broken
    hidden = await service.verify_workspace_reconstruction(workspace, archive, scratch)
    assert not hidden["ok"]
    assert reference == {
        "discovery": observed,
        "header": await service.verify_bundle(node_bundle, scratch / "python-verify"),
        "broken": broken,
        "healthy": {"ok": True, "mismatches": [], "checkedRepos": 1},
        "ref": head,
        "branch": "archive",
        "file": "contents\n",
        "link": "tracked.txt",
        "hidden": [[item["kind"], item["path"]] for item in hidden["mismatches"]],
    }


async def test_native_checkpoint_refs_restore_and_reconstruction(tmp_path):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    repo, scratch = workspace / "project", tmp_path / "scratch"
    scratch.mkdir()
    await initialize(repo)
    (repo / "app.txt").write_text("first line\n")
    (repo / "link").symlink_to("app.txt")
    service = GitWorkspace()
    head = await service.checkpoint_repo(repo, "Record the original fixture")
    assert head is not None
    assert await service.checkpoint_repo(repo, "No pending changes") is None
    await git(repo, "tag", "fixture")
    await git(repo, "branch", "feature")
    observed = await service.discover_repos(workspace)
    assert observed["unreadable"] == []
    assert [
        (item["path"], item["headSha"], item["branch"], item["dirty"])
        for item in observed["repos"]
    ] == [
        ("project", head, "main", False),
    ]
    bundle = tmp_path / "project.bundle"
    await service.bundle_repo(repo, bundle)
    assert await service.verify_bundle(bundle, scratch / "verify")
    restored = scratch / "restored"
    await service.restore_repo(bundle, restored, head_branch="feature")
    assert await git(restored, "branch", "--show-current") == "feature"
    assert await git(restored, "rev-parse", "refs/tags/fixture") == head
    assert (restored / "app.txt").read_text() == "first line\n"
    assert (restored / "link").is_symlink()
    archived = [{"repoPath": "project", "bundlePath": str(bundle)}]
    assert await service.verify_workspace_reconstruction(
        workspace, archived, scratch
    ) == {
        "ok": True,
        "mismatches": [],
        "checkedRepos": 1,
    }
    (workspace / "outside.txt").write_text("Workspace-only data")
    (repo / "app.txt").write_text("changed\n")
    report = await service.verify_workspace_reconstruction(workspace, archived, scratch)
    assert not report["ok"]
    assert {mismatch["kind"] for mismatch in report["mismatches"]} == {
        "uncommitted-work",
        "content-mismatch",
        "unarchived-file",
    }
    with pytest.raises(ValueError, match="empty destination"):
        await service.restore_repo(bundle, restored)


async def test_detached_bundles_bare_repositories_and_offsite_probe(tmp_path):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    repo = workspace / "main"
    await initialize(repo)
    service = GitWorkspace()
    (repo / "first").write_text("fixture")
    head = await service.checkpoint_repo(repo, "Fixture commit")
    local, external = workspace / "mirror.git", tmp_path / "external.git"
    for name, mirror in (("local", local), ("offsite", external)):
        await git(workspace, "init", "--bare", str(mirror))
        await git(repo, "remote", "add", name, str(mirror))
        await git(repo, "push", name, "main")
    assert not await service.head_on_remote(repo, "local", workspace_root=workspace)
    assert await service.head_on_remote(repo, "offsite", workspace_root=workspace)
    observed = await service.discover_repos(workspace)
    mirror = next(item for item in observed["repos"] if item["path"] == "mirror.git")
    assert mirror["bare"] and not mirror["dirty"]
    assert not observed["unreadable"]
    with pytest.raises(ValueError, match="bare"):
        await service.checkpoint_repo(local, "Unsupported on mirrors")
    await git(repo, "checkout", "--detach", "HEAD")
    (repo / "detached").write_text("independent fixture")
    detached = await service.checkpoint_repo(repo, "Independent HEAD")
    assert detached != head
    bundle = tmp_path / "detached.bundle"
    await service.bundle_repo(repo, bundle)
    restored = tmp_path / "restore-detached"
    await service.restore_repo(bundle, restored, detached_head=True)
    assert await git(restored, "rev-parse", "HEAD") == detached
    assert await git(restored, "branch", "--show-current") == ""
    broken = tmp_path / "broken.bundle"
    broken.write_bytes(bundle.read_bytes()[:64])
    assert not await service.verify_bundle_restorable(
        broken, tmp_path / "broken-destination"
    )
    assert not await service.head_on_remote(repo, "offsite", workspace_root=workspace)
    empty = workspace / "empty.git"
    await git(workspace, "init", "--bare", str(empty))
    with pytest.raises(GitWorkspaceError, match="bundle"):
        await service.bundle_repo(empty, tmp_path / "empty.bundle")


async def test_checkpoint_accepts_unused_global_filters_and_refuses_active_filters(
    tmp_path, monkeypatch
):
    global_config = tmp_path / "global-git-config"
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", str(global_config))
    global_config.write_text(
        '[filter "fixture"]\n\tclean = false\n\tsmudge = false\n\trequired = true\n'
    )
    repo = tmp_path / "scoped"
    await initialize(repo)
    (repo / "ordinary.txt").write_text("unchanged by the global filter\n")
    service = GitWorkspace()
    original = await service.checkpoint_repo(repo, "Store the ordinary file")
    assert original is not None
    (repo / ".gitattributes").write_text("*.asset filter=fixture\n")
    (repo / "fixture.asset").write_text("requires its configured filter\n")
    with pytest.raises(ValueError, match="configured Git filters"):
        await service.checkpoint_repo(repo, "Refuse the active filter")
    assert await git(repo, "rev-parse", "HEAD") == original
    assert not await git(repo, "diff", "--cached", "--name-only")
