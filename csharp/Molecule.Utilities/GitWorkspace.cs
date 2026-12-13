using System.Text.RegularExpressions;

namespace Molecule.Utilities;

public sealed record GitExecResult(string Stdout, string Stderr, int ExitCode);

public delegate Task<GitExecResult> GitExec(IReadOnlyList<string> args, string? cwd = null);

public sealed record GitRemote(string Name, string Url);

public sealed record DiscoveredRepo(
  string Path,
  string? HeadSha,
  string? Branch,
  IReadOnlyList<GitRemote> Remotes,
  bool Bare,
  bool Dirty,
  bool HeadOnRemoteTrackingRef,
  IReadOnlyList<string> RemotesContainingHead);

public sealed record UnreadableRepo(string Path, string Reason);

public sealed record RepoDiscovery(
  IReadOnlyList<DiscoveredRepo> Repos,
  IReadOnlyList<UnreadableRepo> Unreadable);

public sealed record ArchivedRepo(string RepoPath, string BundlePath);

public sealed record ReconstructionMismatch(string Kind, string Path, string Detail);

public sealed record ReconstructionReport(
  bool Ok,
  IReadOnlyList<ReconstructionMismatch> Mismatches,
  int CheckedRepos);

public sealed record DiscoverOptions(
  IReadOnlyList<string>? SkipDirs = null,
  int MaxDepth = 6);

public sealed record RestoreRepoOptions(
  string? HeadBranch = null,
  bool DetachedHead = false);

public static partial class GitWorkspace
{
  private const string NoHooksPath = "/dev/null/molecule-archiver-no-hooks";
  private const string ShellAlias = "molecule-archiver-shell";
  private const string FallbackAuthorName = "molecule.dev archiver";
  private const string FallbackAuthorEmail = "archiver@molecule.dev";
  private const string UnbornPlaceholderBranch = "refs/heads/molecule-restore-unborn";
  private const int SkippedProbeDepth = 2;
  private const int MaxReportedFiles = 25;

  public static readonly IReadOnlyList<string> DefaultSkipDirs =
    ["node_modules", ".git", ".pnpm-store", ".yarn", "bower_components", "__pycache__"];

  private static readonly string[] HermeticConfig =
  [
    "-c", "status.showUntrackedFiles=all",
    "-c", "core.excludesFile=/dev/null",
    "-c", "core.attributesFile=/dev/null",
    "-c", "core.fsmonitor=false",
    "-c", $"core.hooksPath={NoHooksPath}",
    "-c", "core.quotePath=false",
    "-c", "core.precomposeUnicode=false",
    "-c", "core.ignorecase=false",
    "-c", "diff.noprefix=false",
    "-c", "diff.ignoreSubmodules=none"
  ];

  private static readonly (string Entry, string Operation, string HowToFinish)[] InProgressStates =
  [
    ("MERGE_HEAD", "merge", "git merge --continue / git merge --abort"),
    ("REBASE_HEAD", "rebase", "git rebase --continue / git rebase --abort"),
    ("rebase-merge", "interactive or merge-based rebase", "git rebase --continue / git rebase --abort"),
    ("rebase-apply", "rebase or patch application (git am)", "git rebase --abort, or git am --abort"),
    ("CHERRY_PICK_HEAD", "cherry-pick", "git cherry-pick --continue / git cherry-pick --abort"),
    ("BISECT_LOG", "bisect", "git bisect reset")
  ];

  private static readonly string[] BareMarkers = ["HEAD", "objects"];
  private static readonly string[] GitOwnedSubdirectories = ["modules", "worktrees"];

  [GeneratedRegex(@"^([A-Za-z][A-Za-z0-9+.-]*):\/\/")]
  private static partial Regex UrlSchemeRegex();

  [GeneratedRegex(@"\s+\((?:fetch|push)\)\s*$")]
  private static partial Regex RemoteSuffixRegex();

  [GeneratedRegex(@"[\\*?\[\]]")]
  private static partial Regex FindPatternSpecialsRegex();

  public static async Task<GitExecResult> ProcessGitExec(IReadOnlyList<string> args, string? cwd = null)
  {
    var psi = new System.Diagnostics.ProcessStartInfo("git")
    {
      RedirectStandardOutput = true,
      RedirectStandardError = true,
      UseShellExecute = false
    };
    psi.WorkingDirectory = string.IsNullOrEmpty(cwd) ? Path.GetTempPath() : cwd;
    foreach (var arg in args) psi.ArgumentList.Add(arg);
    using var proc = System.Diagnostics.Process.Start(psi)
      ?? throw new InvalidOperationException("Failed to start git process");
    var stdoutTask = proc.StandardOutput.ReadToEndAsync();
    var stderrTask = proc.StandardError.ReadToEndAsync();
    await proc.WaitForExitAsync();
    return new GitExecResult(await stdoutTask, await stderrTask, proc.ExitCode);
  }

  private static string[] PinConfig(IEnumerable<string> args) => [.. HermeticConfig, .. args];

  private static Task<GitExecResult> RunGitAllowFail(GitExec exec, IEnumerable<string> args, string? cwd = null) =>
    exec(PinConfig(args), cwd);

  private static async Task<GitExecResult> RunGit(GitExec exec, IEnumerable<string> args, string? cwd = null)
  {
    var list = args as IReadOnlyList<string> ?? args.ToArray();
    var res = await exec(PinConfig(list), cwd);
    if (res.ExitCode != 0) throw GitError(list, res, cwd);
    return res;
  }

  private static Exception GitError(IReadOnlyList<string> args, GitExecResult result, string? cwd)
  {
    var where = string.IsNullOrEmpty(cwd) ? "" : $" in {cwd}";
    var raw = !string.IsNullOrWhiteSpace(result.Stderr) ? result.Stderr.Trim()
      : !string.IsNullOrWhiteSpace(result.Stdout) ? result.Stdout.Trim() : "(no output)";
    var detail = string.Join(' ', raw.Split('\n').Select(l => l.Trim()).Where(l => l.Length > 0));
    if (detail.Length == 0) detail = "(no output)";
    var rendered = "git " + string.Join(' ', args.Select(a => a.Any(char.IsWhiteSpace) ? $"\"{a}\"" : a));
    return new InvalidOperationException($"{rendered} failed{where} (exit {result.ExitCode}): {detail}");
  }

  private static Task<GitExecResult> RunProgram(GitExec exec, string program, IReadOnlyList<string> args) =>
    exec(PinConfig(["-c", $"alias.{ShellAlias}=!{program}", ShellAlias, .. args]), null);

  private static async Task<string?> RealPathAsync(GitExec exec, string path)
  {
    foreach (var (prog, progArgs) in new (string, string[])[]
    {
      ("readlink", ["-f", "--", path]),
      ("realpath", ["--", path])
    })
    {
      var res = await RunProgram(exec, prog, progArgs);
      var resolved = res.Stdout.TrimEnd('\r', '\n');
      if (res.ExitCode == 0 && resolved.Length > 0) return resolved;
    }
    return null;
  }

  private static async Task<string[]> ConfiguredFilterDrivers(GitExec exec, string repoPath)
  {
    var res = await RunGitAllowFail(exec, ["config", "--name-only", "--get-regexp", @"^filter\..*\.(clean|smudge|process|required)$"], repoPath);
    if (res.ExitCode != 0) return [];
    List<string> drivers = [];
    HashSet<string> seen = new(StringComparer.Ordinal);
    foreach (var line in res.Stdout.Split('\n'))
    {
      var key = line.Trim();
      var lastDot = key.LastIndexOf('.');
      if (key.StartsWith("filter.", StringComparison.Ordinal) && lastDot > "filter.".Length)
      {
        var name = key["filter.".Length..lastDot];
        if (seen.Add(name)) drivers.Add(name);
      }
    }
    return [.. drivers];
  }

  private static string[] FilterOverrides(IEnumerable<string> drivers) =>
    drivers.SelectMany(d => new[]
    {
      "-c", $"filter.{d}.process=",
      "-c", $"filter.{d}.clean=",
      "-c", $"filter.{d}.smudge=",
      "-c", $"filter.{d}.required=false"
    }).ToArray();

  private sealed record RepoLayout(string GitDir, bool Bare, string[] WorkTree, string? DetachedWorkTree);

  private static async Task<(RepoLayout? Layout, string? Error)> ReadRepoLayout(GitExec exec, string repoDir)
  {
    var res = await RunGitAllowFail(exec, ["rev-parse", "--absolute-git-dir", "--git-dir"], repoDir);
    if (res.ExitCode != 0)
    {
      var msg = !string.IsNullOrWhiteSpace(res.Stderr) ? res.Stderr.Trim() : res.Stdout.Trim();
      msg = string.Join(' ', msg.Split('\n'));
      return (null, string.IsNullOrEmpty(msg) ? "(no output)" : msg);
    }
    var lines = res.Stdout.Split('\n').Select(l => l.Trim()).ToArray();
    var absGitDir = lines.Length > 0 ? lines[0] : "";
    var gitDirSpelling = lines.Length > 1 ? lines[1] : "";
    if (absGitDir.Length == 0) return (null, $"git rev-parse --absolute-git-dir printed nothing for {repoDir}");

    var canonical = await RealPathAsync(exec, repoDir);
    var bare = canonical is null ? gitDirSpelling == "." : absGitDir == canonical;
    string? detachedWorkTree = null;
    if (bare)
    {
      var cfg = await RunGitAllowFail(exec, ["config", "--get", "core.worktree"], repoDir);
      if (cfg.ExitCode == 0 && !string.IsNullOrWhiteSpace(cfg.Stdout)) detachedWorkTree = cfg.Stdout.Trim();
    }
    return (new RepoLayout(absGitDir, bare, bare ? [] : ["-c", "core.bare=false", $"--work-tree={repoDir}"], detachedWorkTree), null);
  }

  private static List<string> ParsePorcelainZ(string stdout)
  {
    var records = stdout.Split('\0');
    List<string> entries = [];
    for (var i = 0; i < records.Length; i++)
    {
      var rec = records[i];
      if (rec.Length == 0) continue;
      if (rec.Length >= 2 && (rec[0] is 'R' or 'C') && i + 1 < records.Length)
      {
        entries.Add($"{rec} <- {records[++i]}");
      }
      else
      {
        entries.Add(rec);
      }
    }
    return entries;
  }

  private static async Task<(List<string>? Entries, string? Error)> ReadStatus(GitExec exec, string repoDir, string[] workTree)
  {
    var drivers = await ConfiguredFilterDrivers(exec, repoDir);
    var overrides = FilterOverrides(drivers);
    string[] args = [.. overrides, .. workTree, "status", "--porcelain", "-z", "--untracked-files=all"];
    var res = await RunGitAllowFail(exec, args, repoDir);
    if (res.ExitCode != 0)
    {
      var detail = string.Join(' ', (!string.IsNullOrWhiteSpace(res.Stderr) ? res.Stderr.Trim() : res.Stdout.Trim()).Split('\n'));
      if (detail.Length == 0) detail = "(no output)";
      return (null, $"git status --porcelain failed: {detail}");
    }
    return (ParsePorcelainZ(res.Stdout), null);
  }

  private static string? ToWorkspacePath(string workspaceRoot, string absolutePath)
  {
    var rel = Path.GetRelativePath(workspaceRoot, absolutePath);
    if (rel == ".") return ".";
    if (Path.IsPathRooted(rel) || rel == ".." || rel.StartsWith(".." + Path.DirectorySeparatorChar, StringComparison.Ordinal))
      return null;
    return rel.Replace(Path.DirectorySeparatorChar, '/');
  }

  private static bool IsInside(string workspaceRoot, string candidate) =>
    ToWorkspacePath(Path.GetFullPath(workspaceRoot), Path.GetFullPath(candidate)) != null;

  private static bool IsSymlink(FileSystemInfo info) => info.LinkTarget != null;

  private static bool LooksLikeBareRepo(FileSystemInfo[] entries)
  {
    var head = false;
    var objects = false;
    foreach (var e in entries)
    {
      if (e.Name == "HEAD" && (e is FileInfo || IsSymlink(e))) head = true;
      else if (e.Name == "objects" && (e is DirectoryInfo || IsSymlink(e))) objects = true;
    }
    return head && objects;
  }

  public static async Task<RepoDiscovery> DiscoverReposAsync(GitExec exec, string workspaceRoot, DiscoverOptions? options = null)
  {
    options ??= new DiscoverOptions();
    if (!Directory.Exists(workspaceRoot))
    {
      throw new InvalidOperationException(
        $"cannot discover repos: workspaceRoot {workspaceRoot} is not a readable directory. " +
        "Refusing to report an empty workspace, which a caller would read as \"there is nothing here to archive\".");
    }
    try { _ = Directory.GetFileSystemEntries(workspaceRoot); }
    catch (Exception ex)
    {
      throw new InvalidOperationException(
        $"cannot discover repos: workspaceRoot {workspaceRoot} is not a readable directory ({ex.Message}). " +
        "Refusing to report an empty workspace, which a caller would read as \"there is nothing here to archive\".", ex);
    }

    var skipDirs = new HashSet<string>(options.SkipDirs ?? DefaultSkipDirs, StringComparer.Ordinal);
    var maxDepth = options.MaxDepth;
    List<DiscoveredRepo> repos = [];
    List<UnreadableRepo> unreadable = [];
    List<(string Dir, int Depth, bool Nominate)> seeds = [(workspaceRoot, 0, true)];

    while (seeds.Count > 0)
    {
      List<(string Dir, int Depth, bool BareCandidate)> candidates = [];
      var queue = new Queue<(string Dir, int Depth, bool Nominate)>(seeds);
      while (queue.Count > 0)
      {
        var (dir, depth, nominate) = queue.Dequeue();
        FileSystemInfo[] entries;
        try { entries = new DirectoryInfo(dir).GetFileSystemInfos(); }
        catch (DirectoryNotFoundException) { continue; }
        catch (Exception ex)
        {
          unreadable.Add(new(ToWorkspacePath(workspaceRoot, dir) ?? ".", $"unreadable-directory: {ex.Message}"));
          continue;
        }

        if (nominate && entries.Any(e => e.Name == ".git"))
        {
          candidates.Add((dir, depth, false));
        }
        else if (nominate && LooksLikeBareRepo(entries))
        {
          candidates.Add((dir, depth, true));
          continue;
        }

        var descendable = entries.Where(e => e is DirectoryInfo && !IsSymlink(e) && e.Name != ".git").ToArray();

        foreach (var entry in entries)
        {
          if (!IsSymlink(entry) || entry.Name == ".git" || skipDirs.Contains(entry.Name)) continue;
          if (!Directory.Exists(entry.FullName)) continue;
          var realRoot = await RealPathAsync(exec, workspaceRoot);
          var realTarget = await RealPathAsync(exec, entry.FullName);
          if (realRoot != null && realTarget != null && IsInside(realRoot, realTarget)) continue;
          var reason = realTarget != null
            ? $"symlinked-directory: a symlinked directory pointing OUTSIDE the workspace ({realTarget}). Symlinks are never followed, so its contents were NOT searched and are NOT archived."
            : "symlinked-directory: a symlinked directory whose target could not be resolved, so it cannot be shown to lie inside the workspace. It was NOT searched.";
          unreadable.Add(new(ToWorkspacePath(workspaceRoot, entry.FullName) ?? entry.Name, reason));
        }

        if (depth >= maxDepth)
        {
          if (descendable.Length > 0)
          {
            unreadable.Add(new(
              ToWorkspacePath(workspaceRoot, dir) ?? ".",
              $"depth-limit: the walk stopped at maxDepth={maxDepth} with {descendable.Length} subdirector{(descendable.Length == 1 ? "y" : "ies")} unexplored, so this search was NOT exhaustive. Raise maxDepth to search deeper."));
          }
          continue;
        }

        foreach (var entry in descendable)
        {
          if (skipDirs.Contains(entry.Name))
          {
            ProbeSkippedDirectory(workspaceRoot, entry.FullName, entry.Name, unreadable);
            continue;
          }
          queue.Enqueue((entry.FullName, depth + 1, true));
        }
      }

      List<(string Dir, int Depth, bool Nominate)> reSeed = [];
      foreach (var cand in candidates)
      {
        try
        {
          var described = await DescribeRepo(exec, workspaceRoot, cand.Dir, cand.BareCandidate);
          if (described is null) { reSeed.Add((cand.Dir, cand.Depth, false)); continue; }
          repos.Add(described);
        }
        catch (Exception ex)
        {
          unreadable.Add(new(ToWorkspacePath(workspaceRoot, cand.Dir) ?? ".", $"git-refused: {ex.Message}"));
          if (cand.BareCandidate) reSeed.Add((cand.Dir, cand.Depth, false));
        }
      }
      seeds = reSeed;
    }

    repos.Sort((a, b) => CompareWorkspacePath(a.Path, b.Path));
    unreadable.Sort((a, b) => CompareWorkspacePath(a.Path, b.Path));
    return new RepoDiscovery(repos, unreadable);
  }

  private static void ProbeSkippedDirectory(string workspaceRoot, string skippedDir, string skippedName, List<UnreadableRepo> unreadable)
  {
    var queue = new Queue<(string Dir, int Depth)>();
    queue.Enqueue((skippedDir, 0));
    while (queue.Count > 0)
    {
      var (dir, depth) = queue.Dequeue();
      FileSystemInfo[] entries;
      try { entries = new DirectoryInfo(dir).GetFileSystemInfos(); }
      catch (DirectoryNotFoundException) { continue; }
      catch (Exception ex)
      {
        unreadable.Add(new(ToWorkspacePath(workspaceRoot, dir) ?? ".", $"unreadable-directory: {ex.Message}"));
        continue;
      }

      if (entries.Any(e => e.Name == ".git") || LooksLikeBareRepo(entries))
      {
        unreadable.Add(new(
          ToWorkspacePath(workspaceRoot, dir) ?? ".",
          $"skipped-directory: a parent directory named '{skippedName}' is in skipDirs, so this repository was NOT searched and will NOT be archived."));
        continue;
      }

      if (depth >= SkippedProbeDepth) continue;
      foreach (var e in entries)
        if (e is DirectoryInfo && !IsSymlink(e) && e.Name != ".git")
          queue.Enqueue((e.FullName, depth + 1));
    }
  }

  private static async Task<DiscoveredRepo?> DescribeRepo(GitExec exec, string workspaceRoot, string repoDir, bool bareCandidate)
  {
    var (layout, layoutErr) = await ReadRepoLayout(exec, repoDir);
    if (layoutErr != null || layout is null) throw new InvalidOperationException($"git rev-parse failed in {repoDir}: {layoutErr}");
    if (bareCandidate && !layout.Bare) return null;

    var head = await RunGitAllowFail(exec, ["rev-parse", "--verify", "HEAD"], repoDir);
    var headSha = head.ExitCode == 0 && !string.IsNullOrWhiteSpace(head.Stdout) ? head.Stdout.Trim() : null;

    var sym = await RunGitAllowFail(exec, ["symbolic-ref", "--quiet", "--short", "HEAD"], repoDir);
    var branch = sym.ExitCode == 0 && !string.IsNullOrWhiteSpace(sym.Stdout) ? sym.Stdout.Trim() : null;

    var remoteRes = await RunGit(exec, ["remote", "-v"], repoDir);
    var remotes = ParseRemotes(remoteRes.Stdout);

    var dirty = false;
    if (!layout.Bare)
    {
      var (entries, statusErr) = await ReadStatus(exec, repoDir, layout.WorkTree);
      if (statusErr != null || entries is null) throw new InvalidOperationException($"{statusErr} (in {repoDir})");
      dirty = entries.Count > 0;
    }

    List<string> remotesContainingHead = [];
    if (headSha != null)
    {
      foreach (var remote in remotes)
      {
        var contained = await RunGit(exec, ["for-each-ref", "--contains", headSha, "--count=1", "--format=%(refname)", $"refs/remotes/{remote.Name}/"], repoDir);
        if (!string.IsNullOrWhiteSpace(contained.Stdout)) remotesContainingHead.Add(remote.Name);
      }
    }

    return new DiscoveredRepo(
      Path: ToWorkspacePath(workspaceRoot, repoDir) ?? ".",
      HeadSha: headSha,
      Branch: branch,
      Remotes: remotes,
      Bare: layout.Bare,
      Dirty: dirty,
      HeadOnRemoteTrackingRef: remotesContainingHead.Count > 0,
      RemotesContainingHead: remotesContainingHead);
  }

  private static List<GitRemote> ParseRemotes(string stdout)
  {
    List<GitRemote> list = [];
    HashSet<string> seen = new(StringComparer.Ordinal);
    foreach (var line in stdout.Split('\n'))
    {
      var tab = line.IndexOf('\t');
      if (tab <= 0) continue;
      var name = line[..tab];
      var url = RemoteSuffixRegex().Replace(line[(tab + 1)..], "");
      if (url.Length > 0 && seen.Add(name)) list.Add(new GitRemote(name, url));
    }
    return list;
  }

  private static int CompareWorkspacePath(string a, string b)
  {
    if (a == b) return 0;
    if (a == ".") return -1;
    if (b == ".") return 1;
    return string.CompareOrdinal(a, b);
  }

  public static async Task<string?> CheckpointRepoAsync(GitExec exec, string repoPath, string message)
  {
    if (string.IsNullOrWhiteSpace(message))
      throw new ArgumentException($"cannot checkpoint {repoPath}: a non-empty commit message is required (git rejects an empty message)");

    var (layout, layoutErr) = await ReadRepoLayout(exec, repoPath);
    if (layoutErr != null || layout is null)
      throw new InvalidOperationException($"cannot checkpoint {repoPath}: git rev-parse failed ({layoutErr})");
    if (layout.Bare)
      throw new InvalidOperationException($"cannot checkpoint {repoPath}: it is a BARE repository (no working tree), so there is nothing to stage and nothing to commit.");

    var gitPathArgs = new List<string> { "rev-parse" };
    foreach (var st in InProgressStates) { gitPathArgs.Add("--git-path"); gitPathArgs.Add(st.Entry); }
    var pathRes = await RunGit(exec, gitPathArgs, repoPath);
    var statePaths = pathRes.Stdout.Split('\n').Select(l => l.Trim()).Where(l => l.Length > 0).ToArray();
    if (statePaths.Length != InProgressStates.Length) throw GitError(gitPathArgs, pathRes, repoPath);
    for (var i = 0; i < InProgressStates.Length; i++)
    {
      var full = Path.GetFullPath(statePaths[i], repoPath);
      if (File.Exists(full) || Directory.Exists(full))
      {
        var st = InProgressStates[i];
        throw new InvalidOperationException(
          $"cannot checkpoint {repoPath}: a {st.Operation} is in progress ({full} exists). Finish or abandon it first ({st.HowToFinish}), then archive.");
      }
    }

    var (entries, statusErr) = await ReadStatus(exec, repoPath, layout.WorkTree);
    if (statusErr != null || entries is null) throw new InvalidOperationException(statusErr);
    if (entries.Count == 0) return null;

    var drivers = await ConfiguredFilterDrivers(exec, repoPath);
    var overrides = FilterOverrides(drivers);
    await RunGit(exec, [.. overrides, .. layout.WorkTree, "add", "-A"], repoPath);

    var staged = await RunGitAllowFail(exec, [.. overrides, .. layout.WorkTree, "diff", "--cached", "--quiet"], repoPath);
    if (staged.ExitCode == 0) return null;
    if (staged.ExitCode > 1) throw GitError(["diff", "--cached", "--quiet"], staged, repoPath);

    var nameRes = await RunGitAllowFail(exec, ["config", "--get", "user.name"], repoPath);
    var emailRes = await RunGitAllowFail(exec, ["config", "--get", "user.email"], repoPath);
    List<string> identity = [];
    if (nameRes.ExitCode != 0 || string.IsNullOrWhiteSpace(nameRes.Stdout)) { identity.Add("-c"); identity.Add($"user.name={FallbackAuthorName}"); }
    if (emailRes.ExitCode != 0 || string.IsNullOrWhiteSpace(emailRes.Stdout)) { identity.Add("-c"); identity.Add($"user.email={FallbackAuthorEmail}"); }

    await RunGit(exec, [.. overrides, .. identity, .. layout.WorkTree, "-c", $"core.hooksPath={NoHooksPath}", "commit", "--no-verify", "--no-gpg-sign", "-m", message], repoPath);
    var head = await RunGit(exec, ["rev-parse", "--verify", "HEAD"], repoPath);
    return head.Stdout.Trim();
  }

  public static async Task BundleRepoAsync(GitExec exec, string repoPath, string bundlePath)
  {
    var head = await RunGitAllowFail(exec, ["rev-parse", "--verify", "HEAD"], repoPath);
    if (head.ExitCode != 0)
    {
      var refs = await RunGit(exec, ["for-each-ref", "--count=1", "--format=%(refname)", "refs/"], repoPath);
      if (string.IsNullOrWhiteSpace(refs.Stdout))
      {
        var isBare = await RunGitAllowFail(exec, ["rev-parse", "--is-bare-repository"], repoPath);
        if (isBare.ExitCode == 0 && isBare.Stdout.Trim() == "true")
          throw new InvalidOperationException($"cannot bundle {repoPath}: it is an EMPTY BARE repository (no refs at all) — SKIP it.");
        throw new InvalidOperationException($"cannot bundle {repoPath}: the repository has no commits (no refs and an unborn HEAD), and git refuses to create an empty bundle.");
      }
    }
    await RunGit(exec, ["bundle", "create", "--", bundlePath, "--all"], repoPath);
  }

  public static async Task<bool> VerifyBundleAsync(GitExec exec, string bundlePath, string scratchGitDir)
  {
    await RunGitAllowFail(exec, ["init", "--bare", "--quiet", "--", scratchGitDir]);
    var res = await RunGitAllowFail(exec, [$"--git-dir={scratchGitDir}", "bundle", "verify", "--", bundlePath]);
    return res.ExitCode == 0;
  }

  public static async Task RestoreRepoAsync(GitExec exec, string bundlePath, string destination, RestoreRepoOptions? options = null)
  {
    options ??= new RestoreRepoOptions();
    if (options.DetachedHead && options.HeadBranch != null)
      throw new ArgumentException($"cannot restore {bundlePath} into {destination}: options.headBranch and options.detachedHead describe different HEAD states");

    string? requestedRef = null;
    if (options.HeadBranch != null)
    {
      if (string.IsNullOrWhiteSpace(options.HeadBranch))
        throw new ArgumentException("cannot restore: options.headBranch was empty.");
      requestedRef = options.HeadBranch.StartsWith("refs/", StringComparison.Ordinal) ? options.HeadBranch : $"refs/heads/{options.HeadBranch}";
    }

    if (File.Exists(destination))
      throw new InvalidOperationException($"cannot restore into {destination}: destination is a file");
    if (Directory.Exists(destination) && Directory.GetFileSystemEntries(destination).Length > 0)
      throw new InvalidOperationException($"cannot restore into {destination}: the destination already exists and is not empty");

    await RunGit(exec, ["init", "--quiet", "--", destination]);
    await RunGit(exec, ["fetch", "--update-head-ok", "--force", "--quiet", "--", bundlePath, "+refs/*:refs/*"], destination);

    var listRes = await RunGit(exec, ["bundle", "list-heads", "--", bundlePath], destination);
    var bundleRefs = listRes.Stdout.Split('\n')
      .Select(l => l.Trim())
      .Where(l => l.IndexOf(' ') > 0)
      .Select(l =>
      {
        var sp = l.IndexOf(' ');
        return (Sha: l[..sp], Name: l[(sp + 1)..].Trim());
      })
      .ToArray();

    if (bundleRefs.Length == 0)
      throw new InvalidOperationException($"cannot restore {bundlePath} into {destination}: the bundle lists NO refs.");

    var bundleHead = bundleRefs.FirstOrDefault(r => r.Name == "HEAD");
    var hasBundleHead = bundleHead.Name == "HEAD";

    if (options.DetachedHead)
    {
      if (!hasBundleHead) throw new InvalidOperationException($"cannot restore {bundlePath} into {destination}: options.detachedHead was asked for, but the bundle carries no HEAD");
      await RunGit(exec, ["update-ref", "--no-deref", "HEAD", bundleHead.Sha], destination);
      await ResetHard(exec, destination);
      return;
    }

    if (requestedRef != null)
    {
      var exists = await RunGitAllowFail(exec, ["rev-parse", "--verify", "--quiet", requestedRef], destination);
      if (exists.ExitCode == 0)
      {
        await RunGit(exec, ["symbolic-ref", "HEAD", requestedRef], destination);
        await ResetHard(exec, destination);
        return;
      }
      if (!hasBundleHead)
      {
        await RunGit(exec, ["symbolic-ref", "HEAD", requestedRef], destination);
        return;
      }
      throw new InvalidOperationException($"cannot restore {bundlePath} into {destination}: options.headBranch asked for {requestedRef}, but the bundle carries no such ref.");
    }

    if (!hasBundleHead)
    {
      var born = await RunGitAllowFail(exec, ["rev-parse", "--verify", "--quiet", "HEAD"], destination);
      if (born.ExitCode == 0)
      {
        var taken = bundleRefs.Select(r => r.Name).ToHashSet(StringComparer.Ordinal);
        var placeholder = UnbornPlaceholderBranch;
        for (var suffix = 2; taken.Contains(placeholder); suffix++)
          placeholder = $"{UnbornPlaceholderBranch}-{suffix}";
        await RunGit(exec, ["symbolic-ref", "HEAD", placeholder], destination);
      }
      return;
    }

    var guessed = bundleRefs.FirstOrDefault(r => r.Name.StartsWith("refs/heads/", StringComparison.Ordinal) && r.Sha == bundleHead.Sha);
    if (string.IsNullOrEmpty(guessed.Name))
      await RunGit(exec, ["update-ref", "--no-deref", "HEAD", bundleHead.Sha], destination);
    else
      await RunGit(exec, ["symbolic-ref", "HEAD", guessed.Name], destination);

    await ResetHard(exec, destination);
  }

  private static async Task ResetHard(GitExec exec, string destination)
  {
    string[] args = ["reset", "--hard", "--quiet"];
    var res = await RunGitAllowFail(exec, args, destination);
    if (res.ExitCode == 0) return;
    var overrides = FilterOverrides(await ConfiguredFilterDrivers(exec, destination));
    if (overrides.Length == 0) throw GitError(args, res, destination);
    await RunGit(exec, [.. overrides, .. args], destination);
  }

  public static async Task<bool> VerifyBundleRestorableAsync(GitExec exec, string bundlePath, string scratchDir)
  {
    try { await RestoreRepoAsync(exec, bundlePath, scratchDir); return true; }
    catch { return false; }
  }

  public static async Task<bool> HeadOnRemoteAsync(GitExec exec, string repoPath, string remote, string? workspaceRoot = null)
  {
    try
    {
      var head = await RunGitAllowFail(exec, ["rev-parse", "--verify", "HEAD"], repoPath);
      if (head.ExitCode != 0 || string.IsNullOrWhiteSpace(head.Stdout)) return false;
      var headSha = head.Stdout.Trim();

      if (workspaceRoot != null)
      {
        var expanded = await RunGitAllowFail(exec, ["ls-remote", "--get-url", "--", remote], repoPath);
        if (expanded.ExitCode != 0) return false;
        var trimmed = expanded.Stdout.Trim();
        if (trimmed.Length == 0) return false;
        var schemeMatch = UrlSchemeRegex().Match(trimmed);
        string? localPath = null;
        if (schemeMatch.Success)
        {
          if (schemeMatch.Groups[1].Value.Equals("file", StringComparison.OrdinalIgnoreCase))
          {
            var after = trimmed[schemeMatch.Length..];
            var slash = after.IndexOf('/');
            if (slash < 0) return false;
            try { localPath = Uri.UnescapeDataString(after[slash..]); }
            catch { return false; }
          }
        }
        else
        {
          var colon = trimmed.IndexOf(':');
          var slash = trimmed.IndexOf('/');
          if (colon < 0 || (slash >= 0 && slash < colon))
            localPath = trimmed;
        }

        if (localPath != null)
        {
          var candidate = Path.GetFullPath(localPath, repoPath);
          if (IsInside(workspaceRoot, candidate)) return false;
          var realRoot = await RealPathAsync(exec, workspaceRoot);
          var realCand = await RealPathAsync(exec, candidate);
          if (realRoot is null || realCand is null || IsInside(realRoot, realCand)) return false;
        }
      }

      var listed = await RunGitAllowFail(exec, ["ls-remote", "--heads", "--tags", "--", remote], repoPath);
      if (listed.ExitCode != 0) return false;
      return listed.Stdout.Split('\n').Any(line =>
      {
        var tab = line.IndexOf('\t');
        return tab > 0 && line[..tab].Trim() == headSha;
      });
    }
    catch
    {
      return false;
    }
  }

  private sealed record RepoFacts(
    bool Bare,
    string GitDir,
    string? DetachedWorkTree,
    string? HeadSha,
    string Head,
    string[] Refs,
    string[]? Files,
    List<string>? Status,
    List<string> Unattestable,
    List<string> LostModes);

  private static async Task<(RepoFacts? Facts, string? Error)> ReadRepoFacts(GitExec exec, string repoDir, bool workingTree)
  {
    try
    {
      var (layout, err) = await ReadRepoLayout(exec, repoDir);
      if (err != null || layout is null) return (null, err ?? "layout error");

      var head = await RunGitAllowFail(exec, ["rev-parse", "--verify", "HEAD"], repoDir);
      var sym = await RunGitAllowFail(exec, ["symbolic-ref", "--quiet", "--short", "HEAD"], repoDir);
      var refs = await RunGitAllowFail(exec, ["for-each-ref", "--format=%(objectname) %(refname)"], repoDir);
      if (refs.ExitCode != 0) return (null, $"git for-each-ref failed: {refs.Stderr.Trim()}");

      string[]? files = null;
      List<string>? statusEntries = null;
      if (!layout.Bare)
      {
        var listed = await RunGitAllowFail(exec, [.. layout.WorkTree, "ls-files", "-s", "-z"], repoDir);
        if (listed.ExitCode != 0) return (null, $"git ls-files -s failed: {listed.Stderr.Trim()}");
        files = listed.Stdout.Split('\0').Where(e => !string.IsNullOrWhiteSpace(e)).ToArray();

        var (st, stErr) = await ReadStatus(exec, repoDir, layout.WorkTree);
        if (stErr != null || st is null) return (null, stErr ?? "status failed");
        statusEntries = st;
      }

      List<string> unattestable = [];
      if (workingTree && !layout.Bare)
      {
        var lv = await RunGitAllowFail(exec, [.. layout.WorkTree, "ls-files", "-v", "-z"], repoDir);
        if (lv.ExitCode != 0) return (null, $"git ls-files -v failed: {lv.Stderr.Trim()}");
        foreach (var rec in lv.Stdout.Split('\0'))
        {
          if (rec.Length < 3 || rec[1] != ' ') continue;
          if (rec[0] == 'S' || (rec[0] is >= 'a' and <= 'z')) unattestable.Add(rec[2..]);
        }
      }

      List<string> lostModes = [];
      if (workingTree && files != null)
      {
        var fm = await RunGitAllowFail(exec, ["config", "--get", "core.fileMode"], repoDir);
        if (fm.ExitCode == 0 && fm.Stdout.Trim() == "false")
        {
          var execFiles = await RunProgram(exec, "find", [repoDir, "-name", ".git", "-prune", "-o", "-type", "f", "-perm", "-u+x", "-print0"]);
          if (execFiles.ExitCode != 0) return (null, $"executable bits could not be observed: {execFiles.Stderr.Trim()}");
          var nonExec = files.Where(l => l.StartsWith("100644 ", StringComparison.Ordinal))
            .Select(l => l[(l.IndexOf('\t') + 1)..])
            .ToHashSet(StringComparer.Ordinal);
          foreach (var p in execFiles.Stdout.Split('\0'))
          {
            if (p.Length == 0) continue;
            var wp = ToWorkspacePath(repoDir, p);
            if (wp != null && wp != "." && nonExec.Contains(wp)) lostModes.Add(wp);
          }
        }
      }

      return (new RepoFacts(
        layout.Bare,
        layout.GitDir,
        layout.DetachedWorkTree,
        head.ExitCode == 0 && !string.IsNullOrWhiteSpace(head.Stdout) ? head.Stdout.Trim() : null,
        sym.ExitCode == 0 ? $"branch:{sym.Stdout.Trim()}" : "detached",
        refs.Stdout.Split('\n').Where(l => !string.IsNullOrWhiteSpace(l)).ToArray(),
        files,
        statusEntries,
        unattestable,
        lostModes), null);
    }
    catch (Exception ex)
    {
      return (null, ex.Message);
    }
  }

  private static bool IsGitOwnedPath(string path)
  {
    var segs = path.Split('/');
    if (segs[^1] == ".git") return true;
    var idx = Array.IndexOf(segs, ".git");
    return idx >= 0 && idx + 1 < segs.Length && GitOwnedSubdirectories.Contains(segs[idx + 1], StringComparer.Ordinal);
  }

  private static async Task<bool> IsProvablyEmptyRepo(GitExec exec, string repoDir)
  {
    try
    {
      var refs = await RunGitAllowFail(exec, ["for-each-ref", "--count=1", "--format=%(refname)"], repoDir);
      if (refs.ExitCode != 0 || !string.IsNullOrWhiteSpace(refs.Stdout)) return false;
      var head = await RunGitAllowFail(exec, ["rev-parse", "--verify", "HEAD"], repoDir);
      if (head.ExitCode == 0) return false;
      var (layout, err) = await ReadRepoLayout(exec, repoDir);
      if (err != null || layout is null) return false;
      if (layout.Bare) return layout.DetachedWorkTree is null;
      var (entries, stErr) = await ReadStatus(exec, repoDir, layout.WorkTree);
      return stErr is null && entries is { Count: 0 };
    }
    catch { return false; }
  }

  public static async Task<ReconstructionReport> VerifyWorkspaceReconstructionAsync(
    GitExec exec,
    string workspaceRoot,
    IReadOnlyList<ArchivedRepo> restored,
    string scratchDir)
  {
    foreach (var (path, label) in new[] { (workspaceRoot, "workspaceRoot"), (scratchDir, "scratchDir") })
    {
      var probe = await RunProgram(exec, "find", [path, "-maxdepth", "0", "-type", "d", "-print"]);
      if (probe.ExitCode != 0 || string.IsNullOrWhiteSpace(probe.Stdout))
        throw new InvalidOperationException($"cannot verify workspace reconstruction: {label} {path} could not be confirmed as a readable directory");
    }

    List<ReconstructionMismatch> mismatches = [];
    var archivedBare = new Dictionary<string, string>(StringComparer.Ordinal);
    var archivedPaths = restored.Select(r => r.RepoPath).ToHashSet(StringComparer.Ordinal);
    var checkedRepos = 0;

    foreach (var archived in restored)
    {
      var repoPath = archived.RepoPath;
      var liveDir = repoPath == "." ? workspaceRoot : Path.Combine(workspaceRoot, repoPath);
      var (live, liveErr) = await ReadRepoFacts(exec, liveDir, workingTree: true);
      if (liveErr != null || live is null)
      {
        mismatches.Add(new("unverifiable-repo", repoPath, $"the live repository at {liveDir} could not be inspected ({liveErr})"));
        continue;
      }
      if (live.Bare) archivedBare[repoPath] = live.GitDir;

      var destination = Path.Combine(scratchDir, repoPath == "." ? "%2E" : Uri.EscapeDataString(repoPath));
      try
      {
        var opts = live.Head == "detached"
          ? (live.HeadSha != null ? new RestoreRepoOptions(DetachedHead: true) : new RestoreRepoOptions())
          : new RestoreRepoOptions(HeadBranch: live.Head["branch:".Length..]);
        await RestoreRepoAsync(exec, archived.BundlePath, destination, opts);
      }
      catch (Exception ex)
      {
        mismatches.Add(new("bundle-unrestorable", repoPath, $"{archived.BundlePath} did not restore into {destination}: {ex.Message}"));
        continue;
      }

      var (copy, copyErr) = await ReadRepoFacts(exec, destination, workingTree: false);
      if (copyErr != null || copy is null)
      {
        mismatches.Add(new("bundle-unrestorable", repoPath, $"the repository restored from {archived.BundlePath} could not be inspected ({copyErr})"));
        continue;
      }

      checkedRepos++;
      if (live.HeadSha != copy.HeadSha)
        mismatches.Add(new("head-mismatch", repoPath, $"HEAD is {live.HeadSha ?? "(unborn)"} in the workspace but {copy.HeadSha ?? "(unborn)"} in the archive"));
      if (live.Head != copy.Head)
        mismatches.Add(new("head-mismatch", repoPath, $"HEAD is '{live.Head}' in the workspace but '{copy.Head}' in the archive"));

      var liveRefs = live.Refs.Where(l => l.IndexOf(' ') > 0).ToDictionary(l => l[(l.IndexOf(' ') + 1)..], l => l[..l.IndexOf(' ')], StringComparer.Ordinal);
      var copyRefs = copy.Refs.Where(l => l.IndexOf(' ') > 0).ToDictionary(l => l[(l.IndexOf(' ') + 1)..], l => l[..l.IndexOf(' ')], StringComparer.Ordinal);
      foreach (var (name, sha) in liveRefs)
      {
        if (!copyRefs.TryGetValue(name, out var cSha)) mismatches.Add(new("ref-mismatch", repoPath, $"{name} ({sha}) exists in the workspace but NOT in the archive"));
        else if (cSha != sha) mismatches.Add(new("ref-mismatch", repoPath, $"{name} is {sha} in the workspace but {cSha} in the archive"));
      }
      foreach (var (name, sha) in copyRefs)
        if (!liveRefs.ContainsKey(name)) mismatches.Add(new("ref-mismatch", repoPath, $"{name} ({sha}) exists in the archive but NOT in the workspace"));

      string InRepo(string p) => repoPath == "." ? p : $"{repoPath}/{p}";

      if (live.Files != null && copy.Files != null)
      {
        var liveFiles = live.Files.Where(l => l.IndexOf('\t') > 0).ToDictionary(l => l[(l.IndexOf('\t') + 1)..], l => l[..l.IndexOf('\t')], StringComparer.Ordinal);
        var copyFiles = copy.Files.Where(l => l.IndexOf('\t') > 0).ToDictionary(l => l[(l.IndexOf('\t') + 1)..], l => l[..l.IndexOf('\t')], StringComparer.Ordinal);
        List<(string Path, string Detail)> diff = [];
        foreach (var (p, e) in liveFiles)
        {
          if (!copyFiles.TryGetValue(p, out var ce)) diff.Add((p, $"tracked in the workspace ({e}) but NOT in the archive"));
          else if (ce != e) diff.Add((p, $"is '{e}' in the workspace but '{ce}' in the archive"));
        }
        foreach (var (p, e) in copyFiles)
          if (!liveFiles.ContainsKey(p)) diff.Add((p, $"in the archive ({e}) but NOT tracked in the workspace"));
        foreach (var p in live.LostModes)
          diff.Add((p, "is EXECUTABLE in the workspace but the index records a non-executable mode"));

        foreach (var d in diff.Take(MaxReportedFiles)) mismatches.Add(new("content-mismatch", InRepo(d.Path), d.Detail));
        if (diff.Count > MaxReportedFiles) mismatches.Add(new("content-mismatch", repoPath, $"and {diff.Count - MaxReportedFiles} further tracked file(s) differ"));
      }

      foreach (var p in live.Unattestable.Take(MaxReportedFiles))
        mismatches.Add(new("unattestable-content", InRepo(p), "this tracked file carries a skip-worktree or assume-unchanged index bit"));
      if (live.Unattestable.Count > MaxReportedFiles)
        mismatches.Add(new("unattestable-content", repoPath, $"and {live.Unattestable.Count - MaxReportedFiles} further file(s) carry a skip-worktree or assume-unchanged bit"));

      if (live.DetachedWorkTree != null)
      {
        var wtPath = ToWorkspacePath(workspaceRoot, Path.GetFullPath(live.DetachedWorkTree, live.GitDir));
        if (wtPath is null || !archivedPaths.Contains(wtPath))
          mismatches.Add(new("unattestable-content", repoPath, $"configures a working tree elsewhere (core.worktree={live.DetachedWorkTree})"));
      }

      if (live.Status is { Count: > 0 })
        mismatches.Add(new("uncommitted-work", repoPath, $"the live repository has {live.Status.Count} uncommitted or untracked change(s)"));
    }

    var literalPattern = FindPatternSpecialsRegex().Replace(workspaceRoot, m => "\\" + m.Value);
    var found = await RunProgram(exec, "find", [workspaceRoot, "-depth", "(", "-name", ".git", "-o", "-name", "HEAD", "-o", "-name", "objects", "-o", "-path", literalPattern, ")", "-print0"]);
    var records = found.Stdout.Split('\0').Where(r => r.Length > 0).ToArray();
    var enumPaths = new HashSet<string>(StringComparer.Ordinal);
    var bareMarkersMap = new Dictionary<string, HashSet<string>>(StringComparer.Ordinal);

    foreach (var rec in records)
    {
      var wp = ToWorkspacePath(workspaceRoot, rec);
      if (wp is null || wp == ".") continue;
      var segs = wp.Split('/');
      var name = segs[^1];
      var parentPath = segs.Length == 1 ? "." : string.Join('/', segs[..^1]);
      if (name == ".git") { if (!IsGitOwnedPath(parentPath)) enumPaths.Add(parentPath); continue; }
      if (IsGitOwnedPath(parentPath)) continue;
      if (!bareMarkersMap.TryGetValue(parentPath, out var set)) { set = new(StringComparer.Ordinal); bareMarkersMap[parentPath] = set; }
      set.Add(name);
    }
    foreach (var (p, set) in bareMarkersMap)
      if (BareMarkers.All(m => set.Contains(m))) enumPaths.Add(p);

    if (found.ExitCode != 0 || records.Length == 0 || records[^1] != workspaceRoot)
      mismatches.Add(new("enumeration-incomplete", ".", "the independent enumeration did not complete cleanly"));

    foreach (var ap in archivedPaths)
      if (!enumPaths.Contains(ap))
        mismatches.Add(new("enumeration-incomplete", ap, "the independent enumeration did not find this archived repository"));

    foreach (var rp in enumPaths.OrderBy(x => x, StringComparer.Ordinal))
    {
      if (archivedPaths.Contains(rp)) continue;
      var enclosingBare = archivedBare.Where(kv => kv.Key == "." || rp.StartsWith(kv.Key + "/", StringComparison.Ordinal)).ToArray();
      if (enclosingBare.Length > 0)
      {
        var gd = await RunGitAllowFail(exec, ["rev-parse", "--absolute-git-dir"], Path.Combine(workspaceRoot, rp));
        if (gd.ExitCode == 0 && enclosingBare.Any(kv => kv.Value == gd.Stdout.Trim())) continue;
      }
      if (await IsProvablyEmptyRepo(exec, rp == "." ? workspaceRoot : Path.Combine(workspaceRoot, rp))) continue;
      mismatches.Add(new("unarchived-repo", rp, "a repository at this path was found by the gate's own filesystem enumeration but NO bundle covers it"));
    }

    return new ReconstructionReport(mismatches.Count == 0, mismatches, checkedRepos);
  }
}
