using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Molecule.Core;

namespace Molecule.Tests;

public class AgentRuntimeVendorTests
{
  private static readonly string GhToken = "ghp_" + new string('a', 36);
  private const string AnthropicKey = "test-fake-anthropic-key";
  private const string DeepSeekKey = "test-fake-deepseek-key";

  private static readonly Regex AskpassPathPattern = new(@"/tmp/\.mol-git-askpass-[0-9a-f]{32}", RegexOptions.CultureInvariant);
  private static readonly Regex AskpassStagePattern = new(
    @"printf %s '([^']+)' \| base64 -d > (/tmp/\.mol-git-askpass-[0-9a-f]{32}) && chmod 700 \2",
    RegexOptions.CultureInvariant);
  private static readonly Regex ProbeHostExtract = new(@"fetch\('https://([^/]+)/", RegexOptions.CultureInvariant);
  private static readonly Regex ProjectIdPattern = new(@"^agent-run-[0-9a-z]+\z", RegexOptions.CultureInvariant);

  private static void AssertJsonEqual(JsonNode? expected, JsonNode? actual, string label)
  {
    var normalized = actual is null ? null : JsonNode.Parse(actual.ToJsonString());
    Assert.True(
      JsonNode.DeepEquals(expected, normalized),
      $"{label}:\nexpected: {expected?.ToJsonString()}\nactual:   {normalized?.ToJsonString()}");
  }

  private static JsonObject CaptureSync(Func<JsonNode?> action)
  {
    try
    {
      return new JsonObject { ["value"] = action() };
    }
    catch (Exception ex)
    {
      return new JsonObject { ["error"] = ex.Message };
    }
  }

  private static async Task<JsonObject> CaptureAsync(Func<Task<JsonNode?>> action)
  {
    try
    {
      return new JsonObject { ["value"] = await action() };
    }
    catch (Exception ex)
    {
      return new JsonObject { ["error"] = ex.Message };
    }
  }

  private static JsonObject SummarizeArtifact(AgentRunArtifact artifact)
  {
    var obj = new JsonObject
    {
      ["exitStatus"] = artifact.ExitStatus,
      ["patch"] = artifact.Patch,
      ["logs"] = artifact.Logs,
      ["computeMsValid"] = artifact.ComputeMs.HasValue && artifact.ComputeMs.Value >= 0
    };
    if (artifact.Usage is not null) obj["usage"] = AgentRunJson.ToJson(artifact.Usage);
    if (!string.IsNullOrEmpty(artifact.SandboxId)) obj["sandboxId"] = artifact.SandboxId;
    return obj;
  }

  private class FakeSandboxBase(
    IEnumerable<AgentExecResult>? execResults = null,
    IReadOnlyDictionary<string, int>? probeExit = null,
    string? execThrowOn = null) : IAgentSandbox
  {
    private readonly Queue<AgentExecResult> queue = new(execResults ?? []);

    public string Id => "sbx-test-1";
    public string Status => "running";
    public string PreviewUrl => "";
    public string[]? AppliedNetwork { get; protected set; }
    public JsonArray Execs { get; } = [];
    public JsonArray Written { get; } = [];

    public Task<AgentExecResult> ExecAsync(string command, AgentExecOptions? options = null, CancellationToken cancel = default)
    {
      var normalized = AskpassPathPattern.Replace(command, "/tmp/.mol-git-askpass-<HEX32>");
      var envObj = new JsonObject();
      if (options?.Env is not null)
      {
        foreach (var (k, v) in options.Env) envObj[k] = v;
      }
      var entry = new JsonObject
      {
        ["cmd"] = normalized
      };
      var stageMatch = AskpassStagePattern.Match(command);
      if (stageMatch.Success)
      {
        var decoded = Encoding.UTF8.GetString(Convert.FromBase64String(stageMatch.Groups[1].Value));
        entry["decodedAskpass"] = decoded;
      }
      entry["env"] = envObj;
      entry["hasTimeout"] = options?.Timeout is > 0;
      Execs.Add(entry);

      if (!string.IsNullOrEmpty(execThrowOn) && command.Contains(execThrowOn, StringComparison.Ordinal))
      {
        throw new InvalidOperationException("Command timed out after 600000ms");
      }

      if (command.Contains("fetch('https://", StringComparison.Ordinal))
      {
        var host = ProbeHostExtract.Match(command).Groups[1].Value;
        var exitCode = probeExit is not null && probeExit.TryGetValue(host, out var custom)
          ? custom
          : host == "example.com" ? 1 : 0;
        return Task.FromResult(new AgentExecResult("", "", exitCode));
      }

      var next = queue.Count > 0 ? queue.Dequeue() : new AgentExecResult("", "", 0);
      return Task.FromResult(next);
    }

    public Task WriteFileAsync(string path, string content, CancellationToken cancel = default)
    {
      Written.Add(new JsonObject { ["path"] = path, ["content"] = content });
      return Task.CompletedTask;
    }
  }

  private sealed class NetworkFakeSandbox(
    IEnumerable<AgentExecResult>? execResults = null,
    IReadOnlyDictionary<string, int>? probeExit = null,
    string? execThrowOn = null) : FakeSandboxBase(execResults, probeExit, execThrowOn), INetworkCapableAgentSandbox
  {
    public Task ApplyNetworkAsync(string[] allowOut, CancellationToken cancel = default)
    {
      AppliedNetwork = allowOut;
      return Task.CompletedTask;
    }
  }

  private sealed class FakeSandboxProvider(FakeSandboxBase sandbox) : IAgentSandboxProvider
  {
    public string Name => "fake";
    public JsonArray Created { get; } = [];
    public JsonArray Destroyed { get; } = [];

    public Task<IAgentSandbox> CreateAsync(AgentSandboxConfig config, CancellationToken cancel = default)
    {
      var envObj = new JsonObject();
      if (config.Env is not null)
      {
        foreach (var (k, v) in config.Env) envObj[k] = v;
      }
      var labelsObj = new JsonObject();
      if (config.Labels is not null)
      {
        foreach (var (k, v) in config.Labels) labelsObj[k] = v;
      }
      Created.Add(new JsonObject
      {
        ["projectIdValid"] = ProjectIdPattern.IsMatch(config.ProjectId),
        ["env"] = envObj,
        ["labels"] = labelsObj
      });
      return Task.FromResult<IAgentSandbox>(sandbox);
    }

    public Task DestroyAsync(string id, CancellationToken cancel = default)
    {
      Destroyed.Add(id);
      return Task.CompletedTask;
    }
  }

  private static (Bonds Bonds, FakeSandboxProvider Provider) WireSandbox(FakeSandboxBase sandbox)
  {
    var bonds = new Bonds([]);
    var provider = new FakeSandboxProvider(sandbox);
    bonds.For<IAgentSandboxProvider>("@molecule/api-code-sandbox").SetProvider(provider);
    return (bonds, provider);
  }

  private static JsonObject BuildRunSnapshot(
    AgentRunArtifact artifact,
    FakeSandboxProvider provider,
    FakeSandboxBase sandbox,
    List<string>? onLogs = null)
  {
    var obj = new JsonObject
    {
      ["artifact"] = SummarizeArtifact(artifact)
    };
    if (onLogs is not null)
    {
      obj["onLogs"] = new JsonArray(onLogs.Select(l => (JsonNode?)JsonValue.Create(l)).ToArray());
    }
    obj["created"] = provider.Created.DeepClone();
    obj["destroyed"] = provider.Destroyed.DeepClone();
    obj["appliedNetwork"] = sandbox.AppliedNetwork is null
      ? null
      : new JsonArray(sandbox.AppliedNetwork.Select(h => (JsonNode?)JsonValue.Create(h)).ToArray());
    obj["execs"] = sandbox.Execs.DeepClone();
    obj["written"] = sandbox.Written.DeepClone();
    return obj;
  }

  private static AgentExecResult Ok(string stdout = "") => new(stdout, "", 0);
  private static AgentExecResult Fail(string stderr = "") => new("", stderr, 1);

  private static string ReadPiFixture(string filename) =>
    File.ReadAllText(Path.Combine(
      AppContext.BaseDirectory,
      "../../../../../packages/api/bonds/agent-runtime/pi/src/__tests__/fixtures",
      filename));

  [Fact]
  public async Task PublishedClaudeCodeAgentRuntime()
  {
    var redactionCases = new[]
    {
      string.Concat("API_KEY=", "sk-", "1234567890", "abcdef"),
      "export DATABASE_URL=postgres://user:pass@host/db",
      "Error: DATABASE_URL=postgres://user:pass@host/db",
      "author=lukehager",
      "authorization=Bearer tok123456",
      "auth={authClient}",
      "auth=<AuthProvider />",
      "{\"api_key\": \"sk-secret-value\", \"password\": \"\", \"password\": \"current-password\"}",
      "{ token: 'tok-abc-123', password: 'new-password' }",
      "\"@molecule/app-auth\": \"1.2.0\"",
      "\"jsonwebtoken\": \"9.0.2\"",
      "type AuthState = 'authenticated' | 'guest'",
      "{\"secret\": \"cut-off-before-quote\nnext line",
      "MAILGUN_APIKEY=key-12345\nDB_PWD=supersecret\nSERVICE_ACCOUNT={\"k\":\"v\"}"
    };

    var expected = (await Published.RunJson("agent-runtime-vendors.mjs", JsonSerializer.Serialize(new
    {
      vendor = "claude-code",
      redactionCases
    }))).AsObject();

    // 1. SecretRedactor parity against @molecule/api-ai-tools
    var actualRedaction = new JsonArray();
    foreach (var sample in redactionCases)
    {
      actualRedaction.Add(new JsonObject
      {
        ["sample"] = sample,
        ["redacted"] = SecretRedactor.RedactSecrets(sample),
        ["redactedInCode"] = SecretRedactor.RedactSecretsInCode(sample)
      });
    }
    AssertJsonEqual(expected["redactionCases"], actualRedaction, "redactionCases");

    var spec = new AgentRunSpec("https://github.com/acme/widgets", "Fix the failing test.");

    // 2. Missing sandbox provider throws BEFORE try/catch
    var emptyBonds = new Bonds([]);
    var defaultRuntime = new ClaudeCodeAgentRuntime(emptyBonds);
    Assert.Equal(expected["name"]!.GetValue<string>(), defaultRuntime.Name);
    AssertJsonEqual(expected["runtimeAllowedHosts"], JsonSerializer.SerializeToNode(ClaudeCodeAgentRuntime.RuntimeAllowedHosts), "claude runtimeAllowedHosts");

    var missingSandbox = await CaptureAsync(async () => AgentRunJson.ToJson(
      await defaultRuntime.RunAsync(spec, new AgentRunOptions(new Dictionary<string, string>
      {
        ["GITHUB_TOKEN"] = GhToken,
        ["ANTHROPIC_API_KEY"] = AnthropicKey
      }))));
    AssertJsonEqual(expected["missingSandbox"], missingSandbox, "missingSandbox");

    // 3. Happy path with baseBranch, allowedHosts, modelUsage, broker env + arbitrary key, throwing onLog
    var happyFake = new NetworkFakeSandbox([
      Ok(), // askpass stage
      Ok(), // clone
      Ok(), // fetch + checkout
      Ok(), // askpass cleanup
      Ok(), // npm install
      Ok("progress...\n" + JsonSerializer.Serialize(new
      {
        result = $"All fixed! leak={AnthropicKey} API_KEY=should-mask",
        modelUsage = new Dictionary<string, object>
        {
          ["claude-opus-5-5"] = new
          {
            inputTokens = 120,
            outputTokens = 45,
            cacheReadInputTokens = 30,
            cacheCreationInputTokens = 15
          }
        }
      })),
      Ok(" f | 1 +\n 1 file changed\ndiff --git a/f b/f\n+++ b/f\n+ok")
    ]);
    var (happyBonds, happyProvider) = WireSandbox(happyFake);
    var happyOnLogs = new List<string>();
    var happyArtifact = await new ClaudeCodeAgentRuntime(happyBonds).RunAsync(
      spec with
      {
        BaseBranch = "release/v2",
        AllowedHosts = ["api.example-app.com"],
        Model = "claude-opus-5-5"
      },
      new AgentRunOptions(
        new Dictionary<string, string>
        {
          ["GITHUB_TOKEN"] = GhToken,
          ["ANTHROPIC_API_KEY"] = AnthropicKey,
          ["ANTHROPIC_BASE_URL"] = "https://broker.example/mcp",
          ["ANTHROPIC_AUTH_TOKEN"] = "test-fake-broker-token",
          ["ARBITRARY_KEY"] = "must-not-passthrough"
        },
        OnLog: line =>
        {
          happyOnLogs.Add(line);
          throw new InvalidOperationException("sink exploded");
        }));
    AssertJsonEqual(expected["happy"], BuildRunSnapshot(happyArtifact, happyProvider, happyFake, happyOnLogs), "claude happy");

    // 4. Usage fallback (cli.usage) + is_error: true + no GITHUB_TOKEN + custom cliPackage
    var fallbackFake = new NetworkFakeSandbox([
      Ok(), // clone
      Ok(), // install
      Ok(JsonSerializer.Serialize(new
      {
        is_error = true,
        result = "model failed",
        usage = new
        {
          input_tokens = 10,
          output_tokens = 5,
          cache_read_input_tokens = 2,
          cache_creation_input_tokens = 1
        }
      })),
      Ok() // diff
    ]);
    var (fallbackBonds, fallbackProvider) = WireSandbox(fallbackFake);
    var fallbackArtifact = await new ClaudeCodeAgentRuntime(
      fallbackBonds,
      new ClaudeCodeRuntimeConfig(CliPackage: "@anthropic-ai/claude-code@2.1.300"))
      .RunAsync(spec, new AgentRunOptions(new Dictionary<string, string> { ["ANTHROPIC_API_KEY"] = AnthropicKey }));
    AssertJsonEqual(expected["fallback"], BuildRunSnapshot(fallbackArtifact, fallbackProvider, fallbackFake), "claude fallback");

    // 5. Validation before sandbox creation
    var valFake = new NetworkFakeSandbox();
    var (valBonds, valProvider) = WireSandbox(valFake);
    var valRuntime = new ClaudeCodeAgentRuntime(valBonds);
    var badRepoUrls = new JsonArray();
    foreach (var repoUrl in new[]
    {
      "http://github.com/acme/widgets",
      "https://gitlab.com/acme/widgets",
      "https://github.com/acme/widgets/extra/deep",
      "https://github.com/acme/widgets?token=x; curl evil",
      "https://github.com/acme/widgets'; touch /tmp/pwned",
      "https://github.com/../acme/widgets"
    })
    {
      badRepoUrls.Add(SummarizeArtifact(await valRuntime.RunAsync(
        spec with { RepoUrl = repoUrl },
        new AgentRunOptions(new Dictionary<string, string> { ["GITHUB_TOKEN"] = GhToken }))));
    }
    var badTokens = new JsonArray();
    foreach (var badTok in new[] { "short", "test-fake-gh-token-value", "x; curl evil", "ghp_short" })
    {
      badTokens.Add(SummarizeArtifact(await valRuntime.RunAsync(
        spec,
        new AgentRunOptions(new Dictionary<string, string> { ["GITHUB_TOKEN"] = badTok }))));
    }
    var badHosts = new JsonArray();
    foreach (var hosts in new[]
    {
      new[] { "evil.com/'; curl evil" },
      new[] { "sub..host" },
      new[] { "host with spaces" },
      new[] { "host'); touch /tmp/pwned" }
    })
    {
      badHosts.Add(SummarizeArtifact(await valRuntime.RunAsync(
        spec with { AllowedHosts = hosts },
        new AgentRunOptions(new Dictionary<string, string> { ["GITHUB_TOKEN"] = GhToken }))));
    }
    var valActual = new JsonObject
    {
      ["badRepoUrls"] = badRepoUrls,
      ["badTokens"] = badTokens,
      ["badHosts"] = badHosts,
      ["created"] = valProvider.Created.DeepClone(),
      ["destroyed"] = valProvider.Destroyed.DeepClone(),
      ["appliedNetwork"] = null,
      ["execs"] = valFake.Execs.DeepClone(),
      ["written"] = valFake.Written.DeepClone()
    };
    AssertJsonEqual(expected["validation"], valActual, "claude validation");

    // 6. Bare sandbox without applyNetwork
    var bareFake = new FakeSandboxBase();
    var (bareBonds, bareProvider) = WireSandbox(bareFake);
    var bareArtifact = await new ClaudeCodeAgentRuntime(bareBonds).RunAsync(
      spec,
      new AgentRunOptions(new Dictionary<string, string>
      {
        ["GITHUB_TOKEN"] = GhToken,
        ["ANTHROPIC_API_KEY"] = AnthropicKey
      }));
    AssertJsonEqual(expected["bare"], BuildRunSnapshot(bareArtifact, bareProvider, bareFake), "claude bare");

    // 7. Egress failures
    var unreachableFake = new NetworkFakeSandbox(probeExit: new Dictionary<string, int> { ["cdn.example-app.com"] = 1 });
    var (unreachableBonds, unreachableProvider) = WireSandbox(unreachableFake);
    var unreachableArtifact = await new ClaudeCodeAgentRuntime(unreachableBonds).RunAsync(
      spec with { AllowedHosts = ["api.example-app.com", "cdn.example-app.com"] },
      new AgentRunOptions(new Dictionary<string, string> { ["GITHUB_TOKEN"] = GhToken }));
    AssertJsonEqual(expected["unreachable"], BuildRunSnapshot(unreachableArtifact, unreachableProvider, unreachableFake), "claude unreachable");

    var canaryFake = new NetworkFakeSandbox(probeExit: new Dictionary<string, int> { ["example.com"] = 0 });
    var (canaryBonds, canaryProvider) = WireSandbox(canaryFake);
    var canaryArtifact = await new ClaudeCodeAgentRuntime(canaryBonds).RunAsync(
      spec,
      new AgentRunOptions(new Dictionary<string, string> { ["GITHUB_TOKEN"] = GhToken }));
    AssertJsonEqual(expected["canary"], BuildRunSnapshot(canaryArtifact, canaryProvider, canaryFake), "claude canary");

    // 8. Clone failure redacts token & destroys sandbox
    var cloneFailFake = new NetworkFakeSandbox([
      Ok(),
      new AgentExecResult("", $"fatal: could not read Username for https://x-access-token:{GhToken}@github.com", 128),
      Ok()
    ]);
    var (cloneFailBonds, cloneFailProvider) = WireSandbox(cloneFailFake);
    var cloneFailArtifact = await new ClaudeCodeAgentRuntime(cloneFailBonds).RunAsync(
      spec,
      new AgentRunOptions(new Dictionary<string, string> { ["GITHUB_TOKEN"] = GhToken }));
    AssertJsonEqual(expected["cloneFail"], BuildRunSnapshot(cloneFailArtifact, cloneFailProvider, cloneFailFake), "claude cloneFail");

    // 9. Timeout error
    var timeoutFake = new NetworkFakeSandbox(execThrowOn: "claude -p");
    var (timeoutBonds, timeoutProvider) = WireSandbox(timeoutFake);
    var timeoutArtifact = await new ClaudeCodeAgentRuntime(timeoutBonds).RunAsync(
      spec,
      new AgentRunOptions(new Dictionary<string, string> { ["ANTHROPIC_API_KEY"] = AnthropicKey }));
    AssertJsonEqual(expected["timeout"], BuildRunSnapshot(timeoutArtifact, timeoutProvider, timeoutFake), "claude timeout");

    // 10. Pre-aborted signal
    var cancelFake = new NetworkFakeSandbox();
    var (cancelBonds, cancelProvider) = WireSandbox(cancelFake);
    using var cts = new CancellationTokenSource();
    cts.Cancel();
    var cancelArtifact = await new ClaudeCodeAgentRuntime(cancelBonds).RunAsync(
      spec,
      new AgentRunOptions(new Dictionary<string, string>(), Signal: cts.Token));
    AssertJsonEqual(expected["cancel"], BuildRunSnapshot(cancelArtifact, cancelProvider, cancelFake), "claude cancel");
  }

  [Fact]
  public async Task PublishedPiAgentRuntime()
  {
    var successRun = ReadPiFixture("success-synthetic.jsonl");
    var errorRun = ReadPiFixture("error-401-v1.0.0.jsonl");

    var expected = (await Published.RunJson("agent-runtime-vendors.mjs", JsonSerializer.Serialize(new
    {
      vendor = "pi",
      successRun,
      errorRun
    }))).AsObject();

    // 1. Constants, providers table, full 51-entry model map, model resolution & JSONL events
    var emptyBonds = new Bonds([]);
    var defaultRuntime = new PiAgentRuntime(emptyBonds);
    Assert.Equal(expected["name"]!.GetValue<string>(), defaultRuntime.Name);
    Assert.Equal(PiAgentRuntime.DefaultPiCliPackage, expected["defaultCliPackage"]!.GetValue<string>());
    AssertJsonEqual(expected["runtimeAllowedHosts"], JsonSerializer.SerializeToNode(PiAgentRuntime.RuntimeAllowedHosts), "pi runtimeAllowedHosts");

    var providersJson = new JsonObject();
    foreach (var (k, v) in PiModels.Providers)
    {
      providersJson[k] = new JsonObject { ["keyEnv"] = v.KeyEnv, ["host"] = v.Host };
    }
    AssertJsonEqual(expected["providers"], providersJson, "pi providers");

    var modelMapJson = new JsonObject();
    foreach (var (k, v) in PiModels.DefaultModelMap) modelMapJson[k] = v;
    AssertJsonEqual(expected["defaultModelMap"], modelMapJson, "pi defaultModelMap");

    var modelIds = new[]
    {
      "claude-sonnet-5-5",
      "minimax-m3",
      "minimax-m3.1-flash",
      "minimax-m4",
      "gpt-6.3-astra",
      "gpt-6.2-sol",
      "gpt-6.2-astra",
      "gemini-4-neon",
      "deepseek-v4-flash",
      "deepseek-v4-flash-vision-exp",
      "kimi-k3.1-pro",
      "openrouter/qwen/qwen3-coder",
      "anthropic/claude-opus-5-5:high",
      "glm-5.3",
      "zai/glm-5.3",
      "/leading-slash",
      "trailing-slash/"
    };
    var actualModelCases = new JsonArray();
    foreach (var id in modelIds)
    {
      actualModelCases.Add(new JsonObject
      {
        ["id"] = id,
        ["result"] = CaptureSync(() =>
        {
          var r = PiModels.ResolvePiModel(id);
          return new JsonObject
          {
            ["provider"] = r.Provider,
            ["model"] = r.Model,
            ["qualified"] = r.Qualified,
            ["access"] = new JsonObject { ["keyEnv"] = r.Access.KeyEnv, ["host"] = r.Access.Host }
          };
        })
      });
    }
    AssertJsonEqual(expected["modelCases"], actualModelCases, "pi modelCases");

    AssertJsonEqual(expected["splitSample"], JsonSerializer.SerializeToNode(PiEvents.SplitJsonlRecords("{\"a\":\"x\u2028y\"}\r\n{\"b\":\"p\u2029q\"}\n\n")), "pi splitSample");
    AssertJsonEqual(expected["summarySuccess"], AgentRunJson.ToJson(PiEvents.SummarizePiEvents(successRun)), "pi summarySuccess");
    AssertJsonEqual(expected["summaryError"], AgentRunJson.ToJson(PiEvents.SummarizePiEvents(errorRun)), "pi summaryError");
    var cutStream = string.Join('\n', PiEvents.SplitJsonlRecords(successRun).Take(9));
    AssertJsonEqual(expected["summaryCut"], AgentRunJson.ToJson(PiEvents.SummarizePiEvents(cutStream)), "pi summaryCut");
    AssertJsonEqual(
      expected["summaryRetryFailed"],
      AgentRunJson.ToJson(PiEvents.SummarizePiEvents(string.Join('\n', [
        "{\"type\":\"auto_retry_start\",\"attempt\":1,\"maxAttempts\":3,\"delayMs\":2000,\"errorMessage\":\"529 overloaded\"}",
        "{\"type\":\"auto_retry_end\",\"success\":false,\"attempt\":3,\"finalError\":\"529 overloaded\"}",
        "{\"type\":\"tool_execution_start\",\"toolName\":\"bash\",\"args\":{\"command\":\"npm test\"}}",
        "{\"type\":\"tool_execution_end\",\"toolName\":\"bash\",\"isError\":true}",
        "{\"type\":\"agent_settled\"}"
      ]))),
      "pi summaryRetryFailed");
    AssertJsonEqual(
      expected["summaryRetryRecovered"],
      AgentRunJson.ToJson(PiEvents.SummarizePiEvents(string.Join('\n', [
        "{\"type\":\"auto_retry_end\",\"success\":false,\"finalError\":\"x\"}",
        "{\"type\":\"auto_retry_end\",\"success\":true,\"attempt\":2}"
      ]))),
      "pi summaryRetryRecovered");
    AssertJsonEqual(expected["summaryUnparsed"], AgentRunJson.ToJson(PiEvents.SummarizePiEvents("not json\n{\"type\":\"agent_settled\"}\n")), "pi summaryUnparsed");

    var spec = new AgentRunSpec("https://github.com/acme/widgets", "Fix the failing test.");
    var env = new Dictionary<string, string>
    {
      ["GITHUB_TOKEN"] = GhToken,
      ["ANTHROPIC_API_KEY"] = AnthropicKey
    };

    // 2. Missing sandbox provider
    var missingSandbox = await CaptureAsync(async () => AgentRunJson.ToJson(
      await defaultRuntime.RunAsync(spec, new AgentRunOptions(env))));
    AssertJsonEqual(expected["missingSandbox"], missingSandbox, "pi missingSandbox");

    static AgentExecResult[] SetupOk(params AgentExecResult[] tail) =>
      [Ok(), Ok(), Ok(), Ok(), Ok(), .. tail];

    // 3. Happy path with success-synthetic.jsonl
    var happyFake = new NetworkFakeSandbox(SetupOk(Ok(successRun), Ok("1 file changed\ndiff --git a/f b/f\n+++ b/f\n")));
    var (happyBonds, happyProvider) = WireSandbox(happyFake);
    var happyArtifact = await new PiAgentRuntime(happyBonds).RunAsync(spec, new AgentRunOptions(env));
    AssertJsonEqual(expected["happy"], BuildRunSnapshot(happyArtifact, happyProvider, happyFake), "pi happy");

    // 4. Custom config + deepseek + approveProjectFiles + tools + thinking suffix match
    var deepseekSuccess = successRun
      .Replace("\"provider\":\"anthropic\"", "\"provider\":\"deepseek\"", StringComparison.Ordinal)
      .Replace("\"model\":\"claude-sonnet-5-5\"", "\"model\":\"deepseek-v4-pro\"", StringComparison.Ordinal);
    var deepseekFake = new NetworkFakeSandbox(SetupOk(Ok(deepseekSuccess), Ok()));
    var (deepseekBonds, deepseekProvider) = WireSandbox(deepseekFake);
    var deepseekArtifact = await new PiAgentRuntime(
      deepseekBonds,
      new PiRuntimeConfig(
        ApproveProjectFiles: true,
        Tools: ["read", "bash", "edit", "write", "grep"],
        CliPackage: "@earendil-works/pi-coding-agent@1.0.1"))
      .RunAsync(
        spec with { Model = "deepseek-v4-pro" },
        new AgentRunOptions(new Dictionary<string, string>
        {
          ["GITHUB_TOKEN"] = GhToken,
          ["DEEPSEEK_API_KEY"] = DeepSeekKey
        }));
    AssertJsonEqual(expected["deepseek"], BuildRunSnapshot(deepseekArtifact, deepseekProvider, deepseekFake), "pi deepseek");

    var thinkingFake = new NetworkFakeSandbox(SetupOk(Ok(successRun), Ok()));
    var (thinkingBonds, thinkingProvider) = WireSandbox(thinkingFake);
    var thinkingArtifact = await new PiAgentRuntime(thinkingBonds).RunAsync(
      spec with { Model = "anthropic/claude-sonnet-5-5:high" },
      new AgentRunOptions(env));
    AssertJsonEqual(expected["thinking"], BuildRunSnapshot(thinkingArtifact, thinkingProvider, thinkingFake), "pi thinking");

    // 5. Real 401 stream
    var err401Fake = new NetworkFakeSandbox(SetupOk(Ok(errorRun), Ok()));
    var (err401Bonds, _) = WireSandbox(err401Fake);
    var err401Artifact = await new PiAgentRuntime(err401Bonds).RunAsync(
      spec with { Model = "anthropic/claude-haiku-4-5" },
      new AgentRunOptions(env));
    AssertJsonEqual(expected["err401"], SummarizeArtifact(err401Artifact), "pi err401");

    // 6. Stream ends before agent_settled
    var cutFake = new NetworkFakeSandbox(SetupOk(Ok(cutStream), Ok()));
    var (cutBonds, _) = WireSandbox(cutFake);
    var cutArtifact = await new PiAgentRuntime(cutBonds).RunAsync(spec, new AgentRunOptions(env));
    AssertJsonEqual(expected["cut"], SummarizeArtifact(cutArtifact), "pi cut");

    // 7. No session header + unparsed
    var noHeaderFake = new NetworkFakeSandbox(SetupOk(new AgentExecResult("garbage\n{\"type\":\"agent_settled\"}\n", "warn stderr", 0), Ok()));
    var (noHeaderBonds, _) = WireSandbox(noHeaderFake);
    var noHeaderArtifact = await new PiAgentRuntime(noHeaderBonds).RunAsync(spec, new AgentRunOptions(env));
    AssertJsonEqual(expected["noHeader"], SummarizeArtifact(noHeaderArtifact), "pi noHeader");

    // 8. Aborted stopReason -> cancelled
    var abortedStream = successRun.Replace("\"stopReason\":\"stop\"", "\"stopReason\":\"aborted\"", StringComparison.Ordinal);
    var abortedFake = new NetworkFakeSandbox(SetupOk(Ok(abortedStream), Ok()));
    var (abortedBonds, _) = WireSandbox(abortedFake);
    var abortedArtifact = await new PiAgentRuntime(abortedBonds).RunAsync(spec, new AgentRunOptions(env));
    AssertJsonEqual(expected["aborted"], SummarizeArtifact(abortedArtifact), "pi aborted");

    // 9. Exhausted retries -> failed
    var retriedStream = successRun.Replace(
      "{\"type\":\"agent_settled\"}",
      "{\"type\":\"auto_retry_end\",\"success\":false,\"finalError\":\"529 overloaded\"}\n{\"type\":\"agent_settled\"}",
      StringComparison.Ordinal);
    var retriedFake = new NetworkFakeSandbox(SetupOk(Ok(retriedStream), Ok()));
    var (retriedBonds, _) = WireSandbox(retriedFake);
    var retriedArtifact = await new PiAgentRuntime(retriedBonds).RunAsync(spec, new AgentRunOptions(env));
    AssertJsonEqual(expected["retried"], SummarizeArtifact(retriedArtifact), "pi retried");

    // 10. Wrong model answered -> failed
    var wrongModelFake = new NetworkFakeSandbox(SetupOk(Ok(successRun), Ok()));
    var (wrongModelBonds, _) = WireSandbox(wrongModelFake);
    var wrongModelArtifact = await new PiAgentRuntime(wrongModelBonds).RunAsync(
      spec with { Model = "claude-opus-5-5" },
      new AgentRunOptions(env));
    AssertJsonEqual(expected["wrongModel"], SummarizeArtifact(wrongModelArtifact), "pi wrongModel");

    // 11. Validation before sandbox creation
    var valFake = new NetworkFakeSandbox();
    var (valBonds, valProvider) = WireSandbox(valFake);
    var valRuntime = new PiAgentRuntime(valBonds);
    var valActual = new JsonObject
    {
      ["badRepo"] = SummarizeArtifact(await valRuntime.RunAsync(spec with { RepoUrl = "https://gitlab.com/acme/widgets" }, new AgentRunOptions(env))),
      ["badTok"] = SummarizeArtifact(await valRuntime.RunAsync(spec, new AgentRunOptions(new Dictionary<string, string> { ["GITHUB_TOKEN"] = "bad", ["ANTHROPIC_API_KEY"] = AnthropicKey }))),
      ["unmappedModel"] = SummarizeArtifact(await valRuntime.RunAsync(spec with { Model = "sonnet" }, new AgentRunOptions(env))),
      ["unknownProvider"] = SummarizeArtifact(await valRuntime.RunAsync(spec with { Model = "zai/glm-5.3" }, new AgentRunOptions(env))),
      ["missingKey"] = SummarizeArtifact(await valRuntime.RunAsync(spec with { Model = "gpt-5.5" }, new AgentRunOptions(new Dictionary<string, string> { ["GITHUB_TOKEN"] = GhToken }))),
      ["badHost"] = SummarizeArtifact(await valRuntime.RunAsync(spec with { AllowedHosts = ["sub..host"] }, new AgentRunOptions(env))),
      ["created"] = valProvider.Created.DeepClone(),
      ["destroyed"] = valProvider.Destroyed.DeepClone(),
      ["appliedNetwork"] = null,
      ["execs"] = valFake.Execs.DeepClone(),
      ["written"] = valFake.Written.DeepClone()
    };
    AssertJsonEqual(expected["validation"], valActual, "pi validation");

    // 12. Bare sandbox without applyNetwork
    var bareFake = new FakeSandboxBase();
    var (bareBonds, bareProvider) = WireSandbox(bareFake);
    var bareArtifact = await new PiAgentRuntime(bareBonds).RunAsync(spec, new AgentRunOptions(env));
    AssertJsonEqual(expected["bare"], BuildRunSnapshot(bareArtifact, bareProvider, bareFake), "pi bare");

    // 13. Egress failures
    var unreachableFake = new NetworkFakeSandbox(probeExit: new Dictionary<string, int> { ["api.anthropic.com"] = 1 });
    var (unreachableBonds, _) = WireSandbox(unreachableFake);
    var unreachableArtifact = await new PiAgentRuntime(unreachableBonds).RunAsync(
      spec with { AllowedHosts = ["api.example-app.com"] },
      new AgentRunOptions(env));
    var unreachableActual = new JsonObject
    {
      ["artifact"] = SummarizeArtifact(unreachableArtifact),
      ["appliedNetwork"] = new JsonArray(unreachableFake.AppliedNetwork!.Select(h => (JsonNode?)JsonValue.Create(h)).ToArray()),
      ["execs"] = unreachableFake.Execs.DeepClone(),
      ["written"] = unreachableFake.Written.DeepClone()
    };
    AssertJsonEqual(expected["unreachable"], unreachableActual, "pi unreachable");

    var canaryFake = new NetworkFakeSandbox(probeExit: new Dictionary<string, int> { ["example.com"] = 0 });
    var (canaryBonds, _) = WireSandbox(canaryFake);
    var canaryArtifact = await new PiAgentRuntime(canaryBonds).RunAsync(spec, new AgentRunOptions(env));
    AssertJsonEqual(expected["canary"], SummarizeArtifact(canaryArtifact), "pi canary");

    // 14. Old Node (< 22.19)
    var oldNodeFake = new NetworkFakeSandbox([Ok(), Ok(), Ok(), Fail()]);
    var (oldNodeBonds, _) = WireSandbox(oldNodeFake);
    var oldNodeArtifact = await new PiAgentRuntime(oldNodeBonds).RunAsync(spec, new AgentRunOptions(env));
    AssertJsonEqual(expected["oldNode"], SummarizeArtifact(oldNodeArtifact), "pi oldNode");

    // 15. Clone failure redacts token & destroys sandbox
    var cloneFailFake = new NetworkFakeSandbox([
      Ok(),
      new AgentExecResult("", $"fatal: https://x-access-token:{GhToken}@github.com", 128),
      Ok()
    ]);
    var (cloneFailBonds, cloneFailProvider) = WireSandbox(cloneFailFake);
    var cloneFailArtifact = await new PiAgentRuntime(cloneFailBonds).RunAsync(spec, new AgentRunOptions(env));
    var cloneFailActual = new JsonObject
    {
      ["artifact"] = SummarizeArtifact(cloneFailArtifact),
      ["created"] = cloneFailProvider.Created.DeepClone(),
      ["destroyed"] = cloneFailProvider.Destroyed.DeepClone()
    };
    AssertJsonEqual(expected["cloneFail"], cloneFailActual, "pi cloneFail");

    // 16. Pre-aborted signal
    var cancelFake = new NetworkFakeSandbox();
    var (cancelBonds, cancelProvider) = WireSandbox(cancelFake);
    using var cts = new CancellationTokenSource();
    cts.Cancel();
    var cancelArtifact = await new PiAgentRuntime(cancelBonds).RunAsync(spec, new AgentRunOptions(env, Signal: cts.Token));
    var cancelActual = new JsonObject
    {
      ["artifact"] = SummarizeArtifact(cancelArtifact),
      ["created"] = cancelProvider.Created.DeepClone(),
      ["destroyed"] = cancelProvider.Destroyed.DeepClone()
    };
    AssertJsonEqual(expected["cancel"], cancelActual, "pi cancel");
  }
}
