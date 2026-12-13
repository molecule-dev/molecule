using System.Text.Json;
using System.Text.Json.Nodes;
using Molecule.Utilities;
using Xunit;

namespace Molecule.Tests;

public sealed class GitWorkspaceTests
{
  private static async Task RunGitOk(string cwd, params string[] args)
  {
    var res = await GitWorkspace.ProcessGitExec(args, cwd);
    Assert.True(res.ExitCode == 0, $"git {string.Join(' ', args)} failed: {res.Stderr}");
  }

  private static async Task<(string Root, string App, string Bare)> CreatePolyrepoFixture(string workspace)
  {
    Directory.CreateDirectory(workspace);
    var app = Path.Combine(workspace, "services", "app");
    var bare = Path.Combine(workspace, "mirror.git");
    Directory.CreateDirectory(app);
    Directory.CreateDirectory(bare);

    await RunGitOk(workspace, "init", "-b", "main");
    await RunGitOk(workspace, "config", "user.name", "Test");
    await RunGitOk(workspace, "config", "user.email", "test@example.com");
    await File.WriteAllTextAsync(Path.Combine(workspace, ".gitignore"), "services/\nmirror.git/\n");
    await File.WriteAllTextAsync(Path.Combine(workspace, "README.md"), "root\n");
    await RunGitOk(workspace, "add", "-A");
    await RunGitOk(workspace, "commit", "-m", "init root");

    await RunGitOk(bare, "init", "--bare", "-b", "main");

    await RunGitOk(app, "init", "-b", "main");
    await RunGitOk(app, "config", "user.name", "Test");
    await RunGitOk(app, "config", "user.email", "test@example.com");
    await File.WriteAllTextAsync(Path.Combine(app, "index.txt"), "v1\n");
    await RunGitOk(app, "add", "-A");
    await RunGitOk(app, "commit", "-m", "init app");
    await RunGitOk(app, "remote", "add", "origin", bare);
    await RunGitOk(app, "push", "origin", "main");

    // Add untracked file and set status.showUntrackedFiles=no to verify hermetic pinning
    await RunGitOk(app, "config", "status.showUntrackedFiles", "no");
    await File.WriteAllTextAsync(Path.Combine(app, "uncommitted.txt"), "saved-by-checkpoint");

    return (workspace, app, bare);
  }

  [Fact]
  public async Task PolyrepoDiscoveryCheckpointBundleRestoreAndGateMatchPublishedGitWorkspace()
  {
    var tempBase = Path.Combine(Path.GetTempPath(), $"mol-gitws-{Guid.NewGuid():N}");
    var jsRoot = Path.Combine(tempBase, "js");
    var csRoot = Path.Combine(tempBase, "cs");
    Directory.CreateDirectory(jsRoot);
    Directory.CreateDirectory(csRoot);

    try
    {
      var jsWs = Path.Combine(jsRoot, "ws");
      var (jRoot, jApp, jBare) = await CreatePolyrepoFixture(jsWs);
      var jsBundles = Path.Combine(jsRoot, "bundles");
      var jsReconstruct = Path.Combine(jsRoot, "reconstruct");
      Directory.CreateDirectory(jsBundles);
      Directory.CreateDirectory(jsReconstruct);

      var expected = (await Published.RunJson("git-workspace.mjs", JsonSerializer.Serialize(new
      {
        workspace = jsWs,
        rootRepo = jRoot,
        appRepo = jApp,
        bareRepo = jBare,
        rootBundle = Path.Combine(jsBundles, "root.bundle"),
        appBundle = Path.Combine(jsBundles, "app.bundle"),
        bareBundle = Path.Combine(jsBundles, "bare.bundle"),
        verifyScratch = Path.Combine(jsRoot, "verify-scratch"),
        restorableScratch = Path.Combine(jsRoot, "restorable-scratch"),
        reconstructScratch = jsReconstruct,
        manualRestore = Path.Combine(jsRoot, "manual-restore")
      }))).AsObject();

      var csWs = Path.Combine(csRoot, "ws");
      var (cRoot, cApp, cBare) = await CreatePolyrepoFixture(csWs);
      var csBundles = Path.Combine(csRoot, "bundles");
      var csReconstruct = Path.Combine(csRoot, "reconstruct");
      Directory.CreateDirectory(csBundles);
      Directory.CreateDirectory(csReconstruct);

      GitExec exec = GitWorkspace.ProcessGitExec;
      var discovery = await GitWorkspace.DiscoverReposAsync(exec, csWs);
      Assert.Equal(expected["unreadableCount"]!.GetValue<int>(), discovery.Unreadable.Count);

      var expRepos = expected["repoPaths"]!.AsArray();
      Assert.Equal(expRepos.Count, discovery.Repos.Count);
      for (var i = 0; i < expRepos.Count; i++)
      {
        var er = expRepos[i]!.AsObject();
        Assert.Equal(er["path"]!.GetValue<string>(), discovery.Repos[i].Path);
        Assert.Equal(er["bare"]!.GetValue<bool>(), discovery.Repos[i].Bare);
        Assert.Equal(er["dirty"]!.GetValue<bool>(), discovery.Repos[i].Dirty);
      }

      var checkpointSha = await GitWorkspace.CheckpointRepoAsync(exec, cApp, "chore: archive checkpoint");
      Assert.Equal(expected["hasCheckpointSha"]!.GetValue<bool>(), !string.IsNullOrEmpty(checkpointSha));

      var rootBundle = Path.Combine(csBundles, "root.bundle");
      var appBundle = Path.Combine(csBundles, "app.bundle");
      var bareBundle = Path.Combine(csBundles, "bare.bundle");
      await GitWorkspace.BundleRepoAsync(exec, cRoot, rootBundle);
      await GitWorkspace.BundleRepoAsync(exec, cApp, appBundle);
      await GitWorkspace.BundleRepoAsync(exec, cBare, bareBundle);

      Assert.Equal(expected["headerOk"]!.GetValue<bool>(), await GitWorkspace.VerifyBundleAsync(exec, appBundle, Path.Combine(csRoot, "verify-scratch")));
      Assert.Equal(expected["restorableOk"]!.GetValue<bool>(), await GitWorkspace.VerifyBundleRestorableAsync(exec, appBundle, Path.Combine(csRoot, "restorable-scratch")));
      Assert.Equal(expected["onInWorkspaceRemote"]!.GetValue<bool>(), await GitWorkspace.HeadOnRemoteAsync(exec, cApp, "origin", csWs));
      Assert.Equal(expected["onOffsiteRemote"]!.GetValue<bool>(), await GitWorkspace.HeadOnRemoteAsync(exec, cApp, "origin"));

      var report = await GitWorkspace.VerifyWorkspaceReconstructionAsync(
        exec,
        csWs,
        [
          new ArchivedRepo(".", rootBundle),
          new ArchivedRepo("services/app", appBundle),
          new ArchivedRepo("mirror.git", bareBundle)
        ],
        csReconstruct);
      Assert.Equal(expected["report"]!["ok"]!.GetValue<bool>(), report.Ok);
      Assert.Equal(expected["report"]!["checkedRepos"]!.GetValue<int>(), report.CheckedRepos);
      Assert.Equal(expected["report"]!["mismatches"]!.GetValue<int>(), report.Mismatches.Count);

      var manualRestore = Path.Combine(csRoot, "manual-restore");
      await GitWorkspace.RestoreRepoAsync(exec, appBundle, manualRestore, new RestoreRepoOptions(HeadBranch: "main"));
      var restoredFile = await File.ReadAllTextAsync(Path.Combine(manualRestore, "uncommitted.txt"));
      Assert.Equal(expected["restoredFile"]!.GetValue<string>(), restoredFile);
    }
    finally
    {
      if (Directory.Exists(tempBase)) Directory.Delete(tempBase, recursive: true);
    }
  }
}
