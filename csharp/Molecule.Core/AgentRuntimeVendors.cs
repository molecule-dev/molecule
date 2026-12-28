using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Core;

// ============================================================================
// Secret Redaction (@molecule/api-ai-tools redactSecrets / redactSecretsInCode)
// ============================================================================

public static class SecretRedactor
{
  private const string SecretKeywords =
    "SECRET|PASSWORD|PASSWD|PWD|TOKEN|API_KEY|APIKEY|PRIVATE_KEY|DATABASE_URL|REDIS_URL|AUTH(?!OR(?!IZ))|CREDENTIAL|ACCESS_KEY|SIGNING_KEY|ENCRYPTION_KEY|CONNECTION_STRING|SERVICE_ACCOUNT|DSN|SMTP_PASS|_KEY";

  private static readonly Regex SecretKeyPattern = new(
    $"^(.*(?:{SecretKeywords})[A-Za-z0-9_]*)=(?![{{<])(.+)$",
    RegexOptions.IgnoreCase | RegexOptions.Multiline | RegexOptions.CultureInvariant);

  private static readonly Regex SecretEnvAssignment = new(
    $"^((?:export[ \\t]+)?[A-Za-z0-9_]*(?:{SecretKeywords})[A-Za-z0-9_]*)=(?![{{<])(.+)$",
    RegexOptions.IgnoreCase | RegexOptions.Multiline | RegexOptions.CultureInvariant);

  private static readonly Regex SecretJsonDq = new(
    $"((?<![A-Za-z0-9_@/.-])['\"]?(?:[A-Za-z0-9_]*(?:{SecretKeywords})[A-Za-z0-9_]*)['\"]?\\s*[:=]\\s*)\"(?:[^\"\\\\\\n]|\\\\.)*(?:\"|(?=\\n)|\\z)",
    RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

  private static readonly Regex SecretJsonSq = new(
    $"((?<![A-Za-z0-9_@/.-])['\"]?(?:[A-Za-z0-9_]*(?:{SecretKeywords})[A-Za-z0-9_]*)['\"]?\\s*[:=]\\s*)'(?:[^'\\\\\\n]|\\\\.)*(?:'|(?=\\n)|\\z)",
    RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

  private static readonly Regex UnionPipeAfter = new(@"^\s*\|", RegexOptions.CultureInvariant);
  private static readonly Regex TypeKeywordBefore = new(@"\btype\s+\z", RegexOptions.CultureInvariant);
  private static readonly Regex SemverPattern = new(@"^[\^~]?\d+\.\d+\.\d+(?:[-+][A-Za-z0-9_.-]+)?\z", RegexOptions.CultureInvariant);

  private static readonly HashSet<string> NonSecretValues = new(StringComparer.Ordinal)
  {
    "current-password",
    "new-password",
    "one-time-code",
    "webauthn",
    "password",
    "username"
  };

  private static string ReplaceJsonQuoted(string input, Regex pattern, char quote) =>
    pattern.Replace(input, match =>
    {
      var prefix = match.Groups[1].Value;
      var value = match.Value[prefix.Length..];
      var inner = value.Length <= 2 ? "" : value[1..^1];
      var afterIndex = match.Index + match.Length;
      if (UnionPipeAfter.IsMatch(input[afterIndex..])) return match.Value;
      var beforeStart = Math.Max(0, match.Index - 16);
      if (TypeKeywordBefore.IsMatch(input[beforeStart..match.Index])) return match.Value;
      if (SemverPattern.IsMatch(inner)) return match.Value;
      if (inner.Length == 0 || NonSecretValues.Contains(inner.ToLowerInvariant())) return match.Value;
      return $"{prefix}{quote}[REDACTED]{quote}";
    });

  public static string RedactSecrets(string input)
  {
    var step1 = SecretKeyPattern.Replace(input, "$1=[REDACTED]");
    var step2 = ReplaceJsonQuoted(step1, SecretJsonDq, '"');
    return ReplaceJsonQuoted(step2, SecretJsonSq, '\'');
  }

  public static string RedactSecretsInCode(string input) =>
    SecretEnvAssignment.Replace(input, "$1=[REDACTED]");
}

// ============================================================================
// Shared Agent Run & Sandbox Contracts
// ============================================================================

public sealed record AgentRunSpec(
  string RepoUrl,
  string Instructions,
  string? BaseBranch = null,
  int? TimeoutMs = null,
  string[]? AllowedHosts = null,
  string? Model = null);

public sealed record AgentRunOptions(
  IReadOnlyDictionary<string, string> Env,
  Action<string>? OnLog = null,
  CancellationToken Signal = default);

public sealed record AgentRunUsage(
  int InputTokens,
  int OutputTokens,
  int? CacheReadTokens = null,
  int? CacheCreationTokens = null);

public sealed record AgentRunArtifact(
  string ExitStatus,
  string Patch,
  string Logs,
  AgentRunUsage? Usage = null,
  string? SandboxId = null,
  long? ComputeMs = null);

public sealed record AgentSandboxConfig(
  string ProjectId,
  IReadOnlyDictionary<string, string>? Env = null,
  IReadOnlyDictionary<string, string>? Labels = null);

public sealed record AgentExecOptions(
  string? Cwd = null,
  int? Timeout = null,
  IReadOnlyDictionary<string, string>? Env = null);

public sealed record AgentExecResult(
  string Stdout,
  string Stderr,
  int ExitCode);

public interface IAgentSandbox
{
  string Id { get; }
  string Status { get; }
  string PreviewUrl { get; }
  Task<AgentExecResult> ExecAsync(string command, AgentExecOptions? options = null, CancellationToken cancel = default);
  Task WriteFileAsync(string path, string content, CancellationToken cancel = default);
}

public interface INetworkCapableAgentSandbox : IAgentSandbox
{
  Task ApplyNetworkAsync(string[] allowOut, CancellationToken cancel = default);
}

public interface IAgentSandboxProvider
{
  string Name { get; }
  Task<IAgentSandbox> CreateAsync(AgentSandboxConfig config, CancellationToken cancel = default);
  Task DestroyAsync(string id, CancellationToken cancel = default);
}

public interface IAgentRuntimeProvider
{
  string Name { get; }
  Task<AgentRunArtifact> RunAsync(AgentRunSpec spec, AgentRunOptions options, CancellationToken cancel = default);
}

public static class AgentRunJson
{
  public static JsonObject ToJson(AgentRunUsage usage)
  {
    var obj = new JsonObject
    {
      ["inputTokens"] = usage.InputTokens,
      ["outputTokens"] = usage.OutputTokens
    };
    if (usage.CacheReadTokens.HasValue) obj["cacheReadTokens"] = usage.CacheReadTokens.Value;
    if (usage.CacheCreationTokens.HasValue) obj["cacheCreationTokens"] = usage.CacheCreationTokens.Value;
    return obj;
  }

  public static JsonObject ToJson(AgentRunArtifact artifact)
  {
    var obj = new JsonObject
    {
      ["exitStatus"] = artifact.ExitStatus,
      ["patch"] = artifact.Patch,
      ["logs"] = artifact.Logs
    };
    if (artifact.Usage is not null) obj["usage"] = ToJson(artifact.Usage);
    if (!string.IsNullOrEmpty(artifact.SandboxId)) obj["sandboxId"] = artifact.SandboxId;
    if (artifact.ComputeMs.HasValue) obj["computeMs"] = artifact.ComputeMs.Value;
    return obj;
  }

  public static JsonObject ToJson(PiRunSummary summary)
  {
    var obj = new JsonObject
    {
      ["sawSessionHeader"] = summary.SawSessionHeader,
      ["settled"] = summary.Settled
    };
    if (summary.LastStopReason is not null) obj["lastStopReason"] = summary.LastStopReason;
    if (summary.LastErrorMessage is not null) obj["lastErrorMessage"] = summary.LastErrorMessage;
    obj["lastText"] = summary.LastText;
    obj["answeredBy"] = new JsonArray(summary.AnsweredBy.Select(a => (JsonNode?)JsonValue.Create(a)).ToArray());
    if (summary.RetryFailure is not null) obj["retryFailure"] = summary.RetryFailure;
    if (summary.Usage is not null) obj["usage"] = ToJson(summary.Usage);
    obj["lines"] = new JsonArray(summary.Lines.Select(l => (JsonNode?)JsonValue.Create(l)).ToArray());
    obj["unparsed"] = summary.Unparsed;
    return obj;
  }
}

internal static class AgentRuntimeSupport
{
  internal const string RepoDir = "/workspace/repo";
  internal const string PromptPath = "/workspace/prompt.md";
  internal const string EgressCanaryHost = "example.com";
  internal const string GitTokenUsername = "x-access-token";

  internal static readonly Regex GitHubRepoUrlPattern = new(
    @"^https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+(\.git)?\z",
    RegexOptions.CultureInvariant);

  internal static readonly Regex GitHubTokenPattern = new(
    @"^(ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]{20,}\z",
    RegexOptions.CultureInvariant);

  internal static readonly Regex ProbeHostPattern = new(
    @"^[a-z0-9.-]+\z",
    RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

  internal static readonly Regex TimeoutErrorPattern = new(
    @"timed? ?out|timeout|ETIMEDOUT",
    RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

  internal sealed class CancelledRunException() : Exception("cancelled");

  internal sealed record AskpassHelper(string Path, string StageCommand, string CleanupCommand);

  internal static string ShellQuote(string value) =>
    "'" + value.Replace("'", "'\\''", StringComparison.Ordinal) + "'";

  internal static string Truncate(string value, int maxLength) =>
    value.Length > maxLength ? value[..maxLength] : value;

  internal static string Tail(string value, int maxLength) =>
    value.Length > maxLength ? value[^maxLength..] : value;

  internal static string Redact(string text, IReadOnlyDictionary<string, string> env)
  {
    var output = text;
    foreach (var value in env.Values)
    {
      if (!string.IsNullOrEmpty(value) && value.Length >= 8)
      {
        output = output.Replace(value, "[REDACTED]", StringComparison.Ordinal);
      }
    }
    return SecretRedactor.RedactSecrets(output);
  }

  internal static bool IsTimeoutError(Exception error) =>
    TimeoutErrorPattern.IsMatch(error.Message);

  internal static string ExtractPatch(string stdout)
  {
    var at = stdout.IndexOf("diff --git ", StringComparison.Ordinal);
    if (at == -1) return "";
    return stdout[at..].TrimEnd('\n') + "\n";
  }

  internal static string ToBase36(long value)
  {
    const string alphabet = "0123456789abcdefghijklmnopqrstuvwxyz";
    if (value <= 0) return "0";
    var chars = new Stack<char>();
    var n = value;
    while (n > 0)
    {
      chars.Push(alphabet[(int)(n % 36)]);
      n /= 36;
    }
    return new string(chars.ToArray());
  }

  internal static AskpassHelper BuildAskpassHelper(string token)
  {
    var randomHex = Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(16));
    var path = $"/tmp/.mol-git-askpass-{randomHex}";
    var script = string.Join('\n', [
      "#!/bin/sh",
      "case \"$1\" in",
      $"  Username*) printf %s {ShellQuote(GitTokenUsername)} ;;",
      $"  *) printf %s {ShellQuote(token)} ;;",
      "esac",
      ""
    ]);
    var b64 = Convert.ToBase64String(Encoding.UTF8.GetBytes(script));
    return new AskpassHelper(
      path,
      $"printf %s '{b64}' | base64 -d > {path} && chmod 700 {path}",
      $"rm -f {path}");
  }

  internal static void AssertValidRepoAndToken(string repoUrl, IReadOnlyDictionary<string, string> env)
  {
    if (!GitHubRepoUrlPattern.IsMatch(repoUrl))
    {
      throw new InvalidOperationException(
        $"repoUrl must be an https GitHub repo URL (https://github.com/owner/repo), got: {JsonSerializer.Serialize(Truncate(repoUrl, 100), WireFormat.Compact)}");
    }
    if (env.TryGetValue("GITHUB_TOKEN", out var token) && !string.IsNullOrEmpty(token) && !GitHubTokenPattern.IsMatch(token))
    {
      throw new InvalidOperationException(
        "GITHUB_TOKEN does not look like a GitHub token (expected ghp_/gho_/ghu_/ghs_/github_pat_ followed by at least 20 more characters) — refusing the run rather than placing a malformed credential into the sandbox.");
    }
  }

  internal static void AssertProbeSafeHosts(IEnumerable<string> hosts)
  {
    foreach (var host in hosts)
    {
      if (!ProbeHostPattern.IsMatch(host) || host.Contains("..", StringComparison.Ordinal))
      {
        throw new InvalidOperationException(
          $"allowedHosts entry {JsonSerializer.Serialize(Truncate(host, 100), WireFormat.Compact)} is not a bare hostname — refusing the run before it can reach the egress probe.");
      }
    }
  }

  internal static async Task AssertEgressAsync(IAgentSandbox handle, string[] allowedHosts, CancellationToken cancel)
  {
    async Task<bool> ProbeAsync(string host)
    {
      var r = await handle.ExecAsync(
        $"node -e \"fetch('https://{host}/').then(r => process.exit(0)).catch(() => process.exit(1))\" --input-type=module 2>/dev/null",
        new AgentExecOptions(Timeout: 15_000),
        cancel);
      return r.ExitCode == 0;
    }

    var tasks = new Task<bool>[allowedHosts.Length + 1];
    tasks[0] = ProbeAsync(EgressCanaryHost);
    for (var i = 0; i < allowedHosts.Length; i++)
    {
      tasks[i + 1] = ProbeAsync(allowedHosts[i]);
    }
    var results = await Task.WhenAll(tasks);
    var canaryReached = results[0];
    for (var i = 0; i < allowedHosts.Length; i++)
    {
      if (!results[i + 1])
      {
        throw new InvalidOperationException(
          $"Egress pre-flight failed: {allowedHosts[i]} is on the run's allowlist but was not reachable — refusing to inject credentials into a sandbox whose network is not what the run assumed.");
      }
    }
    if (canaryReached)
    {
      throw new InvalidOperationException(
        $"Egress pre-flight failed: {EgressCanaryHost} is NOT on the run's allowlist but was reachable — egress is not deny-by-default. Refusing to inject credentials.");
    }
  }

  internal static async Task CloneRepoAsync(
    IAgentSandbox handle,
    AgentRunSpec spec,
    IReadOnlyDictionary<string, string> env,
    int sandboxBudgetMs,
    CancellationToken cancel)
  {
    var token = env.GetValueOrDefault("GITHUB_TOKEN") ?? "";
    var askpass = !string.IsNullOrEmpty(token) ? BuildAskpassHelper(token) : null;
    var gitEnvPrefix = askpass is not null
      ? $"GIT_ASKPASS={ShellQuote(askpass.Path)} GIT_TERMINAL_PROMPT=0 "
      : "";
    if (askpass is not null)
    {
      var staged = await handle.ExecAsync(askpass.StageCommand, new AgentExecOptions(Timeout: 5_000), cancel);
      if (staged.ExitCode != 0)
      {
        throw new InvalidOperationException("failed to stage the git credential helper inside the sandbox");
      }
    }
    try
    {
      var clone = await handle.ExecAsync(
        $"{gitEnvPrefix}git clone --depth 1 {ShellQuote(spec.RepoUrl)} {RepoDir}",
        new AgentExecOptions(Timeout: Math.Min(180_000, sandboxBudgetMs)),
        cancel);
      if (clone.ExitCode != 0)
      {
        var detail = !string.IsNullOrEmpty(clone.Stderr) ? clone.Stderr : clone.Stdout;
        throw new InvalidOperationException($"clone failed: {Truncate(Redact(detail, env), 300)}");
      }
      if (!string.IsNullOrEmpty(spec.BaseBranch))
      {
        var co = await handle.ExecAsync(
          $"cd {RepoDir} && {gitEnvPrefix}git fetch --depth 1 origin {ShellQuote(spec.BaseBranch)} && git checkout {ShellQuote(spec.BaseBranch)}",
          new AgentExecOptions(Timeout: 120_000),
          cancel);
        if (co.ExitCode != 0)
        {
          throw new InvalidOperationException($"checkout {spec.BaseBranch} failed: {Truncate(Redact(co.Stderr, env), 200)}");
        }
      }
    }
    finally
    {
      if (askpass is not null)
      {
        try
        {
          await handle.ExecAsync(askpass.CleanupCommand, new AgentExecOptions(Timeout: 5_000), CancellationToken.None);
        }
        catch (Exception)
        {
          // Best-effort cleanup inside an ephemeral sandbox.
        }
      }
    }
  }

  internal static int? ReadInt(JsonNode? node)
  {
    if (node is not JsonValue v || v.GetValueKind() != JsonValueKind.Number) return null;
    if (v.TryGetValue<JsonElement>(out var elem)) return elem.TryGetInt32(out var ei) ? ei : (int)elem.GetDouble();
    if (v.TryGetValue<int>(out var i)) return i;
    if (v.TryGetValue<long>(out var l)) return (int)l;
    if (v.TryGetValue<double>(out var d) && double.IsFinite(d)) return (int)d;
    return null;
  }

  internal static string? ReadString(JsonNode? node) =>
    node is JsonValue v && v.GetValueKind() == JsonValueKind.String ? v.GetValue<string>() : null;

  internal static bool? ReadBool(JsonNode? node)
  {
    if (node is not JsonValue v) return null;
    return v.GetValueKind() switch
    {
      JsonValueKind.True => true,
      JsonValueKind.False => false,
      _ => null
    };
  }

  internal static string JsString(JsonNode? node)
  {
    if (node is null) return "undefined";
    if (node is JsonValue v)
    {
      return v.GetValueKind() switch
      {
        JsonValueKind.String => v.GetValue<string>(),
        JsonValueKind.True => "true",
        JsonValueKind.False => "false",
        JsonValueKind.Null => "null",
        JsonValueKind.Number => v.TryGetValue<JsonElement>(out var el) && el.TryGetInt64(out var l)
          ? l.ToString(CultureInfo.InvariantCulture)
          : v.ToJsonString(),
        _ => v.ToJsonString()
      };
    }
    return node.ToJsonString(WireFormat.Compact);
  }
}

// ============================================================================
// 1. Claude Code Agent Runtime (@molecule/api-agent-runtime-claude-code)
// ============================================================================

public sealed record ClaudeCodeRuntimeConfig(
  int? TimeoutMs = null,
  string? CliPackage = null,
  string? DefaultModel = null,
  int? SetupSlackMs = null);

public sealed class ClaudeCodeAgentRuntime : IAgentRuntimeProvider
{
  public const string DefaultCliPackage = "@anthropic-ai/claude-code@2.1.289";
  public const string DefaultModelName = "claude-sonnet-5-5";
  public const int DefaultTimeoutMs = 600_000;
  public const int DefaultSetupSlackMs = 240_000;

  public static readonly string[] RuntimeAllowedHosts =
  [
    "api.anthropic.com",
    "github.com",
    "api.github.com",
    "codeload.github.com",
    "objects.githubusercontent.com",
    "registry.npmjs.org"
  ];

  private readonly Bonds bonds;
  private readonly TimeProvider clock;
  private readonly int timeoutMs;
  private readonly string cliPackage;
  private readonly string defaultModel;
  private readonly int setupSlackMs;

  public string Name => "claude-code";

  public ClaudeCodeAgentRuntime(Bonds bonds, ClaudeCodeRuntimeConfig? config = null, TimeProvider? clock = null)
  {
    this.bonds = bonds;
    this.clock = clock ?? TimeProvider.System;
    timeoutMs = config?.TimeoutMs ?? DefaultTimeoutMs;
    cliPackage = config?.CliPackage ?? DefaultCliPackage;
    defaultModel = config?.DefaultModel ?? DefaultModelName;
    setupSlackMs = config?.SetupSlackMs ?? DefaultSetupSlackMs;
  }

  private static string ModelFlag(string model) =>
    !string.IsNullOrEmpty(model) ? $"--model {AgentRuntimeSupport.ShellQuote(model)}" : "";

  private static JsonObject ParseClaudeJson(string stdout)
  {
    var start = stdout.IndexOf('{');
    if (start == -1) return new JsonObject();
    try
    {
      return JsonNode.Parse(stdout[start..]) as JsonObject ?? new JsonObject();
    }
    catch (JsonException)
    {
      return new JsonObject();
    }
  }

  private static AgentRunUsage? FirstUsage(JsonObject cli)
  {
    if (cli["modelUsage"] is JsonObject modelUsage)
    {
      foreach (var (_, node) in modelUsage)
      {
        if (node is not JsonObject u) continue;
        var input = AgentRuntimeSupport.ReadInt(u["inputTokens"]) ?? 0;
        var output = AgentRuntimeSupport.ReadInt(u["outputTokens"]) ?? 0;
        if (input + output > 0)
        {
          return new AgentRunUsage(
            input,
            output,
            AgentRuntimeSupport.ReadInt(u["cacheReadInputTokens"]),
            AgentRuntimeSupport.ReadInt(u["cacheCreationInputTokens"]));
        }
      }
    }
    if (cli["usage"] is JsonObject usage)
    {
      var input = AgentRuntimeSupport.ReadInt(usage["input_tokens"]) ?? 0;
      var output = AgentRuntimeSupport.ReadInt(usage["output_tokens"]) ?? 0;
      if (input + output > 0)
      {
        return new AgentRunUsage(
          input,
          output,
          AgentRuntimeSupport.ReadInt(usage["cache_read_input_tokens"]),
          AgentRuntimeSupport.ReadInt(usage["cache_creation_input_tokens"]));
      }
    }
    return null;
  }

  public async Task<AgentRunArtifact> RunAsync(AgentRunSpec spec, AgentRunOptions options, CancellationToken cancel = default)
  {
    var provider = bonds.For<IAgentSandboxProvider>("@molecule/api-code-sandbox").RequireProvider();
    var totalBudgetMs = spec.TimeoutMs ?? timeoutMs;
    var sandboxBudgetMs = totalBudgetMs + setupSlackMs;
    var started = clock.GetUtcNow().ToUnixTimeMilliseconds();
    var logs = new List<string>();
    void Log(string line)
    {
      logs.Add(line);
      try { options.OnLog?.Invoke(line); } catch (Exception) { }
    }

    var allowOut = RuntimeAllowedHosts.Concat(spec.AllowedHosts ?? []).Distinct(StringComparer.Ordinal).ToArray();
    void AbortCheck()
    {
      if (options.Signal.IsCancellationRequested || cancel.IsCancellationRequested)
      {
        throw new AgentRuntimeSupport.CancelledRunException();
      }
    }

    string? sandboxId = null;
    try
    {
      AbortCheck();
      AgentRuntimeSupport.AssertValidRepoAndToken(spec.RepoUrl, options.Env);
      AgentRuntimeSupport.AssertProbeSafeHosts(allowOut);

      var handle = await provider.CreateAsync(new AgentSandboxConfig(
        ProjectId: $"agent-run-{AgentRuntimeSupport.ToBase36(clock.GetUtcNow().ToUnixTimeMilliseconds())}",
        Env: new Dictionary<string, string>(),
        Labels: new Dictionary<string, string> { ["molecule.agent-run"] = "1" }), cancel);
      sandboxId = handle.Id;

      if (handle is not INetworkCapableAgentSandbox networkSandbox)
      {
        throw new InvalidOperationException("sandbox provider cannot enforce per-run egress; refusing agent run");
      }
      await networkSandbox.ApplyNetworkAsync(allowOut, cancel);
      await AgentRuntimeSupport.AssertEgressAsync(handle, allowOut, cancel);
      AbortCheck();

      await AgentRuntimeSupport.CloneRepoAsync(handle, spec, options.Env, sandboxBudgetMs, cancel);
      AbortCheck();

      var install = await handle.ExecAsync(
        $"npm install -g {AgentRuntimeSupport.ShellQuote(cliPackage)}",
        new AgentExecOptions(Timeout: Math.Min(300_000, sandboxBudgetMs)),
        cancel);
      if (install.ExitCode != 0)
      {
        throw new InvalidOperationException($"claude CLI install failed: {AgentRuntimeSupport.Truncate(SecretRedactor.RedactSecrets(install.Stderr), 300)}");
      }
      AbortCheck();

      await handle.WriteFileAsync(AgentRuntimeSupport.PromptPath, spec.Instructions, cancel);
      var deadlineMs = Math.Max(30_000, totalBudgetMs - (int)(clock.GetUtcNow().ToUnixTimeMilliseconds() - started));
      var agentEnv = new Dictionary<string, string>(StringComparer.Ordinal)
      {
        ["ANTHROPIC_API_KEY"] = options.Env.GetValueOrDefault("ANTHROPIC_API_KEY") ?? ""
      };
      if (options.Env.TryGetValue("ANTHROPIC_BASE_URL", out var baseUrl) && !string.IsNullOrEmpty(baseUrl))
      {
        agentEnv["ANTHROPIC_BASE_URL"] = baseUrl;
      }
      if (options.Env.TryGetValue("ANTHROPIC_AUTH_TOKEN", out var authToken) && !string.IsNullOrEmpty(authToken))
      {
        agentEnv["ANTHROPIC_AUTH_TOKEN"] = authToken;
      }
      agentEnv["GITHUB_TOKEN"] = options.Env.GetValueOrDefault("GITHUB_TOKEN") ?? "";

      var chosenModel = !string.IsNullOrEmpty(spec.Model) ? spec.Model : defaultModel;
      var agent = await handle.ExecAsync(
        $"cd {AgentRuntimeSupport.RepoDir} && cat {AgentRuntimeSupport.PromptPath} | claude -p --output-format json {ModelFlag(chosenModel)} --dangerously-skip-permissions",
        new AgentExecOptions(Env: agentEnv, Timeout: deadlineMs),
        cancel);
      AbortCheck();

      var cli = ParseClaudeJson(agent.Stdout);
      var rawResult = AgentRuntimeSupport.ReadString(cli["result"]) ?? agent.Stdout;
      Log(AgentRuntimeSupport.Redact(AgentRuntimeSupport.Tail(rawResult, 4000), options.Env));

      var stage = await handle.ExecAsync(
        $"cd {AgentRuntimeSupport.RepoDir} && git add -A && (git diff --cached --stat && git diff --cached)",
        new AgentExecOptions(Timeout: 60_000),
        cancel);
      var patch = AgentRuntimeSupport.ExtractPatch(stage.Stdout);

      var isError = AgentRuntimeSupport.ReadBool(cli["is_error"]) == true;
      return new AgentRunArtifact(
        ExitStatus: isError || agent.ExitCode != 0 ? "failed" : "completed",
        Patch: patch,
        Logs: AgentRuntimeSupport.Redact(string.Join('\n', logs), options.Env),
        Usage: FirstUsage(cli),
        SandboxId: sandboxId,
        ComputeMs: clock.GetUtcNow().ToUnixTimeMilliseconds() - started);
    }
    catch (Exception error)
    {
      var cancelled = error is AgentRuntimeSupport.CancelledRunException;
      var timedOut = !cancelled && AgentRuntimeSupport.IsTimeoutError(error);
      var exitStatus = cancelled ? "cancelled" : timedOut ? "timeout" : "failed";
      var label = cancelled ? "cancelled by caller" : timedOut ? "task budget exhausted" : "run failed";
      return new AgentRunArtifact(
        ExitStatus: exitStatus,
        Patch: "",
        Logs: AgentRuntimeSupport.Redact($"{string.Join('\n', logs)}\n[agent-run] {label}: {error.Message}", options.Env),
        Usage: null,
        SandboxId: sandboxId,
        ComputeMs: clock.GetUtcNow().ToUnixTimeMilliseconds() - started);
    }
    finally
    {
      if (!string.IsNullOrEmpty(sandboxId))
      {
        try
        {
          await provider.DestroyAsync(sandboxId, CancellationToken.None);
        }
        catch (Exception)
        {
          // Tolerated on purpose: artifact already collected.
        }
      }
    }
  }
}

// ============================================================================
// 2. Pi Agent Runtime (@molecule/api-agent-runtime-pi)
// ============================================================================

public sealed record PiProviderAccess(string KeyEnv, string Host);

public sealed record ResolvedPiModel(
  string Provider,
  string Model,
  string Qualified,
  PiProviderAccess Access);

public sealed record PiRuntimeConfig(
  int? TimeoutMs = null,
  string? CliPackage = null,
  string? DefaultModel = null,
  IReadOnlyDictionary<string, string>? ModelMap = null,
  IReadOnlyDictionary<string, PiProviderAccess>? Providers = null,
  bool? ApproveProjectFiles = null,
  string[]? Tools = null,
  int? SetupSlackMs = null);

public sealed record PiRunSummary(
  bool SawSessionHeader,
  bool Settled,
  string? LastStopReason,
  string? LastErrorMessage,
  string LastText,
  string[] AnsweredBy,
  string? RetryFailure,
  AgentRunUsage? Usage,
  string[] Lines,
  int Unparsed);

public static class PiModels
{
  public static readonly IReadOnlyDictionary<string, PiProviderAccess> Providers = new Dictionary<string, PiProviderAccess>(StringComparer.Ordinal)
  {
    ["anthropic"] = new("ANTHROPIC_API_KEY", "api.anthropic.com"),
    ["openai"] = new("OPENAI_API_KEY", "api.openai.com"),
    ["google"] = new("GEMINI_API_KEY", "generativelanguage.googleapis.com"),
    ["xai"] = new("XAI_API_KEY", "api.x.ai"),
    ["deepseek"] = new("DEEPSEEK_API_KEY", "api.deepseek.com"),
    ["moonshotai"] = new("MOONSHOT_API_KEY", "api.moonshot.ai"),
    ["minimax"] = new("MINIMAX_API_KEY", "api.minimax.io"),
    ["openrouter"] = new("OPENROUTER_API_KEY", "openrouter.ai")
  };

  public static readonly IReadOnlyDictionary<string, string> DefaultModelMap = new Dictionary<string, string>(StringComparer.Ordinal)
  {
    ["claude-fable-5-2"] = "anthropic/claude-fable-5-2",
    ["claude-fable-5-1"] = "anthropic/claude-fable-5-1",
    ["claude-fable-5"] = "anthropic/claude-fable-5",
    ["claude-opus-5-5"] = "anthropic/claude-opus-5-5",
    ["claude-opus-5"] = "anthropic/claude-opus-5",
    ["claude-opus-4-8"] = "anthropic/claude-opus-4-8",
    ["claude-sonnet-5-5"] = "anthropic/claude-sonnet-5-5",
    ["claude-sonnet-5"] = "anthropic/claude-sonnet-5",
    ["claude-opus-4-7"] = "anthropic/claude-opus-4-7",
    ["claude-opus-4-6"] = "anthropic/claude-opus-4-6",
    ["claude-sonnet-4-6"] = "anthropic/claude-sonnet-4-6",
    ["claude-haiku-5-5"] = "anthropic/claude-haiku-5-5",
    ["claude-haiku-4-5-20251001"] = "anthropic/claude-haiku-4-5-20251001",
    ["claude-sonnet-5-6"] = "anthropic/claude-sonnet-5-6",
    ["claude-opus-5-6"] = "anthropic/claude-opus-5-6",
    ["gpt-6-astra"] = "openai/gpt-6-astra",
    ["gpt-6.1-sol"] = "openai/gpt-6.1-sol",
    ["gpt-6.1-terra"] = "openai/gpt-6.1-terra",
    ["gpt-6.3-astra"] = "openai/gpt-6.3-astra",
    ["gpt-6.3-astra-healthcare"] = "openai/gpt-6.3-astra-healthcare",
    ["gpt-6.2-sol"] = "openai/gpt-6.2-sol",
    ["gpt-6.2-astra"] = "openai/gpt-6.2-astra",
    ["gpt-6-sol"] = "openai/gpt-6-sol",
    ["gpt-6-luna"] = "openai/gpt-6-luna",
    ["gpt-5.6-sol"] = "openai/gpt-5.6-sol",
    ["gpt-5.6-terra"] = "openai/gpt-5.6-terra",
    ["gpt-5.6-luna"] = "openai/gpt-5.6-luna",
    ["gpt-5.5"] = "openai/gpt-5.5",
    ["gpt-5.4"] = "openai/gpt-5.4",
    ["gpt-5.4-mini"] = "openai/gpt-5.4-mini",
    ["gemini-helium"] = "google/gemini-helium",
    ["gemini-4-hydrogen"] = "google/gemini-4-hydrogen",
    ["gemini-4-carbon"] = "google/gemini-4-carbon",
    ["gemini-4-argon"] = "google/gemini-4-argon",
    ["gemini-4-neon"] = "google/gemini-4-neon",
    ["gemini-3.8-flash"] = "google/gemini-3.8-flash",
    ["gemini-3.7-flash"] = "google/gemini-3.7-flash",
    ["gemini-3.6-flash"] = "google/gemini-3.6-flash",
    ["gemini-3.5-flash"] = "google/gemini-3.5-flash",
    ["gemini-3.1-pro-preview"] = "google/gemini-3.1-pro-preview",
    ["grok-4.7"] = "xai/grok-4.7",
    ["grok-4.6"] = "xai/grok-4.6",
    ["grok-4.5"] = "xai/grok-4.5",
    ["grok-4.3"] = "xai/grok-4.3",
    ["deepseek-v4-pro"] = "deepseek/deepseek-v4-pro",
    ["deepseek-flash"] = "deepseek/deepseek-flash",
    ["deepseek-v4-flash"] = "deepseek/deepseek-v4-flash",
    ["deepseek-v4-flash-vision-exp"] = "deepseek/deepseek-v4-flash-vision-exp",
    ["kimi-k3"] = "moonshotai/kimi-k3",
    ["kimi-k3.1-pro-highspeed"] = "moonshotai/kimi-k3.1-pro-highspeed",
    ["kimi-k3.1-pro"] = "moonshotai/kimi-k3.1-pro",
    ["kimi-k3.2-flash"] = "moonshotai/kimi-k3.2-flash",
    ["kimi-k2.7-code"] = "moonshotai/kimi-k2.7-code",
    ["kimi-k2.6"] = "moonshotai/kimi-k2.6",
    ["minimax-m3"] = "minimax/MiniMax-M3",
    ["minimax-m3.1-flash"] = "minimax/MiniMax-M3.1-Flash",
    ["minimax-m4"] = "minimax/MiniMax-M4",
    ["minimax-m2.7"] = "minimax/MiniMax-M2.7"
  };

  public static ResolvedPiModel ResolvePiModel(
    string id,
    IReadOnlyDictionary<string, string>? modelMap = null,
    IReadOnlyDictionary<string, PiProviderAccess>? providers = null)
  {
    modelMap ??= DefaultModelMap;
    providers ??= Providers;
    var qualified = modelMap.TryGetValue(id, out var mapped) ? mapped : id;
    var slash = qualified.IndexOf('/');
    if (slash <= 0 || slash == qualified.Length - 1)
    {
      throw new InvalidOperationException(
        $"Model \"{id}\" has no Pi mapping. Pass a fully qualified Pi id (\"provider/id\") or add it to the runtime's modelMap — a bare id would be fuzzy-matched by Pi and could select a different model.");
    }
    var provider = qualified[..slash];
    if (!providers.TryGetValue(provider, out var access))
    {
      throw new InvalidOperationException(
        $"Pi provider \"{provider}\" (model \"{qualified}\") is not configured: add it to the runtime's providers with its key env var and API host.");
    }
    return new ResolvedPiModel(provider, qualified[(slash + 1)..], qualified, access);
  }
}

public static class PiEvents
{
  public static string[] SplitJsonlRecords(string text)
  {
    var output = new List<string>();
    foreach (var raw in text.Split('\n'))
    {
      var record = raw.EndsWith('\r') ? raw[..^1] : raw;
      if (!string.IsNullOrWhiteSpace(record)) output.Add(record);
    }
    return [.. output];
  }

  private static AgentRunUsage? AddUsage(AgentRunUsage? total, JsonObject? u)
  {
    if (u is null) return total;
    var input = (total?.InputTokens ?? 0) + (AgentRuntimeSupport.ReadInt(u["input"]) ?? 0);
    var output = (total?.OutputTokens ?? 0) + (AgentRuntimeSupport.ReadInt(u["output"]) ?? 0);
    var cacheRead = (total?.CacheReadTokens ?? 0) + (AgentRuntimeSupport.ReadInt(u["cacheRead"]) ?? 0);
    var cacheCreation = (total?.CacheCreationTokens ?? 0) + (AgentRuntimeSupport.ReadInt(u["cacheWrite"]) ?? 0);
    return new AgentRunUsage(input, output, cacheRead, cacheCreation);
  }

  public static PiRunSummary SummarizePiEvents(string stdout)
  {
    var sawSessionHeader = false;
    var settled = false;
    string? lastStopReason = null;
    string? lastErrorMessage = null;
    var lastText = "";
    var answeredBy = new List<string>();
    string? retryFailure = null;
    AgentRunUsage? usage = null;
    var lines = new List<string>();
    var unparsed = 0;

    var records = SplitJsonlRecords(stdout);
    for (var index = 0; index < records.Length; index++)
    {
      JsonNode? parsed;
      try
      {
        parsed = JsonNode.Parse(records[index]);
      }
      catch (JsonException)
      {
        unparsed++;
        continue;
      }
      if (parsed is not JsonObject ev) continue;
      var eventType = AgentRuntimeSupport.ReadString(ev["type"]);
      switch (eventType)
      {
        case "session":
          if (index == 0) sawSessionHeader = true;
          break;
        case "agent_settled":
          settled = true;
          break;
        case "message_end":
          {
            if (ev["message"] is not JsonObject message || AgentRuntimeSupport.ReadString(message["role"]) != "assistant")
            {
              break;
            }
            usage = AddUsage(usage, message["usage"] as JsonObject);
            lastStopReason = AgentRuntimeSupport.ReadString(message["stopReason"]);
            lastErrorMessage = AgentRuntimeSupport.ReadString(message["errorMessage"]);
            var textParts = new List<string>();
            if (message["content"] is JsonArray contentArr)
            {
              foreach (var item in contentArr)
              {
                if (item is JsonObject block &&
                    AgentRuntimeSupport.ReadString(block["type"]) == "text" &&
                    AgentRuntimeSupport.ReadString(block["text"]) is { } text)
                {
                  textParts.Add(text);
                }
              }
            }
            lastText = string.Join("\n\n", textParts);
            var msgProvider = AgentRuntimeSupport.ReadString(message["provider"]);
            var msgModel = AgentRuntimeSupport.ReadString(message["model"]);
            if (!string.IsNullOrEmpty(msgProvider) && !string.IsNullOrEmpty(msgModel))
            {
              var who = $"{msgProvider}/{msgModel}";
              if (!answeredBy.Contains(who, StringComparer.Ordinal)) answeredBy.Add(who);
            }
            if (lastStopReason is "error" or "aborted")
            {
              lines.Add($"[pi] assistant {lastStopReason}: {lastErrorMessage ?? ""}");
            }
            break;
          }
        case "tool_execution_start":
          {
            var args = ev["args"] as JsonObject;
            var detail = AgentRuntimeSupport.ReadString(args?["command"])
              ?? AgentRuntimeSupport.ReadString(args?["path"])
              ?? "";
            var line = $"[pi] {AgentRuntimeSupport.JsString(ev["toolName"])} {detail}".TrimEnd();
            if (line.Length > 300) line = line[..300];
            lines.Add(line);
            break;
          }
        case "tool_execution_end":
          if (AgentRuntimeSupport.ReadBool(ev["isError"]) == true)
          {
            lines.Add($"[pi] {AgentRuntimeSupport.JsString(ev["toolName"])} failed");
          }
          break;
        case "compaction_end":
          {
            var result = ev["result"] as JsonObject;
            usage = AddUsage(usage, result?["usage"] as JsonObject);
            lines.Add($"[pi] context compacted ({AgentRuntimeSupport.JsString(ev["reason"])})");
            break;
          }
        case "auto_retry_start":
          {
            var errMsg = ev["errorMessage"] is not null && ev["errorMessage"]!.GetValueKind() != JsonValueKind.Null
              ? AgentRuntimeSupport.JsString(ev["errorMessage"])
              : "";
            lines.Add($"[pi] retry {AgentRuntimeSupport.JsString(ev["attempt"])}/{AgentRuntimeSupport.JsString(ev["maxAttempts"])}: {errMsg}");
            break;
          }
        case "auto_retry_end":
          if (AgentRuntimeSupport.ReadBool(ev["success"]) == false)
          {
            retryFailure = ev["finalError"] is not null && ev["finalError"]!.GetValueKind() != JsonValueKind.Null
              ? AgentRuntimeSupport.JsString(ev["finalError"])
              : "retries exhausted";
            lines.Add($"[pi] retries exhausted: {retryFailure}");
          }
          else
          {
            retryFailure = null;
          }
          break;
        default:
          break;
      }
    }

    return new PiRunSummary(
      SawSessionHeader: sawSessionHeader,
      Settled: settled,
      LastStopReason: lastStopReason,
      LastErrorMessage: lastErrorMessage,
      LastText: lastText,
      AnsweredBy: [.. answeredBy],
      RetryFailure: retryFailure,
      Usage: usage,
      Lines: [.. lines],
      Unparsed: unparsed);
  }
}

public sealed class PiAgentRuntime : IAgentRuntimeProvider
{
  public const string DefaultPiCliPackage = "@earendil-works/pi-coding-agent@1.0.0";
  public const string DefaultModelName = "claude-sonnet-5-5";
  public const int DefaultTimeoutMs = 600_000;
  public const int DefaultSetupSlackMs = 240_000;

  public static readonly string[] RuntimeAllowedHosts =
  [
    "github.com",
    "api.github.com",
    "codeload.github.com",
    "objects.githubusercontent.com",
    "registry.npmjs.org"
  ];

  private static readonly Regex ThinkingSuffixPattern = new(
    @":(off|minimal|low|medium|high|xhigh|max)\z",
    RegexOptions.CultureInvariant);

  private readonly Bonds bonds;
  private readonly TimeProvider clock;
  private readonly int timeoutMs;
  private readonly string cliPackage;
  private readonly string defaultModel;
  private readonly int setupSlackMs;
  private readonly bool approveProjectFiles;
  private readonly string[]? tools;
  private readonly Dictionary<string, string> modelMap;
  private readonly Dictionary<string, PiProviderAccess> providers;

  public string Name => "pi";

  public PiAgentRuntime(Bonds bonds, PiRuntimeConfig? config = null, TimeProvider? clock = null)
  {
    this.bonds = bonds;
    this.clock = clock ?? TimeProvider.System;
    timeoutMs = config?.TimeoutMs ?? DefaultTimeoutMs;
    cliPackage = config?.CliPackage ?? DefaultPiCliPackage;
    defaultModel = config?.DefaultModel ?? DefaultModelName;
    setupSlackMs = config?.SetupSlackMs ?? DefaultSetupSlackMs;
    approveProjectFiles = config?.ApproveProjectFiles ?? false;
    tools = config?.Tools;
    modelMap = new Dictionary<string, string>(PiModels.DefaultModelMap, StringComparer.Ordinal);
    if (config?.ModelMap is not null)
    {
      foreach (var (k, v) in config.ModelMap) modelMap[k] = v;
    }
    providers = new Dictionary<string, PiProviderAccess>(PiModels.Providers, StringComparer.Ordinal);
    if (config?.Providers is not null)
    {
      foreach (var (k, v) in config.Providers) providers[k] = v;
    }
  }

  private static string StripThinking(string model) =>
    ThinkingSuffixPattern.Replace(model, "");

  private string PiCommand(ResolvedPiModel resolved)
  {
    var parts = new List<string>
    {
      "pi",
      "--mode json",
      "--no-session",
      "--offline",
      approveProjectFiles ? "--approve" : "--no-approve",
      $"--model {AgentRuntimeSupport.ShellQuote(resolved.Qualified)}"
    };
    if (tools is { Length: > 0 })
    {
      parts.Add($"--tools {AgentRuntimeSupport.ShellQuote(string.Join(',', tools))}");
    }
    return string.Join(' ', parts);
  }

  public async Task<AgentRunArtifact> RunAsync(AgentRunSpec spec, AgentRunOptions options, CancellationToken cancel = default)
  {
    var provider = bonds.For<IAgentSandboxProvider>("@molecule/api-code-sandbox").RequireProvider();
    var totalBudgetMs = spec.TimeoutMs ?? timeoutMs;
    var sandboxBudgetMs = totalBudgetMs + setupSlackMs;
    var started = clock.GetUtcNow().ToUnixTimeMilliseconds();
    var logs = new List<string>();
    void Log(string line)
    {
      logs.Add(line);
      try { options.OnLog?.Invoke(line); } catch (Exception) { }
    }
    void AbortCheck()
    {
      if (options.Signal.IsCancellationRequested || cancel.IsCancellationRequested)
      {
        throw new AgentRuntimeSupport.CancelledRunException();
      }
    }

    string? sandboxId = null;
    try
    {
      AbortCheck();
      AgentRuntimeSupport.AssertValidRepoAndToken(spec.RepoUrl, options.Env);

      var resolved = PiModels.ResolvePiModel(
        !string.IsNullOrEmpty(spec.Model) ? spec.Model : defaultModel,
        modelMap,
        providers);
      var modelKey = options.Env.GetValueOrDefault(resolved.Access.KeyEnv);
      if (string.IsNullOrEmpty(modelKey))
      {
        throw new InvalidOperationException(
          $"{resolved.Access.KeyEnv} is missing from opts.env — Pi needs it to call {resolved.Provider} ({resolved.Qualified}).");
      }

      var allowOut = new[] { resolved.Access.Host }
        .Concat(RuntimeAllowedHosts)
        .Concat(spec.AllowedHosts ?? [])
        .Distinct(StringComparer.Ordinal)
        .ToArray();
      AgentRuntimeSupport.AssertProbeSafeHosts(allowOut);

      var handle = await provider.CreateAsync(new AgentSandboxConfig(
        ProjectId: $"agent-run-{AgentRuntimeSupport.ToBase36(clock.GetUtcNow().ToUnixTimeMilliseconds())}",
        Env: new Dictionary<string, string>(),
        Labels: new Dictionary<string, string> { ["molecule.agent-run"] = "1" }), cancel);
      sandboxId = handle.Id;

      if (handle is not INetworkCapableAgentSandbox networkSandbox)
      {
        throw new InvalidOperationException("sandbox provider cannot enforce per-run egress; refusing agent run");
      }
      await networkSandbox.ApplyNetworkAsync(allowOut, cancel);
      await AgentRuntimeSupport.AssertEgressAsync(handle, allowOut, cancel);
      AbortCheck();

      await AgentRuntimeSupport.CloneRepoAsync(handle, spec, options.Env, sandboxBudgetMs, cancel);
      AbortCheck();

      var nodeCheck = await handle.ExecAsync(
        "node -e \"const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=19)?0:1)\"",
        new AgentExecOptions(Timeout: 15_000),
        cancel);
      if (nodeCheck.ExitCode != 0)
      {
        throw new InvalidOperationException("pi CLI needs Node.js >= 22.19 in the sandbox image.");
      }

      var install = await handle.ExecAsync(
        $"npm install -g --ignore-scripts {AgentRuntimeSupport.ShellQuote(cliPackage)}",
        new AgentExecOptions(Timeout: Math.Min(300_000, sandboxBudgetMs)),
        cancel);
      if (install.ExitCode != 0)
      {
        throw new InvalidOperationException($"pi CLI install failed: {AgentRuntimeSupport.Truncate(SecretRedactor.RedactSecrets(install.Stderr), 300)}");
      }
      AbortCheck();

      await handle.WriteFileAsync(AgentRuntimeSupport.PromptPath, spec.Instructions, cancel);
      var deadlineMs = Math.Max(30_000, totalBudgetMs - (int)(clock.GetUtcNow().ToUnixTimeMilliseconds() - started));
      var agentStarted = clock.GetUtcNow().ToUnixTimeMilliseconds();
      var agentEnv = new Dictionary<string, string>(StringComparer.Ordinal)
      {
        ["PI_OFFLINE"] = "1",
        ["PI_SKIP_VERSION_CHECK"] = "1",
        ["PI_TELEMETRY"] = "0",
        [resolved.Access.KeyEnv] = modelKey
      };
      var agent = await handle.ExecAsync(
        $"cd {AgentRuntimeSupport.RepoDir} && cat {AgentRuntimeSupport.PromptPath} | {PiCommand(resolved)}",
        new AgentExecOptions(Env: agentEnv, Timeout: deadlineMs),
        cancel);
      AbortCheck();

      var events = PiEvents.SummarizePiEvents(agent.Stdout);
      foreach (var line in events.Lines) Log(AgentRuntimeSupport.Redact(line, options.Env));
      if (!string.IsNullOrEmpty(events.LastText))
      {
        Log(AgentRuntimeSupport.Redact(AgentRuntimeSupport.Tail(events.LastText, 4000), options.Env));
      }
      if (events.Unparsed > 0)
      {
        Log($"[agent-run] {events.Unparsed.ToString(CultureInfo.InvariantCulture)} non-JSON stdout record(s) ignored");
      }
      if (!events.SawSessionHeader)
      {
        Log($"[agent-run] pi wrote no session header: {AgentRuntimeSupport.Tail(AgentRuntimeSupport.Redact(agent.Stderr, options.Env), 1000)}");
      }

      var exitStatus = "completed";
      if (!events.Settled)
      {
        var ranOut = clock.GetUtcNow().ToUnixTimeMilliseconds() - agentStarted >= deadlineMs - 1_000;
        exitStatus = ranOut ? "timeout" : "failed";
        Log($"[agent-run] pi ended before agent_settled (exit {agent.ExitCode.ToString(CultureInfo.InvariantCulture)})");
      }
      else if (events.LastStopReason == "aborted")
      {
        exitStatus = "cancelled";
      }
      else if (events.LastStopReason == "error" ||
               events.LastStopReason is null ||
               events.RetryFailure is not null ||
               agent.ExitCode != 0)
      {
        exitStatus = "failed";
      }

      var expectedWho = $"{resolved.Provider}/{StripThinking(resolved.Model)}";
      var wrongModel = events.AnsweredBy.Where(who => !string.Equals(who, expectedWho, StringComparison.Ordinal)).ToArray();
      if (wrongModel.Length > 0)
      {
        exitStatus = "failed";
        Log($"[agent-run] pi answered with {string.Join(", ", wrongModel)}, not the requested {resolved.Qualified}");
      }

      var stage = await handle.ExecAsync(
        $"cd {AgentRuntimeSupport.RepoDir} && git add -A && (git diff --cached --stat && git diff --cached)",
        new AgentExecOptions(Timeout: 60_000),
        cancel);
      var patch = AgentRuntimeSupport.ExtractPatch(stage.Stdout);

      return new AgentRunArtifact(
        ExitStatus: exitStatus,
        Patch: patch,
        Logs: AgentRuntimeSupport.Redact(string.Join('\n', logs), options.Env),
        Usage: events.Usage,
        SandboxId: sandboxId,
        ComputeMs: clock.GetUtcNow().ToUnixTimeMilliseconds() - started);
    }
    catch (Exception error)
    {
      var cancelled = error is AgentRuntimeSupport.CancelledRunException;
      var timedOut = !cancelled && AgentRuntimeSupport.IsTimeoutError(error);
      var exitStatus = cancelled ? "cancelled" : timedOut ? "timeout" : "failed";
      var label = cancelled ? "cancelled by caller" : timedOut ? "task budget exhausted" : "run failed";
      return new AgentRunArtifact(
        ExitStatus: exitStatus,
        Patch: "",
        Logs: AgentRuntimeSupport.Redact($"{string.Join('\n', logs)}\n[agent-run] {label}: {error.Message}", options.Env),
        Usage: null,
        SandboxId: sandboxId,
        ComputeMs: clock.GetUtcNow().ToUnixTimeMilliseconds() - started);
    }
    finally
    {
      if (!string.IsNullOrEmpty(sandboxId))
      {
        try
        {
          await provider.DestroyAsync(sandboxId, CancellationToken.None);
        }
        catch (Exception)
        {
          // Tolerated on purpose: artifact already collected.
        }
      }
    }
  }
}
