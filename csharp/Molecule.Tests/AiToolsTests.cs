using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Molecule.Core;

namespace Molecule.Tests;

public sealed class AiToolsTests
{
  private sealed class StubSandbox(
    Func<string, Task<string>> readFile,
    Func<string, ExecRunOptions?, Task<ExecRunResult>> exec) : ISandboxLike
  {
    public Task<string> ReadFileAsync(string path) => readFile(path);
    public Task WriteFileAsync(string path, string content) => Task.CompletedTask;
    public Task DeleteFileAsync(string path) => Task.CompletedTask;
    public Task<IReadOnlyList<DirectoryEntry>> ReadDirAsync(string path) =>
      Task.FromResult<IReadOnlyList<DirectoryEntry>>([new DirectoryEntry("a.ts", "file")]);
    public Func<string, ExecRunOptions?, Task<ExecRunResult>>? ExecAsync => exec;
  }

  private static string MakeTempDir()
  {
    var dir = Path.Combine(Path.GetTempPath(), $"mol-ai-tools-cs-{Guid.NewGuid():N}");
    Directory.CreateDirectory(dir);
    return dir;
  }

  private static string? Str(JsonNode? node) =>
    node is JsonValue jv && jv.TryGetValue<string>(out var s) ? s : null;

  private static bool Bool(JsonNode? node) =>
    node is JsonValue jv && jv.TryGetValue<bool>(out var b) && b;

  private static int IntVal(JsonNode? node) =>
    node is JsonValue jv && jv.TryGetValue<int>(out var i) ? i : 0;

  private static double DoubleVal(JsonNode? node) =>
    node is JsonValue jv && jv.TryGetValue<double>(out var d) ? d : 0;

  private static string[] StrArr(JsonNode? node) =>
    node is JsonArray arr ? arr.Select(x => Str(x) ?? "").ToArray() : [];

  private static string CanonicalJson(JsonNode? node) =>
    node is null ? "null" : JsonSerializer.Serialize(SortJson(node));

  private static JsonNode? SortJson(JsonNode? node)
  {
    if (node is JsonObject obj)
    {
      var sorted = new JsonObject();
      foreach (var key in obj.Select(kv => kv.Key).OrderBy(k => k, StringComparer.Ordinal))
        sorted[key] = SortJson(obj[key]);
      return sorted;
    }
    if (node is JsonArray arr)
    {
      var copy = new JsonArray();
      foreach (var item in arr) copy.Add(SortJson(item));
      return copy;
    }
    return node?.DeepClone();
  }

  private static JsonNode NormalizeRoot(JsonNode? node, string root)
  {
    var raw = node?.ToJsonString() ?? "null";
    return JsonNode.Parse(raw.Replace(root, "<ROOT>", StringComparison.Ordinal))!;
  }

  private static string[] SortedEntryKeys(JsonNode? entriesNode)
  {
    if (entriesNode is not JsonArray arr) return [];
    return arr
      .Select(e => $"{Str(e?["name"])}:{Str(e?["type"])}")
      .OrderBy(k => k, StringComparer.Ordinal)
      .ToArray();
  }

  [Fact]
  public async Task AiToolsMatchesPublishedContract()
  {
    await VerifySchemasPromptCatalogAsync();
    await VerifyNormalizerDiffPlanAsync();
    await VerifyShellAndAnalyzersAsync();
    await VerifySuitePlaywrightTraceAsync();
    await VerifyUtilitiesAsync();
    await VerifyToolsEndToEndAsync();
  }

  private static async Task VerifySchemasPromptCatalogAsync()
  {
    var expected = await Published.RunJson("ai-tools.mjs", """{"mode":"schemas_prompt_catalog"}""");

    var expectedNames = StrArr(expected["schemaNames"]);
    Assert.Equal(expectedNames, AiToolSchemas.ToolSchemas.Keys.ToArray());
    var expectedSchemas = expected["schemas"]!.AsObject();
    foreach (var name in expectedNames)
    {
      var exp = expectedSchemas[name]!.AsObject();
      var act = AiToolSchemas.ToolSchemas[name];
      Assert.Equal(Str(exp["name"]), act.Name);
      Assert.Equal(Str(exp["description"]), act.Description);
      Assert.Equal(CanonicalJson(exp["parameters"]), CanonicalJson(act.Parameters));
    }

    var dir = MakeTempDir();
    try
    {
      Directory.CreateDirectory(Path.Combine(dir, ".agents/skills/alpha"));
      await File.WriteAllTextAsync(
        Path.Combine(dir, ".agents/skills/alpha/SKILL.md"),
        "---\nname: alpha-skill\ndescription: Alpha skill description\n---\n# Alpha\nBody here.\n");
      Directory.CreateDirectory(Path.Combine(dir, ".claude/skills/beta"));
      await File.WriteAllTextAsync(
        Path.Combine(dir, ".claude/skills/beta/SKILL.md"),
        "# Beta Heading\n\nFallback paragraph description.\n");
      Directory.CreateDirectory(Path.Combine(dir, ".claude/skills/alpha"));
      await File.WriteAllTextAsync(
        Path.Combine(dir, ".claude/skills/alpha/SKILL.md"),
        "---\nname: alpha-skill\ndescription: Duplicate ignored\n---\n");

      var backend = AiTools.CreateLocalBackend(dir);
      var discovered = (await AiTools.DiscoverSkillsAsync(backend))
        .OrderBy(d => d.Path, StringComparer.Ordinal)
        .ToArray();
      var expDiscovered = expected["discovered"]!.AsArray()
        .Select(d => (Name: Str(d?["name"]) ?? "", Desc: Str(d?["description"]) ?? "", Path: Str(d?["path"]) ?? ""))
        .OrderBy(d => d.Name, StringComparer.Ordinal)
        .ToArray();
      var actDiscovered = discovered
        .Select(d => (Name: d.Name, Desc: d.Description, Path: d.Path))
        .OrderBy(d => d.Name, StringComparer.Ordinal)
        .ToArray();
      Assert.Equal(expDiscovered, actDiscovered);

      var prompt = AiTools.BuildAgentPrompt(new PromptContext
      {
        AgentName = "TestAgent",
        ProjectRoot = "/workspace/demo",
        Tools = ["read_file", "write_file", "custom_tool"],
        ProjectDocs = "## Docs\nProject notes.",
        Skills = ["Use tests."],
        DiscoveredSkills = discovered,
        CustomSections = ["## Extra\nCustom section."],
      });
      Assert.Equal(Str(expected["prompt"]), prompt);

      static AiTool MakeTool(string name, string description) =>
        new(name, description, new JsonObject
        {
          ["type"] = "object",
          ["properties"] = new JsonObject(),
          ["required"] = new JsonArray(),
        }, _ => Task.FromResult<JsonNode?>(new JsonObject { ["ok"] = true }));

      IReadOnlyList<AiTool> all =
      [
        MakeTool("read_file", "Read files"),
        MakeTool("write_file", "Write files"),
        MakeTool("deploy_app", "Deploy application to production"),
        MakeTool("read_logs", "Read runtime server logs"),
      ];
      var loadedEvents = new List<string[]>();
      var catalog = AiTools.CreateDeferredToolCatalog(new DeferredToolCatalogOptions
      {
        Available = () => all,
        InitialNames = new HashSet<string>(StringComparer.Ordinal) { "read_file", "write_file" },
        OnLoad = names => loadedEvents.Add(names.ToArray()),
      });

      var expCat = expected["catalog"]!.AsObject();
      Assert.Equal(StrArr(expCat["initialSelected"]), catalog.Select().Select(t => t.Name).ToArray());
      Assert.Equal(Str(expCat["initialLoaderDesc"]), catalog.Loader.Description);
      Assert.Equal(CanonicalJson(expCat["listAll"]), CanonicalJson(await catalog.Loader.ExecuteAsync(new JsonObject())));
      Assert.Equal(CanonicalJson(expCat["searchDeploy"]), CanonicalJson(await catalog.Loader.ExecuteAsync(new JsonObject { ["query"] = "deploy" })));
      Assert.Equal(CanonicalJson(expCat["loadOne"]), CanonicalJson(await catalog.Loader.ExecuteAsync(new JsonObject { ["names"] = new JsonArray("deploy_app", "nonexistent") })));
      Assert.Equal(StrArr(expCat["afterLoadSelected"]), catalog.Select().Select(t => t.Name).ToArray());
      Assert.Equal(Str(expCat["afterLoaderDesc"]), catalog.Loader.Description);
      Assert.Equal(CanonicalJson(expCat["loadRest"]), CanonicalJson(await catalog.Loader.ExecuteAsync(new JsonObject { ["names"] = new JsonArray("read_logs") })));
      Assert.Equal(StrArr(expCat["allLoadedSelected"]), catalog.Select().Select(t => t.Name).ToArray());
      Assert.Equal(
        expCat["loadedEvents"]!.AsArray().Select(StrArr).ToArray(),
        loadedEvents.ToArray());
    }
    finally
    {
      Directory.Delete(dir, true);
    }
  }

  private static async Task VerifyNormalizerDiffPlanAsync()
  {
    var expected = await Published.RunJson("ai-tools.mjs", """{"mode":"normalizer_diff_plan"}""");

    var execSchema = new NormalizableSchema
    {
      Name = "exec_command",
      Parameters = AiToolSchemas.ToolSchemas["exec_command"].Parameters,
    };
    var editSchema = new NormalizableSchema
    {
      Name = "edit_file",
      Parameters = AiToolSchemas.ToolSchemas["edit_file"].Parameters,
    };

    var norm1 = AiTools.NormalizeToolInput(execSchema, new JsonObject { ["cmd"] = "echo hi", ["dir"] = "/app" });
    Assert.Equal(CanonicalJson(expected["norm1"]!["input"]), CanonicalJson(norm1.Input));
    Assert.Equal(StrArr(expected["norm1"]!["missing"]), norm1.Missing.ToArray());

    var norm2 = AiTools.NormalizeToolInput(editSchema, new JsonObject
    {
      ["file"] = "a.ts",
      ["oldString"] = "foo",
      ["newString"] = "bar",
      ["replaceAll"] = true,
    });
    Assert.Equal(CanonicalJson(expected["norm2"]!["input"]), CanonicalJson(norm2.Input));
    Assert.Equal(StrArr(expected["norm2"]!["missing"]), norm2.Missing.ToArray());

    var norm3 = AiTools.NormalizeToolInput(execSchema, new JsonObject { ["wrong"] = 1 });
    Assert.Equal(StrArr(expected["norm3"]!["missing"]), norm3.Missing.ToArray());

    var normNull = AiTools.NormalizeToolInput(execSchema, null);
    Assert.Equal(StrArr(expected["normNull"]!["missing"]), normNull.Missing.ToArray());
    Assert.Equal(Str(expected["missErr"]), AiTools.MissingParamError(execSchema, norm3.Input, norm3.Missing));

    var guarded = AiTools.GuardToolExecute(execSchema, inp =>
    {
      var cmd = Str(inp["command"]);
      if (cmd == "throw_input") throw new ToolInputError("custom input error");
      if (cmd == "throw_secret") throw new InvalidOperationException("boom API_KEY=supersecret123");
      if (string.IsNullOrEmpty(cmd)) throw new InvalidOperationException("undefined command");
      return Task.FromResult<JsonNode?>(new JsonObject { ["ran"] = cmd });
    });
    Assert.Equal(CanonicalJson(expected["gAlias"]), CanonicalJson(await guarded(new JsonObject { ["cmd"] = "ls" })));
    Assert.Equal(CanonicalJson(expected["gMissing"]), CanonicalJson(await guarded(new JsonObject { ["foo"] = "bar" })));
    Assert.Equal(CanonicalJson(expected["gInputErr"]), CanonicalJson(await guarded(new JsonObject { ["command"] = "throw_input" })));
    Assert.Equal(CanonicalJson(expected["gSecretErr"]), CanonicalJson(await guarded(new JsonObject { ["command"] = "throw_secret" })));

    var wrappedTool = AiTools.GuardAiTool(new AiTool(
      "exec_command",
      "run",
      execSchema.Parameters!,
      inp => Task.FromResult<JsonNode?>(new JsonObject { ["got"] = Str(inp?["command"]) })));
    Assert.Equal(CanonicalJson(expected["gWrapped"]), CanonicalJson(await wrappedTool.ExecuteAsync(new JsonObject { ["script"] = "pwd" })));

    var diffSame = AiTools.DiffLineCount(["a", "b"], ["a", "b"]);
    Assert.Equal(IntVal(expected["diffSame"]!["added"]), diffSame.Added);
    Assert.Equal(IntVal(expected["diffSame"]!["removed"]), diffSame.Removed);
    var diffEdit = AiTools.DiffLineCount(["a", "b", "c"], ["a", "B", "c", "d"]);
    Assert.Equal(IntVal(expected["diffEdit"]!["added"]), diffEdit.Added);
    Assert.Equal(IntVal(expected["diffEdit"]!["removed"]), diffEdit.Removed);
    var diffEmpty = AiTools.DiffLineCount([], ["x", "y"]);
    Assert.Equal(IntVal(expected["diffEmpty"]!["added"]), diffEmpty.Added);
    Assert.Equal(IntVal(expected["diffEmpty"]!["removed"]), diffEmpty.Removed);

    var plan = AiTools.CreateCommandPlan([
      ("build", "npm run build"),
      ("e2e", "npx playwright test e2e/auth.spec.ts"),
    ]);
    var wrappedCmd = AiTools.CommandWithPlan("bash /tmp/run.sh", plan);
    var parsedPlan = AiTools.CommandPlan(wrappedCmd);
    var expPlan = expected["plan"]!.AsObject();
    Assert.Equal(IntVal(expPlan["stepCount"]), plan.Steps.Count);
    Assert.Equal(StrArr(expPlan["stepIds"]), plan.Steps.Select(s => s.Id).ToArray());
    Assert.NotNull(parsedPlan);
    Assert.Equal(plan.Id, parsedPlan!.Id);
    Assert.Equal(plan.Steps.Count, parsedPlan.Steps.Count);
    Assert.Equal(Str(expPlan["logical"]), AiTools.LogicalCommandText(wrappedCmd));
    var stepLog = $"{plan.Steps[0].StartMarker}\nbuilding...\n{plan.Steps[0].EndMarker}\n{plan.Steps[1].StartMarker}\nRunning 2 tests\n";
    var viewActive = AiTools.CommandStepView(wrappedCmd, stepLog);
    Assert.Equal(Str(expPlan["stepViewActive"]!["command"]), viewActive.Command);
    Assert.Equal(Str(expPlan["stepViewActive"]!["output"]), viewActive.Output);
    Assert.Equal(Bool(expPlan["stepViewActive"]!["complete"]), viewActive.Complete);
    var viewDone = AiTools.CommandStepView(wrappedCmd, $"{stepLog}2 passed\n{plan.Steps[1].EndMarker}\n");
    Assert.Equal(Str(expPlan["stepViewDone"]!["command"]), viewDone.Command);
    Assert.Equal(Str(expPlan["stepViewDone"]!["output"]), viewDone.Output);
    Assert.Equal(Bool(expPlan["stepViewDone"]!["complete"]), viewDone.Complete);
    var awkScript = AiTools.CommandPlanLogRead(plan, 4_000_000);
    Assert.True(Bool(expPlan["hasAwkScript"]));
    Assert.Contains(plan.Steps[0].StartMarker, awkScript, StringComparison.Ordinal);
  }

  private static async Task VerifyShellAndAnalyzersAsync()
  {
    var expected = await Published.RunJson("ai-tools.mjs", """{"mode":"shell_and_analyzers"}""");

    var expDur = expected["durations"]!.AsObject();
    Assert.Equal(DoubleVal(expDur["s15"]), AiTools.DurationSeconds("15"));
    Assert.Equal(DoubleVal(expDur["s2m"]), AiTools.DurationSeconds("2m"));
    Assert.Equal(DoubleVal(expDur["s1h"]), AiTools.DurationSeconds("1h"));
    Assert.Null(expDur["s500ms"]);
    Assert.Null(AiTools.DurationSeconds("500ms"));
    Assert.Null(AiTools.DurationSeconds("abc"));

    var expBg = expected["bg"]!.AsObject();
    Assert.Equal(Bool(expBg["yes"]), AiTools.EndsInBackground("node server.js &"));
    Assert.Equal(Bool(expBg["andAnd"]), AiTools.EndsInBackground("npm run build && npm test"));
    Assert.Equal(Bool(expBg["redir"]), AiTools.EndsInBackground("cmd 2>&1"));

    var segs = AiTools.CommandSegments("FOO=1 timeout 30 npx playwright test e2e/a.spec.ts | tail -20");
    var expSegs = expected["segs"]!.AsArray();
    Assert.Equal(expSegs.Count, segs.Count);
    for (var i = 0; i < expSegs.Count; i++)
    {
      Assert.Equal(Str(expSegs[i]!["program"]), segs[i].Program);
      Assert.Equal(Str(expSegs[i]!["text"]), segs[i].Text);
      Assert.Equal(StrArr(expSegs[i]!["args"]), segs[i].Args.ToArray());
    }
    Assert.Equal(StrArr(expected["subs"]), AiTools.CommandSubstitutions("echo $(cat a.txt) `date`").ToArray());
    var execs = AiTools.ExecutedCommands("sh -c \"ls && env\"");
    Assert.Equal(
      expected["execs"]!.AsArray().Select(x => Str(x!["program"])).ToArray(),
      execs.Select(e => e.Program).ToArray());

    var located = AiTools.LocatedCommandSegments("cd app && npx playwright test > /tmp/pw.log 2>&1");
    var expLoc = expected["located"]!.AsArray();
    Assert.Equal(expLoc.Count, located.Count);
    for (var i = 0; i < expLoc.Count; i++)
    {
      Assert.Equal(Str(expLoc[i]!["program"]), located[i].Segment?.Program);
      Assert.Equal(Str(expLoc[i]!["redirectTarget"]), located[i].RedirectTarget);
      Assert.Equal(Str(expLoc[i]!["separator"]), located[i].Separator);
      Assert.Equal(Str(expLoc[i]!["terminator"]), located[i].Terminator);
    }

    Assert.Equal(IntVal(expected["argEnd"]), AiTools.StatementArgumentEnd("npx playwright test a.spec.ts 2>&1 | tail -5", 0, 29));
    var boundary = AiTools.StatementBoundary("(npx playwright test | tail -5)", 23, 31);
    Assert.NotNull(boundary);
    Assert.Equal(IntVal(expected["boundary"]!["textEnd"]), boundary!.TextEnd);
    Assert.Equal(Bool(expected["boundary"]!["leavesGroupOpen"]), boundary.LeavesGroupOpen);
    Assert.Equal(DoubleVal(expected["timeoutSec"]), AiTools.CommandTimeoutSeconds("timeout -k 5 120 npx playwright test"));
    var withoutTo = AiTools.WithoutTimeoutWrapper("timeout 120 npx playwright test e2e/a.spec.ts", s => Regex.IsMatch(s.Text, @"^playwright\s+test\b"));
    Assert.Equal(Str(expected["withoutTo"]!["command"]), withoutTo.Command);
    Assert.Equal(DoubleVal(expected["withoutTo"]!["seconds"]), withoutTo.Seconds);
    Assert.Equal(Bool(expected["inCmdPos"]!["yes"]), AiTools.RunsInCommandPosition("cd app && npx playwright test", new Regex(@"^playwright\s+test\b")));
    Assert.Equal(Bool(expected["inCmdPos"]!["no"]), AiTools.RunsInCommandPosition("grep \"playwright test\" README.md", new Regex(@"^playwright\s+test\b")));

    var expNoTests = expected["noTests"]!.AsObject();
    Assert.Equal(Bool(expNoTests["list"]), AiTools.CommandRunsNoTests("npx playwright test --list"));
    Assert.Equal(Bool(expNoTests["help"]), AiTools.CommandRunsNoTests("npx playwright test --help"));
    Assert.Equal(Bool(expNoTests["install"]), AiTools.CommandRunsNoTests("npx playwright install chromium"));
    Assert.Equal(Bool(expNoTests["real"]), AiTools.CommandRunsNoTests("npx playwright test e2e/a.spec.ts"));

    var filtRem = AiTools.OutputFilterAfterRunner("npx playwright test | grep FAIL | tail -20", s => Regex.IsMatch(s.Text, @"^playwright\s+test\b"));
    Assert.NotNull(filtRem);
    Assert.Equal(Str(expected["filterRemovable"]!["stage"]), filtRem!.Stage);
    Assert.Equal(Str(expected["filterRemovable"]!["pipe"]), filtRem.Pipe);
    Assert.Equal(Str(expected["filterRemovable"]!["command"]), filtRem.Command);
    Assert.Null(AiTools.OutputFilterAfterRunner("npx playwright test | tee out.log", s => Regex.IsMatch(s.Text, @"^playwright\s+test\b")));

    Assert.Equal(
      Str(expected["pipeNoteZeroErr"]),
      AiTools.PipelineExitCodeNote("npx tsc --noEmit | head -20", 0, "src/app.ts(10,5): error TS2322: Type string is not assignable to type number."));
    Assert.Null(AiTools.PipelineExitCodeNote("npx tsc --noEmit", 0, ""));

    var failConn = AiTools.ClassifyRunFailure("Error: connect ECONNREFUSED 127.0.0.1:4000");
    var failTimeout = AiTools.ClassifyRunFailure("TimeoutError: page.waitForSelector: Timeout 5000ms exceeded.");
    var failAssert = AiTools.ClassifyRunFailure("Error: expect(received).toBe(expected)");
    Assert.Equal(Str(expected["failConn"]!["kind"]), failConn?.Kind);
    Assert.Null(expected["failTimeout"]);
    Assert.Null(failTimeout);
    Assert.Equal(Str(expected["failAssert"]!["kind"]), failAssert?.Kind);
    Assert.Equal(Bool(expected["allConnTrue"]), AiTools.AllConnectionFailures([failConn, failConn]));
    Assert.Equal(Bool(expected["allConnFalse"]), AiTools.AllConnectionFailures([failConn, failAssert]));

    var sumFin = AiTools.SuiteSummary("Running 10 tests using 1 worker\n  8 passed (5.2s)\n  2 failed\n");
    Assert.NotNull(sumFin);
    Assert.Equal(IntVal(expected["summaryFinished"]!["announced"]), sumFin!.Announced);
    Assert.Equal(IntVal(expected["summaryFinished"]!["accounted"]), sumFin.Accounted);
    Assert.Equal(Bool(expected["summaryFinished"]!["finished"]), sumFin.Finished);
    var sumPart = AiTools.SuiteSummary("Running 10 tests using 1 worker\n  \u2713 1 a.spec.ts\n  \u2713 2 b.spec.ts\n");
    Assert.Null(expected["summaryPartial"]);
    Assert.Null(sumPart);

    Assert.Equal(IntVal(expected["exitCodeUnpiped"]), AiTools.SuiteRunExitCode(1, "2 failed\n8 passed (5s)", false));
    Assert.Null(AiTools.SuiteRunExitCode(0, "2 failed\n8 passed (5s)", true));

    var cut = AiTools.CommandCutRun(
      "timeout 60 npx playwright test | tail -20",
      new JsonObject { ["exitCode"] = 124, ["stdout"] = "Running 10 tests using 1 worker\n  \u2713 1 a.spec.ts\n", ["stderr"] = "" },
      65_000,
      120);
    Assert.NotNull(cut);
    Assert.Equal(DoubleVal(expected["cut"]!["seconds"]), cut!.Seconds);
    Assert.Equal(Str(expected["cut"]!["stoppedBy"]), cut.StoppedBy);
    Assert.Equal(Str(expected["cutSentence"]), AiTools.CutRunSentence(cut));
    Assert.Equal(Str(expected["runStateCut"]), AiTools.CommandRunState(new JsonObject { ["status"] = AiTools.CutAtBudget }));
    Assert.Equal(Str(expected["runStateOk"]), AiTools.CommandRunState(new JsonObject { ["exitCode"] = 0 }));

    Assert.Equal(AiTools.InlineScriptBudgetMs, IntVal(expected["INLINE_SCRIPT_BUDGET_MS"]));
    Assert.Equal(Str(expected["inlinePy"]), AiTools.InlineLocalScriptCommand("python3 -c 'print(1)'"));
    Assert.Null(AiTools.InlineLocalScriptCommand("npx playwright test"));
    Assert.Equal(Str(expected["inlineSentence"]), AiTools.InlineScriptRunawaySentence("python3", 20));

    Assert.Equal(AiTools.MinPeekSleepSeconds, IntVal(expected["MIN_PEEK_SLEEP_SECONDS"]));
    var sleepYes = AiTools.LeadingSleepPeek("sleep 15 && tail -20 /tmp/pw.log");
    Assert.NotNull(sleepYes);
    Assert.Equal(DoubleVal(expected["sleepYes"]!["seconds"]), sleepYes!.Seconds);
    Assert.Equal(Str(expected["sleepYes"]!["rest"]), sleepYes.Rest);
    Assert.Null(AiTools.LeadingSleepPeek("sleep 2 && echo hi"));

    var leak = AiTools.StandaloneBrowserLeak("import { chromium } from 'playwright';\nconst browser = await chromium.launch();\nconst page = await browser.newPage();\nawait page.goto('http://localhost:3000');\n");
    Assert.NotNull(leak);
    Assert.Equal(Str(expected["leak"]!["variable"]), leak!.Variable);
    Assert.Null(AiTools.StandaloneBrowserLeak("import { chromium } from 'playwright';\nconst browser = await chromium.launch();\ntry { await browser.newPage(); } finally { await browser.close(); }\n"));
    Assert.Equal(Str(expected["probeRefusal"]), AiTools.BrowserProbeRefusal(new ForegroundBrowserProbe("browser", "probe.mjs"), 290, true));
    Assert.Equal(Str(expected["probeAdvice"]), AiTools.BrowserProbeOverBudgetAdvice(new ForegroundBrowserProbe("browser", "probe.mjs")));

    Assert.Equal(Bool(expected["startsSrv"]!["yes"]), AiTools.StartsServerProgram("npx vite preview --port 4173"));
    Assert.Equal(Bool(expected["startsSrv"]!["bg"]), AiTools.StartsServerProgram("npx vite preview --port 4173 &"));
    Assert.Equal(Bool(expected["startsSrv"]!["no"]), AiTools.StartsServerProgram("npm run build"));
    var fgSrv = await AiTools.ForegroundServerCommandAsync("npx vite --port 5173", _ => Task.FromResult(""));
    Assert.NotNull(fgSrv);
    Assert.Equal(Str(expected["fgSrv"]!["program"]), fgSrv!.Program);
    Assert.Equal(Str(expected["srvRefusal"]), AiTools.ServerCommandRefusal(fgSrv, 290));
    var fgProbe = await AiTools.ForegroundBrowserProbeAsync("node /tmp/probe.mjs", _ => Task.FromResult("const browser = await chromium.launch();\nawait browser.newPage();\n"));
    Assert.Null(expected["fgProbe"]);
    Assert.Null(fgProbe);
    Assert.Equal(AiTools.ServerOverBudgetAdvice, Str(expected["SERVER_OVER_BUDGET_ADVICE"]));
  }

  private static async Task VerifySuitePlaywrightTraceAsync()
  {
    var expected = await Published.RunJson("ai-tools.mjs", """{"mode":"suite_playwright_trace"}""");

    Assert.Equal(Str(expected["withoutHd"]), AiTools.WithoutHeredocs("cat <<'EOF'\nplaywright test\nEOF\necho ok"));
    Assert.Equal(Str(expected["targets"]!["local"]), AiTools.SuiteCommandTarget("npx playwright test"));
    Assert.Equal(Str(expected["targets"]!["deployed"]), AiTools.SuiteCommandTarget("BASE_URL=https://app.example.com npx playwright test"));
    Assert.Equal(Str(expected["targets"]!["pwTarget"]), AiTools.PlaywrightCommandTarget("APP_URL=https://staging.example.com npx playwright test"));
    Assert.Equal(Bool(expected["hasCfg"]!["yes"]), AiTools.NamesSuiteConfig("npx playwright test --config=pw.config.ts"));
    Assert.Equal(Bool(expected["hasCfg"]!["no"]), AiTools.NamesSuiteConfig("npx playwright test"));
    Assert.Equal(Str(expected["withCfg"]), AiTools.WithSuiteConfig("npx playwright test e2e/a.spec.ts", "e2e/pw.config.ts"));
    Assert.Equal(Str(expected["runDir"]), AiTools.SuiteRunDirectory("cd /workspace/app && npx playwright test", "/workspace"));
    Assert.Equal(
      Str(expected["scopedRerun"]),
      AiTools.ScopedRerunCommand(
        "npx playwright test --reporter=list",
        ["e2e/auth.spec.ts:12"],
        ["should skip me"],
        "pw.config.ts",
        "/workspace",
        [new RunEnvSetting("TEST_MODE", "fullstack")]));
    Assert.Equal(Str(expected["withEnv"]), AiTools.WithRunEnv("npx playwright test", [new RunEnvSetting("TEST_MODE", "fullstack")]));
    Assert.Equal(Str(expected["resolvedSel"]), AiTools.ResolvePlaywrightSelectionPaths("cd /workspace/e2e && npx playwright test ./auth.spec.ts:12", "/workspace"));
    var inWay = AiTools.SuiteRunInTheWay<SuiteRunInFlight>("local", [new SuiteRunInFlight { RunsSuite = true, Target = "local", StoppedByCommand = false }]);
    Assert.NotNull(inWay);
    Assert.Equal(Str(expected["inTheWay"]!["target"]), inWay!.Target);

    var expDiag = expected["diagRun"]!.AsObject();
    Assert.Equal(Bool(expDiag["narrowed"]), AiTools.IsDiagnosisRun("npx playwright test e2e/auth.spec.ts"));
    Assert.Equal(Bool(expDiag["whole"]), AiTools.IsDiagnosisRun("npx playwright test"));
    Assert.Equal(Bool(expDiag["maxFail"]), AiTools.IsDiagnosisRun("npx playwright test --max-failures=1"));
    Assert.Equal(Bool(expDiag["approvedExcl"]), AiTools.IsDiagnosisRun("npx playwright test --grep-invert \"skip me\"", new DiagnosisRunContext { ApprovedExclusions = ["skip me"] }));

    var timings = AiTools.PlaywrightAttemptTimings(
      DateTimeOffset.Parse("2026-01-01T00:00:00.000Z"),
      5000,
      [
        new PlaywrightTimingStep
        {
          Title = "goto",
          Category = "pw:api",
          StartTime = DateTimeOffset.Parse("2026-01-01T00:00:00.100Z"),
          Duration = 400,
          Location = new PlaywrightLocation("e2e/a.spec.ts", 10, 5),
          Steps =
          [
            new PlaywrightTimingStep
            {
              Title = "inner",
              Category = "expect",
              StartTime = DateTimeOffset.Parse("2026-01-01T00:00:00.200Z"),
              Duration = -1,
            },
          ],
        },
      ]);
    Assert.Equal(IntVal(expected["timings"]!["version"]), timings.Version);
    Assert.Equal(Str(expected["timings"]!["startTime"]), timings.StartTime);
    Assert.Equal(DoubleVal(expected["timings"]!["durationMs"]), timings.DurationMs);
    var expSteps = expected["timings"]!["steps"]!.AsArray();
    Assert.Equal(expSteps.Count, timings.Steps.Count);
    Assert.Equal(DoubleVal(expSteps[1]!["durationMs"]), timings.Steps[1].DurationMs);
    Assert.Equal(Bool(expSteps[1]!["unfinished"]), timings.Steps[1].Unfinished);

    const string rawReport = """
      {"stats":{"expected":2,"skipped":0,"unexpected":1,"flaky":0,"duration":1234},"suites":[{"title":"e2e/auth.spec.ts","file":"e2e/auth.spec.ts","specs":[{"id":"spec-1","title":"logs in","file":"e2e/auth.spec.ts","line":12,"column":3,"tests":[{"projectName":"chromium","status":"unexpected","results":[{"retry":0,"status":"failed","duration":850,"errors":[{"message":"Error: TOKEN=abc123 failed"}],"attachments":[{"name":"trace","contentType":"application/zip","path":"/tmp/test-results/auth-logs-in/trace.zip"}]}]}]}]}]}
      """;
    var repSummary = AiTools.SummarizePlaywrightReport(rawReport, "/tmp/run.playwright.json", AiTools.RedactSecrets);
    Assert.Equal(Str(expected["reportSummary"]!["status"]), repSummary.Status);
    Assert.Single(repSummary.Failures);
    Assert.Equal(Str(expected["reportSummary"]!["failures"]![0]!["error"]), repSummary.Failures[0].Error);
    var badReport = AiTools.SummarizePlaywrightReport("{not json", "/tmp/bad.playwright.json");
    Assert.Equal(Str(expected["invalidReport"]!["status"]), badReport.Status);

    var expRepHelp = expected["reportHelpers"]!.AsObject();
    Assert.Equal(Bool(expRepHelp["carriesComplete"]), AiTools.ReportCarriesIdentities("complete"));
    Assert.Equal(Bool(expRepHelp["carriesMissing"]), AiTools.ReportCarriesIdentities("missing"));
    Assert.Equal(StrArr(expRepHelp["attPaths"]), AiTools.ReportTestAttachmentPaths(repSummary.Failures[0]).ToArray());
    Assert.Equal(Str(expRepHelp["artDir"]), AiTools.ReportTestArtifactDir(repSummary.Failures[0]));
    Assert.Equal(Bool(expRepHelp["writesTo"]), AiTools.CommandWritesReportTo("export PLAYWRIGHT_JSON_OUTPUT_FILE='/tmp/a.playwright.json'; npx playwright test", "/tmp/a.playwright.json"));
    Assert.Equal(Str(expRepHelp["pathFor"]), AiTools.PlaywrightReportPathFor("mol-bg-1-abc"));

    Assert.Equal(Bool(expected["feedbackSourceChecks"]!["ts"]), AiTools.IsPlaywrightFeedbackSource("app/src/App.tsx"));
    Assert.Equal(Bool(expected["feedbackSourceChecks"]!["spec"]), AiTools.IsPlaywrightFeedbackSource("e2e/auth.spec.ts"));
    Assert.Equal(Bool(expected["feedbackSourceChecks"]!["md"]), AiTools.IsPlaywrightFeedbackSource("README.md"));
    var fbSelected = AiTools.SelectFeedbackSpecs(
      new FeedbackProject
      {
        Root = "/workspace",
        Sources = [new FeedbackSource("/workspace/app/src/App.tsx", "export const x = 1")],
        Specs = [new FeedbackSpec("/workspace/e2e/auth.spec.ts", "test(\"a\", () => {})", "npx playwright test", "/workspace")],
      },
      ["/workspace/app/src/App.tsx"]);
    Assert.Equal(expected["feedbackSpecs"]!.AsArray().Count, fbSelected.Count);
    Assert.Equal(Str(expected["feedbackSpecs"]![0]!["spec"]!["path"]), fbSelected[0].Spec.Path);

    var runCalls = 0;
    var fb = AiTools.CreatePlaywrightFeedback(new PlaywrightFeedbackOptions
    {
      LoadAsync = () => Task.FromResult(new FeedbackProject
      {
        Root = "/workspace",
        Sources = [new FeedbackSource("/workspace/app/src/App.tsx", "export const x = 1")],
        Specs =
        [
          new FeedbackSpec("/workspace/e2e/auth.spec.ts", "test(\"login\", () => {})", "npx playwright test", "/workspace"),
          new FeedbackSpec("/workspace/e2e/home.spec.ts", "test(\"home\", () => {})", "npx playwright test", "/workspace"),
        ],
      }),
      RunAsync = (spec, sources, rev, _, _, _) =>
      {
        runCalls++;
        if (spec.Path == "/workspace/e2e/auth.spec.ts" && runCalls == 1)
        {
          return Task.FromResult(new PlaywrightFeedbackResult
          {
            Spec = spec.Path,
            Revision = rev,
            DurationMs = 25,
            Status = "failed",
            Failures =
            [
              new PlaywrightFeedbackFailure
              {
                Spec = spec.Path,
                Line = 10,
                Error = "Expected 200",
                Locator = "locator(\".btn\")",
                SourceFiles = sources.ToList(),
              },
            ],
          });
        }
        return Task.FromResult(new PlaywrightFeedbackResult
        {
          Spec = spec.Path,
          Revision = rev,
          DurationMs = 15,
          Status = "passed",
          Failures = [],
        });
      },
    });
    var fb1 = await fb.CheckAsync(null);
    Assert.Equal(expected["fbCheck1"]!.AsArray().Count, fb1.Count);
    Assert.Equal(Str(expected["fbCheck1"]![0]!["status"]), fb1[0].Status);
    Assert.Equal(StrArr(expected["fbFailingAfter1"]), fb.FailingSpecs().ToArray());
    fb.Changed(["/workspace/app/src/App.tsx"]);
    var fb2 = await fb.CheckAsync(new PlaywrightFeedbackCheckOptions { FailedOnly = true });
    Assert.Equal(expected["fbCheck2"]!.AsArray().Count, fb2.Count);
    Assert.Equal(Str(expected["fbCheck2"]![0]!["status"]), fb2[0].Status);
    Assert.Equal(StrArr(expected["fbFailingAfter2"]), fb.FailingSpecs().ToArray());

    var traceScript = AiTools.TraceArtifactsScript();
    var traceHash = Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(traceScript)));
    Assert.Equal(IntVal(expected["traceScriptLen"]), traceScript.Length);
    Assert.Equal(Str(expected["traceScriptHash"]), traceHash);

    const string sampleTraceLine = """TRACE {"spec":"e2e/auth.spec.ts","test":"logs in","titlePath":["e2e/auth.spec.ts","Auth","logs in"],"line":12,"pageUrl":"http://127.0.0.1:4173/login","error":"TimeoutError: waiting for locator(\".user-pic\")","lead":{"method":"POST","path":"/api/users/login","status":401,"sent":"{\"user\":{\"email\":\"a@b.com\"}}","got":"{\"errors\":{\"body\":[\"invalid credentials\"]}}","type":"fetch"},"requests":[{"method":"POST","path":"/api/users/login","status":401,"sent":"{\"user\":{\"email\":\"a@b.com\"}}","got":"{\"errors\":{\"body\":[\"invalid credentials\"]}}","type":"fetch"}],"console":["[auth] Token refresh failed, logging out"],"actions":[]}""";
    var parsedTraces = AiTools.ParseTraceArtifacts(sampleTraceLine);
    Assert.Single(parsedTraces);
    Assert.Equal(Str(expected["parsedTraces"]![0]!["spec"]), parsedTraces[0].Spec);
    Assert.Equal(Str(expected["traceNote"]), AiTools.FailureTraceNote(parsedTraces, "local"));

    var expTP = expected["tracePreds"]!.AsObject();
    Assert.Equal(Bool(expTP["staticAsset"]), AiTools.IsStaticAssetRequest(new TraceRequest { Method = "GET", Path = "/assets/app.js", Status = 200, Type = "script" }));
    Assert.Equal(Bool(expTP["apiReq"]), AiTools.IsStaticAssetRequest(new TraceRequest { Method = "GET", Path = "/api/articles", Status = 200, Type = "fetch" }));
    Assert.Equal(Bool(expTP["failed401"]), AiTools.FailedRequest(new TraceRequest { Method = "POST", Path = "/api/login", Status = 401 }));
    Assert.Equal(Bool(expTP["ok200"]), AiTools.FailedRequest(new TraceRequest { Method = "GET", Path = "/api/articles", Status = 200 }));
    Assert.Equal(Bool(expTP["unanswered"]), AiTools.UnansweredRequest(new TraceRequest { Method = "GET", Path = "/api/articles", Status = 0, Failure = "net::ERR_ABORTED" }));
    Assert.Equal(Bool(expTP["credPath"]), AiTools.IsCredentialExchangePath("/api/users/login"));
    Assert.Equal(Bool(expTP["nonCredPath"]), AiTools.IsCredentialExchangePath("/api/articles"));
    Assert.Equal(Bool(expTP["recordsYes"]), AiTools.SuiteRecordsTraces("export default { use: { trace: 'retain-on-failure' } }"));
    Assert.Equal(Bool(expTP["recordsNo"]), AiTools.SuiteRecordsTraces("export default { use: { trace: 'off' } }"));
    Assert.Equal(Bool(expTP["noRetriesYes"]), AiTools.NamesNoRetries("npx playwright test --retries=0"));
    Assert.Equal(Bool(expTP["noRetriesNo"]), AiTools.NamesNoRetries("npx playwright test --retries=2"));

    var diagTrace = await AiTools.DiagnosisTraceCommandAsync(
      "npx playwright test e2e/auth.spec.ts",
      "/workspace",
      _ => Task.FromResult("export default { use: { trace: 'off' } }"),
      _ => Task.FromResult<IReadOnlyList<DirectoryEntry>>([new DirectoryEntry("playwright.config.ts", "file")]));
    Assert.Equal(Str(expected["diagTrace"]!["command"]), diagTrace.Command);
    Assert.Equal(Str(expected["diagTrace"]!["change"]), diagTrace.Change);

    Assert.Equal(
      Str(expected["countMismatch"]),
      AiTools.CountMismatchSentence(new TraceCountMismatch
      {
        Expected = 2,
        Received = 0,
        Locator = ".article-preview",
        Source = "toHaveCount",
        Unreadable = "no-snapshot",
      }));
  }

  private static async Task VerifyUtilitiesAsync()
  {
    var expected = await Published.RunJson("ai-tools.mjs", """{"mode":"utilities"}""");

    Assert.Equal(Str(expected["shellQuote"]), AiTools.ShellQuote("it's ok"));
    Assert.Equal(Str(expected["stripControl"]), AiTools.StripControlChars("a\u0000b\u0007c\td\ne"));
    Assert.Equal(
      Str(expected["redactSecrets"]),
      AiTools.RedactSecrets("API_KEY=secret123\nauthor=alice\n{\"password\":\"secret\",\"auto\":\"current-password\",\"jsonwebtoken\":\"9.0.2\"}"));
    Assert.Equal(
      Str(expected["redactInCode"]),
      AiTools.RedactSecretsInCode("export DATABASE_URL=postgres://u:p@h/db\nconst label = { passwordLabel: 'Show password' }\n"));
    Assert.Equal(Str(expected["addedMask"]!["added"]), AiTools.AddedRedactionMask("const x = '[REDACTED]'", "const x = 'real'"));
    Assert.Null(AiTools.AddedRedactionMask("const x = '[REDACTED]'", "const x = '[REDACTED]'"));

    Assert.Equal(Bool(expected["printsOnlySource"]!["yes"]), AiTools.PrintsOnlySource("cat src/app.ts | head -20"));
    Assert.Equal(Bool(expected["printsOnlySource"]!["no"]), AiTools.PrintsOnlySource("cat .env"));
    Assert.Equal(Bool(expected["printsOnlySource"]!["ls"]), AiTools.PrintsOnlySource("ls src"));
    Assert.Equal(Bool(expected["isReadOnlyInspection"]!["ls"]), AiTools.IsReadOnlyInspection("ls -la src | head -10"));
    Assert.Equal(Bool(expected["isReadOnlyInspection"]!["grepRec"]), AiTools.IsReadOnlyInspection("grep -rn foo src"));

    Assert.Equal(Bool(expected["isEnvFilePath"]!["dotEnv"]), AiTools.IsEnvFilePath("/workspace/.env"));
    Assert.Equal(Bool(expected["isEnvFilePath"]!["dotEnvLocal"]), AiTools.IsEnvFilePath("/workspace/.env.local"));
    Assert.Equal(Bool(expected["isEnvFilePath"]!["namedEnv"]), AiTools.IsEnvFilePath("/workspace/prod.env"));
    Assert.Equal(Bool(expected["isEnvFilePath"]!["ts"]), AiTools.IsEnvFilePath("/workspace/env.ts"));

    Assert.Equal(DoubleVal(expected["declaredBudget"]), AiTools.DeclaredBudgetSeconds("timeout 45 npm test", 90_000));
    Assert.Equal(Bool(expected["withheld"]!["yes"]), AiTools.OutputIsWithheldUntilExit("npm test | tail -20"));
    Assert.Equal(Bool(expected["withheld"]!["no"]), AiTools.OutputIsWithheldUntilExit("npm test"));
    Assert.Equal(Str(expected["redirectTarget"]), AiTools.OutputRedirectTarget("npm test > /tmp/out.log 2>&1"));

    var expStr = expected["streaming"]!.AsObject();
    var stPlain = AiTools.StreamingBackgroundCommand("npx playwright test e2e/a.spec.ts", null, "/tmp/t.playwright.json");
    Assert.Equal(Str(expStr["plain"]!["command"]), stPlain.Command);
    Assert.Equal(StrArr(expStr["plain"]!["changes"]), stPlain.Changes.ToArray());
    Assert.Equal(Str(expStr["plain"]!["reportPath"]), stPlain.ReportPath);
    var stPiped = AiTools.StreamingBackgroundCommand("npx playwright test | grep FAIL | tail -20");
    Assert.Equal(Str(expStr["piped"]!["command"]), stPiped.Command);
    Assert.Equal(StrArr(expStr["piped"]!["changes"]), stPiped.Changes.ToArray());
    var stLine = AiTools.StreamingBackgroundCommand("npx playwright test --reporter=line");
    Assert.Equal(Str(expStr["line"]!["command"]), stLine.Command);
    Assert.Equal(StrArr(expStr["line"]!["changes"]), stLine.Changes.ToArray());
    var stDouble = AiTools.StreamingBackgroundCommand("npx playwright test --reporter=list,line");
    Assert.Equal(Str(expStr["doublePrinter"]!["command"]), stDouble.Command);
    Assert.Equal(StrArr(expStr["doublePrinter"]!["changes"]), stDouble.Changes.ToArray());
    var stList = AiTools.StreamingBackgroundCommand("npx playwright test --list");
    Assert.Equal(Str(expStr["listNoTest"]!["command"]), stList.Command);
    Assert.Empty(stList.Changes);

    var wr = AiTools.WithPlaywrightRunReport("npx playwright test --reporter=list", "/tmp/fg.playwright.json");
    Assert.Equal(Str(expected["withReport"]!["command"]), wr.Command);
    Assert.Equal(Str(expected["withReport"]!["reportPath"]), wr.ReportPath);
    Assert.Equal(StrArr(expected["suiteStmts"]), AiTools.SuiteRunStatements("npx playwright test a.spec.ts && npx vitest run").ToArray());
    Assert.Equal(Bool(expected["isSuite"]), AiTools.IsSuiteRunCommand("npx vitest run"));
    Assert.Equal(Str(expected["repeatedSuite"]), AiTools.RepeatedSuiteRunError("npx playwright test; npx playwright test"));

    var bud = AiTools.SuiteRunBudgetCommand("npx playwright test --timeout=60000", ["--timeout=15000", "--workers=1"]);
    Assert.Equal(Str(expected["budgetCmd"]!["command"]), bud.Command);
    Assert.Equal(StrArr(expected["budgetCmd"]!["placed"]), bud.Placed.ToArray());
    var cfg = AiTools.SuiteRunConfigCommand("npx playwright test --config=old.ts", "new.ts");
    Assert.Equal(Str(expected["configCmd"]!["command"]), cfg.Command);
    Assert.Equal(Bool(expected["configCmd"]!["placed"]), cfg.Placed);
    var wst = AiTools.WithoutSuiteTimeout("timeout 120 npx playwright test");
    Assert.Equal(Str(expected["withoutSuiteTo"]!["command"]), wst.Command);
    Assert.Equal(DoubleVal(expected["withoutSuiteTo"]!["seconds"]), wst.Seconds);
    Assert.Equal(Bool(expected["isPw"]!["run"]), AiTools.IsPlaywrightRunCommand("npx playwright test"));
    Assert.Equal(Bool(expected["isPw"]!["list"]), AiTools.IsPlaywrightRunCommand("npx playwright test --list"));

    var sf = AiTools.StripTrailingSuiteFilters("npx playwright test | grep FAIL | tail -10");
    Assert.Equal(Str(expected["stripFilters"]!["command"]), sf.Command);
    Assert.Equal(Str(expected["stripFilters"]!["dropped"]), sf.Dropped);
    var pl = AiTools.SuiteRunPipelinePlacement("npx playwright test | tee out.log");
    Assert.Equal(Bool(expected["placement"]!["piped"]), pl.Piped);
    Assert.Equal(Bool(expected["placement"]!["unplaced"]), pl.Unplaced);
    Assert.Equal(Bool(expected["pipedAfter"]), AiTools.SuiteRunPipedAfterRunner("npx playwright test | tee out.log"));
    var prio = AiTools.SuiteRunPriorityLaunch("npx playwright test", "bash /tmp/a.sh");
    Assert.Equal(Str(expected["priorityLaunch"]!["launch"]), prio.Launch);
    Assert.Equal(Str(expected["priorityLaunch"]!["note"]), prio.Note);

    var expBlk = expected["blocked"]!.AsObject();
    Assert.Equal(Str(expBlk["env"]), AiTools.CheckBlockedCommand("env"));
    Assert.Equal(Str(expBlk["proc"]), AiTools.CheckBlockedCommand("cat /proc/self/environ"));
    Assert.Equal(Str(expBlk["mol"]), AiTools.CheckBlockedCommand("cat < /etc/mol/env"));
    Assert.Equal(Str(expBlk["nodeEnv"]), AiTools.CheckBlockedCommand("node -e \"console.log(process.env)\""));
    Assert.Null(AiTools.CheckBlockedCommand("env NODE_ENV=test npm test"));
    Assert.Null(AiTools.CheckBlockedCommand("grep -E \"ENV|FOO\" app.log"));

    var expPaths = expected["paths"]!.AsObject();
    Assert.Equal(Str(expPaths["inside"]), AiTools.ResolvePath("src/a.ts", "/workspace"));
    Assert.Equal(Str(expPaths["escape"]), AiTools.ResolvePath("../../etc/passwd", "/workspace"));
    Assert.Equal(Bool(expPaths["outsideTrue"]), AiTools.IsOutsideRoot("/tmp/x", "/workspace"));
    Assert.Equal(Bool(expPaths["outsideFalse"]), AiTools.IsOutsideRoot("src/a.ts", "/workspace"));
    Assert.Equal(Bool(expPaths["cdIntoTrue"]), AiTools.CommandStartsWithCdInto("cd /tmp && ls", "/tmp", "/workspace"));
    Assert.Equal(Bool(expPaths["cdIntoFalse"]), AiTools.CommandStartsWithCdInto("(cd /tmp && ls)", "/tmp", "/workspace"));

    var expGlobs = expected["globs"]!.AsObject();
    Assert.Equal(Bool(expGlobs["valid"]), AiTools.IsValidGlob("node_modules/@molecule/app-ui/[id]/*.tsx"));
    Assert.Equal(Bool(expGlobs["invalid"]), AiTools.IsValidGlob("*.ts; rm -rf /"));
    Assert.Equal(StrArr(expGlobs["expandOk"]), AiTools.ExpandBraceGlob("src/*.{ts,tsx}")!.ToArray());
    Assert.Null(AiTools.ExpandBraceGlob("*.{ts,$(id)}"));
    Assert.Equal(Str(expGlobs["findName"]), AiTools.FindPatternArgs("*.ts"));
    Assert.Equal(Str(expGlobs["findPath"]), AiTools.FindPatternArgs("src/**/App.tsx"));
    Assert.Equal(Str(expGlobs["litPrefix"]), AiTools.LiteralDirPrefix("@molecule/api-ai/dist/*.d.ts", "/workspace/node_modules"));
    Assert.Equal(Str(expGlobs["litScope"]), AiTools.LiteralDirPrefix("@molecule/app-*/*.json", "/workspace/node_modules"));
    Assert.Null(AiTools.LiteralDirPrefix("helpers/*.ts", "/workspace"));

    var expHelp = expected["helpers"]!.AsObject();
    Assert.Equal(Bool(expHelp["isTimeout"]), AiTools.IsCommandTimeout(new InvalidOperationException("deadline_exceeded")));
    Assert.Equal(Str(expHelp["timeoutErr"]), AiTools.SearchTimeoutError("find_files", "/workspace", "*.ts", 10, "Narrow path."));
    Assert.Equal(Str(expHelp["pathErr"]), AiTools.PathArgError("", "read_file"));
    Assert.Equal(Str(expHelp["emptyErr"]), AiTools.EmptyCallError(new JsonObject(), "edit_file"));
    Assert.Equal(Str(expHelp["dirHint"]), AiTools.DirectoryReadHint("EISDIR: illegal operation", "/workspace/src"));

    var expSlice = expected["slicing"]!.AsObject();
    var win = AiTools.SliceLines("a\nb\nc\nd\ne", 2, 2);
    Assert.NotNull(win);
    Assert.Equal(Str(expSlice["win"]!["text"]), win!.Text);
    Assert.Equal(IntVal(expSlice["win"]!["offset"]), win.Offset);
    Assert.Equal(IntVal(expSlice["win"]!["lines"]), win.Lines);
    Assert.Equal(Bool(expSlice["win"]!["truncated"]), win.Truncated);
    var neg = AiTools.SliceLines("a\nb\nc\nd\ne", -2, null);
    Assert.NotNull(neg);
    Assert.Equal(Str(expSlice["neg"]!["text"]), neg!.Text);
    Assert.Equal(IntVal(expSlice["serChars"]), AiTools.SerializedChars("hello\n\"world\""));
    Assert.Equal(IntVal(expSlice["linesWithin"]), AiTools.LinesWithinSerialized("line1\nline2\nline3\nline4", 15));
    const string htmlDoc = "<!doctype html>\n<html>\n<head>\n  <title>Demo</title>\n  <style>\n    body { color: red; }\n    p { margin: 0; }\n  </style>\n</head>\n<body>\n  <main>Hello</main>\n</body>\n</html>";
    Assert.Equal(Bool(expSlice["looksHtml"]), AiTools.LooksLikeHtml(htmlDoc));
    Assert.Equal(Str(expSlice["outline"]), AiTools.HtmlOutline(htmlDoc, "index.html"));
    Assert.Equal(Str(expSlice["trunc"]), AiTools.Truncate("abcdefghij", 5));
    Assert.Equal(Str(expSlice["truncMid"]), AiTools.TruncateMiddle("HEAD_" + new string('x', 500) + "_TAIL", 220));

    var sampleFailureLog = string.Join('\n',
    [
      "Running 6 tests using 1 worker",
      "  \u2718  1 [chromium] \u203a e2e/a.spec.ts:10:3 \u203a A \u203a test one (5.2s)",
      "  \u2718  2 [chromium] \u203a e2e/b.spec.ts:20:3 \u203a B \u203a test two (5.1s)",
      "  \u2718  3 [chromium] \u203a e2e/c.spec.ts:30:3 \u203a C \u203a test three (5.3s)",
      "",
      "  1) [chromium] \u203a e2e/a.spec.ts:10:3 \u203a A \u203a test one \u2500\u2500\u2500",
      "    TimeoutError: page.waitForSelector: Timeout 5000ms exceeded.",
      "    Call log:",
      "      - waiting for locator(\"nav a[href=\\\"/\\\"]\") to be visible",
      "",
      "  2) [chromium] \u203a e2e/b.spec.ts:20:3 \u203a B \u203a test two \u2500\u2500\u2500",
      "    TimeoutError: page.waitForSelector: Timeout 5000ms exceeded.",
      "    Call log:",
      "      - waiting for locator(\"nav a[href=\\\"/\\\"]\") to be visible",
      "",
      "  3) [chromium] \u203a e2e/c.spec.ts:30:3 \u203a C \u203a test three \u2500\u2500\u2500",
      "    TimeoutError: page.waitForSelector: Timeout 5000ms exceeded.",
      "    Call log:",
      "      - waiting for locator(\"nav a[href=\\\"/\\\"]\") to be visible",
      "",
      "  3 failed",
    ]);
    var expFail = expected["failures"]!.AsObject();
    Assert.Equal(StrArr(expFail["blocks"]), AiTools.FailureBlocks(sampleFailureLog).ToArray());
    Assert.Equal(Str(expFail["sliceCmd"]), AiTools.RunningOutputSliceCommand("/tmp/a.log", "/tmp/own.log"));
    Assert.Equal(Str(expFail["causeCmd"]), AiTools.RunningCauseCommand("/tmp/a.log"));
    Assert.Equal(Str(expFail["readCmd"]), AiTools.RunningLogReadCommand("/tmp/a.log"));
    var parsedRead = AiTools.ParseRunningLogRead("42\nhello world\n");
    Assert.NotNull(parsedRead);
    Assert.Equal(Str(expFail["parsedRead"]!["text"]), parsedRead!.Text);
    Assert.Equal((long)IntVal(expFail["parsedRead"]!["bytes"]), parsedRead.Bytes);

    var rep = AiTools.RepeatingFailure(sampleFailureLog);
    Assert.NotNull(rep);
    Assert.Equal(IntVal(expFail["rep"]!["count"]), rep!.Count);
    Assert.Equal(Str(expFail["rep"]!["message"]), rep.Message);
    Assert.Equal(Bool(expFail["inlineBodies"]), AiTools.LogShowsInlineFailureBodies(sampleFailureLog));
    Assert.Equal(IntVal(expFail["specFiles"]), AiTools.SpecFilesSelected("npx playwright test --workers=1 e2e/a.spec.ts e2e/b.spec.ts:10"));
    var univ = AiTools.UniversalCause(sampleFailureLog, rep, "npx playwright test");
    Assert.NotNull(univ);
    Assert.Equal(IntVal(expFail["univ"]!["count"]), univ!.Count);
    Assert.Equal(StrArr(expFail["univ"]!["files"]), univ.Files.ToArray());
    var early = AiTools.EarlyReturnCause(rep, univ);
    Assert.NotNull(early);
    Assert.Equal(StrArr(expFail["matchingExcl"]), AiTools.MatchingExcludedTitles("Comments \u203a should require login", ["Should Require Login"]).ToArray());
    var causes = AiTools.FailuresByCause(sampleFailureLog);
    Assert.Single(causes);
    Assert.Equal(Str(expFail["causes"]![0]!["message"]), causes[0].Message);
    Assert.Equal(Str(expFail["landmarkNav"]), AiTools.RequiredLandmark("nav a[href=\"/\"]"));
    Assert.Equal(Str(expFail["landmarkHdr"]), AiTools.RequiredLandmark("header .logo"));
    Assert.Equal(
      Str(expFail["missingHdr"]),
      AiTools.MissingHeaderNote(sampleFailureLog,
      [
        new CausePageErrors { Where = "e2e/a.spec.ts:10", Items = [], Landmarks = [], Populated = true },
        new CausePageErrors { Where = "e2e/b.spec.ts:20", Items = [], Landmarks = [], Populated = true },
        new CausePageErrors { Where = "e2e/c.spec.ts:30", Items = [], Landmarks = [], Populated = true },
      ]));
    Assert.Equal(
      Str(expFail["causesNote"]),
      AiTools.FailureCausesNote(
        sampleFailureLog,
        ["nonexistent excluded"],
        new FailureRunContext { Command = "npx playwright test --reporter=list", Cwd = "/workspace", Log = "/tmp/run.log" }));
    Assert.Equal(
      Str(expFail["rerun"]),
      AiTools.RerunOfRunningSuite(new FailureRunContext { Command = "npx playwright test", Cwd = "/workspace" }, ["e2e/a.spec.ts:10"]));
    Assert.Equal(
      Str(expFail["repNote"]),
      AiTools.RepeatingFailureNote(rep, new RepeatingFailureNoteOptions
      {
        TaskId = "mol-bg-1-abc",
        Log = "/tmp/mol-bg-1-abc.log",
        Stop = "sh /tmp/mol-bg-1-abc.stop",
        Universal = univ,
        Run = new FailureRunContext { Command = "npx playwright test", Cwd = "/workspace" },
      }));

    var expEd = expected["edits"]!.AsObject();
    Assert.Equal(Str(expEd["fuzzy"]), AiTools.WhitespaceTolerantReplace("  const a = 1;\n  const b = 2;\n", "const a=1;\nconst b=2;", "  const a = 10;\n  const b = 20;"));
    Assert.Equal(Str(expEd["sameMod"]), AiTools.SameModuleNote("/workspace/src/auth.ts", "MOL_SAME_MODULE [\"auth.tsx\"]\n"));
    Assert.Equal(Str(expEd["parseJs"]), AiTools.ParseCheckCommand("/workspace/a.mjs"));
    Assert.Equal(Str(expEd["parseJson"]), AiTools.ParseCheckCommand("/workspace/a.json"));
    Assert.Equal(Str(expEd["parseTs"]), AiTools.ParseCheckCommand("/workspace/a.tsx"));
    Assert.Null(AiTools.ParseCheckProblem(new ExecRunResult("", "", 0)));
    Assert.Equal(Str(expEd["parseProblemErr"]), AiTools.ParseCheckProblem(new ExecRunResult("", "1:5: Unexpected token", 1)));
    Assert.Null(AiTools.ParseCheckProblem(new ExecRunResult("", "Cannot find module 'esbuild'", 1)));
    var fused = AiTools.FusedLine("const a = 1;const b = 2;\n", "const a = 1;");
    Assert.NotNull(fused);
    Assert.Equal(IntVal(expEd["fused"]!["line"]), fused!.Line);
    Assert.Equal(Str(expEd["fused"]!["text"]), fused.Text);
  }

  private static async Task VerifyToolsEndToEndAsync()
  {
    var expected = await Published.RunJson("ai-tools.mjs", """{"mode":"tools_e2e"}""");

    var dir = MakeTempDir();
    string? bgTaskId = null;
    try
    {
      Directory.CreateDirectory(Path.Combine(dir, "src"));
      Directory.CreateDirectory(Path.Combine(dir, ".agents/skills/demo"));
      Directory.CreateDirectory(Path.Combine(dir, "node_modules/@molecule/api-ai/dist"));
      await File.WriteAllTextAsync(Path.Combine(dir, "src/hello.ts"), "export const greet = (name: string) => `Hello ${name}`\nexport const count = 1\n");
      await File.WriteAllTextAsync(Path.Combine(dir, "src/empty.txt"), "");
      await File.WriteAllBytesAsync(Path.Combine(dir, "src/pixel.png"), [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      await File.WriteAllTextAsync(Path.Combine(dir, ".env"), "API_KEY=supersecret999\nPUBLIC_NAME=demo\n");
      await File.WriteAllTextAsync(Path.Combine(dir, ".agents/skills/demo/SKILL.md"), "# Demo Skill\nUse clean code.\n");
      await File.WriteAllTextAsync(Path.Combine(dir, "node_modules/@molecule/api-ai/package.json"), "{\"name\":\"@molecule/api-ai\",\"version\":\"1.0.0\"}");
      await File.WriteAllTextAsync(Path.Combine(dir, "node_modules/@molecule/api-ai/dist/index.d.ts"), "export declare function chat(): void;\n");
      var bigHtml = "<!doctype html>\n<html>\n<head>\n  <title>Big</title>\n</head>\n<body>\n" + string.Concat(Enumerable.Repeat("  <p>line</p>\n", 1600)) + "</body>\n</html>\n";
      await File.WriteAllTextAsync(Path.Combine(dir, "index.html"), bigHtml);

      var backend = AiTools.CreateLocalBackend(dir);
      var diffs = new JsonArray();
      var changes = new JsonArray();
      var tools = AiTools.BuildTools(backend, new ToolBuildConfig
      {
        PathGuards = true,
        SymlinkGuards = false,
        RedactSecrets = true,
        BlockDangerousCommands = true,
        BlockCommand = (cmd, _) => cmd.Contains("FORBIDDEN_CMD", StringComparison.Ordinal) ? "Custom blocked command" : null,
        OutlineLargeHtml = () => true,
        OnFileDiff = e => diffs.Add(new JsonObject { ["path"] = e.Path[dir.Length..], ["hadOld"] = e.OldContent is not null }),
        OnFileChange = e => changes.Add(new JsonObject { ["type"] = e.Type, ["path"] = e.Path[dir.Length..] }),
      });
      var byName = tools.ToDictionary(t => t.Name, StringComparer.Ordinal);
      Assert.Equal(StrArr(expected["toolNames"]), tools.Select(t => t.Name).ToArray());
      var filtered = AiTools.BuildTools(backend, new ToolBuildConfig { Include = ["read_file", "write_file"], Exclude = ["write_file"] });
      Assert.Equal(StrArr(expected["filteredTools"]), filtered.Select(t => t.Name).ToArray());

      var listRoot = NormalizeRoot(await byName["list_files"].ExecuteAsync(new JsonObject { ["path"] = "" }), dir);
      Assert.Equal(Str(expected["listRoot"]!["path"]), Str(listRoot["path"]));
      Assert.Equal(SortedEntryKeys(expected["listRoot"]!["entries"]), SortedEntryKeys(listRoot["entries"]));

      var listMissing = NormalizeRoot(await byName["list_files"].ExecuteAsync(new JsonObject { ["path"] = "src/nope" }), dir);
      Assert.StartsWith("No such directory: <ROOT>/src/nope. <ROOT>/src contains: ", Str(listMissing["error"]) ?? "", StringComparison.Ordinal);
      Assert.Contains("hello.ts", Str(listMissing["error"]) ?? "", StringComparison.Ordinal);
      Assert.Equal(CanonicalJson(expected["listOutside"]), CanonicalJson(NormalizeRoot(await byName["list_files"].ExecuteAsync(new JsonObject { ["path"] = "/etc" }), dir)));
      Assert.Equal(CanonicalJson(expected["listMolCatalog"]), CanonicalJson(NormalizeRoot(await byName["list_files"].ExecuteAsync(new JsonObject { ["path"] = "node_modules/@molecule" }), dir)));

      Assert.Equal(CanonicalJson(expected["readTs"]), CanonicalJson(NormalizeRoot(await byName["read_file"].ExecuteAsync(new JsonObject { ["path"] = "src/hello.ts" }), dir)));
      Assert.Equal(CanonicalJson(expected["readEnv"]), CanonicalJson(NormalizeRoot(await byName["read_file"].ExecuteAsync(new JsonObject { ["path"] = ".env" }), dir)));
      Assert.Equal(CanonicalJson(expected["readEmpty"]), CanonicalJson(NormalizeRoot(await byName["read_file"].ExecuteAsync(new JsonObject { ["path"] = "src/empty.txt" }), dir)));
      Assert.Equal(CanonicalJson(expected["readBinary"]), CanonicalJson(NormalizeRoot(await byName["read_file"].ExecuteAsync(new JsonObject { ["path"] = "src/pixel.png" }), dir)));

      var readDir = NormalizeRoot(await byName["read_file"].ExecuteAsync(new JsonObject { ["path"] = "src" }), dir);
      Assert.Equal(Bool(expected["readDir"]!["isDirectory"]), Bool(readDir["isDirectory"]));
      Assert.Equal(Str(expected["readDir"]!["note"]), Str(readDir["note"]));
      Assert.Equal(SortedEntryKeys(expected["readDir"]!["entries"]), SortedEntryKeys(readDir["entries"]));

      var readMissing = NormalizeRoot(await byName["read_file"].ExecuteAsync(new JsonObject { ["path"] = "src/missing.ts" }), dir);
      Assert.StartsWith("No such file: <ROOT>/src/missing.ts. The directory <ROOT>/src exists and contains: ", Str(readMissing["error"]) ?? "", StringComparison.Ordinal);
      Assert.Contains("hello.ts", Str(readMissing["error"]) ?? "", StringComparison.Ordinal);
      Assert.Equal(CanonicalJson(expected["readMolMissing"]), CanonicalJson(NormalizeRoot(await byName["read_file"].ExecuteAsync(new JsonObject { ["path"] = "node_modules/@molecule/api-ai/NOPE.md" }), dir)));
      Assert.Equal(CanonicalJson(expected["readDist"]), CanonicalJson(NormalizeRoot(await byName["read_file"].ExecuteAsync(new JsonObject { ["path"] = "node_modules/@molecule/api-ai/dist/index.d.ts" }), dir)));
      Assert.Equal(CanonicalJson(expected["readHtmlOutline"]), CanonicalJson(NormalizeRoot(await byName["read_file"].ExecuteAsync(new JsonObject { ["path"] = "index.html" }), dir)));
      Assert.Equal(CanonicalJson(expected["readBatch"]), CanonicalJson(NormalizeRoot(await byName["read_file"].ExecuteAsync(new JsonObject { ["paths"] = new JsonArray("src/hello.ts", "src/empty.txt") }), dir)));
      Assert.Equal(CanonicalJson(expected["readWin1"]), CanonicalJson(NormalizeRoot(await byName["read_file"].ExecuteAsync(new JsonObject { ["path"] = "src/hello.ts", ["offset"] = 1, ["limit"] = 1 }), dir)));
      Assert.Equal(CanonicalJson(expected["readWin2"]), CanonicalJson(NormalizeRoot(await byName["read_file"].ExecuteAsync(new JsonObject { ["path"] = "src/hello.ts", ["offset"] = 2, ["limit"] = 1 }), dir)));

      Assert.Equal(CanonicalJson(expected["writeNew"]), CanonicalJson(NormalizeRoot(await byName["write_file"].ExecuteAsync(new JsonObject { ["path"] = "src/created.json", ["content"] = "{\"ok\":true}\n" }), dir)));
      var writeBad = NormalizeRoot(await byName["write_file"].ExecuteAsync(new JsonObject { ["path"] = "src/broken.json", ["content"] = "{bad json" }), dir);
      Assert.Equal(Str(expected["writeBadJson"]!["syntaxErrorHead"]), (Str(writeBad["syntaxError"]) ?? "").Split('\n')[0]);
      Assert.Equal(CanonicalJson(expected["writeMaskRefused"]), CanonicalJson(NormalizeRoot(await byName["write_file"].ExecuteAsync(new JsonObject { ["path"] = "src/mask.ts", ["content"] = "export const k = '[REDACTED]'\n" }), dir)));
      Assert.Equal(CanonicalJson(expected["writeMaskAllowed"]), CanonicalJson(NormalizeRoot(await byName["write_file"].ExecuteAsync(new JsonObject { ["path"] = "src/mask.ts", ["content"] = "export const k = '[REDACTED]'\n", ["intentional_redaction_placeholder"] = true }), dir)));
      Assert.Equal(CanonicalJson(expected["writeNodeModules"]), CanonicalJson(NormalizeRoot(await byName["write_file"].ExecuteAsync(new JsonObject { ["path"] = "node_modules/@molecule/api-ai/dist/index.d.ts", ["content"] = "hack" }), dir)));

      Assert.Equal(CanonicalJson(expected["editSingle"]), CanonicalJson(NormalizeRoot(await byName["edit_file"].ExecuteAsync(new JsonObject { ["path"] = "src/hello.ts", ["old_string"] = "count = 1", ["new_string"] = "count = 2" }), dir)));
      Assert.Equal(CanonicalJson(expected["editMixed"]), CanonicalJson(NormalizeRoot(await byName["edit_file"].ExecuteAsync(new JsonObject { ["path"] = "src/hello.ts", ["old_string"] = "a", ["new_string"] = "b", ["replacements"] = new JsonArray(new JsonObject { ["old_string"] = "x", ["new_string"] = "y" }) }), dir)));
      Assert.Equal(CanonicalJson(expected["editFuzzy"]), CanonicalJson(NormalizeRoot(await byName["edit_file"].ExecuteAsync(new JsonObject { ["path"] = "src/hello.ts", ["old_string"] = "export const count=2", ["new_string"] = "export const count = 3" }), dir)));
      Assert.Equal(CanonicalJson(expected["editAlready"]), CanonicalJson(NormalizeRoot(await byName["edit_file"].ExecuteAsync(new JsonObject { ["path"] = "src/hello.ts", ["old_string"] = "export const nonexistent_old_val = 999", ["new_string"] = "export const greet = (name: string) => `Hello ${name}`" }), dir)));
      Assert.Equal(CanonicalJson(expected["editBoundarySkip"]), CanonicalJson(NormalizeRoot(await byName["edit_file"].ExecuteAsync(new JsonObject { ["path"] = "src/hello.ts", ["old_string"] = "export const greet = (name: string) => `Hello ${name}`\n", ["new_string"] = "export const greet = (name: string) => `Hello ${name}`" }), dir)));
      Assert.Equal(CanonicalJson(expected["editIdentical"]), CanonicalJson(NormalizeRoot(await byName["edit_file"].ExecuteAsync(new JsonObject { ["path"] = "src/hello.ts", ["old_string"] = "count = 3", ["new_string"] = "count = 3" }), dir)));

      Assert.Equal(CanonicalJson(expected["searchOk"]), CanonicalJson(NormalizeRoot(await byName["search_files"].ExecuteAsync(new JsonObject { ["pattern"] = "count = 3", ["path"] = "src" }), dir)));
      Assert.Equal(CanonicalJson(expected["searchBadGlob"]), CanonicalJson(NormalizeRoot(await byName["search_files"].ExecuteAsync(new JsonObject { ["pattern"] = "count", ["include"] = "*.ts;id" }), dir)));
      var findOk = NormalizeRoot(await byName["find_files"].ExecuteAsync(new JsonObject { ["pattern"] = "*.{ts,json}", ["path"] = "src" }), dir);
      Assert.Equal(StrArr(expected["findOk"]!["files"]), StrArr(findOk["files"]).OrderBy(f => f, StringComparer.Ordinal).ToArray());
      Assert.Equal(CanonicalJson(expected["findMissingPattern"]), CanonicalJson(NormalizeRoot(await byName["find_files"].ExecuteAsync(new JsonObject { ["pattern"] = "" }), dir)));

      Assert.Equal(CanonicalJson(expected["mkDir"]), CanonicalJson(NormalizeRoot(await byName["create_directory"].ExecuteAsync(new JsonObject { ["path"] = "src/sub" }), dir)));
      Assert.Equal(CanonicalJson(expected["renFile"]), CanonicalJson(NormalizeRoot(await byName["rename_file"].ExecuteAsync(new JsonObject { ["old_path"] = "src/created.json", ["new_path"] = "src/sub/moved.json" }), dir)));
      Assert.Equal(CanonicalJson(expected["delFile"]), CanonicalJson(NormalizeRoot(await byName["delete_file"].ExecuteAsync(new JsonObject { ["path"] = "src/broken.json" }), dir)));

      Assert.Equal(CanonicalJson(expected["execOk"]), CanonicalJson(NormalizeRoot(await byName["exec_command"].ExecuteAsync(new JsonObject { ["cmd"] = "echo hello-tools" }), dir)));
      Assert.Equal(CanonicalJson(expected["execMissing"]), CanonicalJson(NormalizeRoot(await byName["exec_command"].ExecuteAsync(new JsonObject()), dir)));
      Assert.Equal(CanonicalJson(expected["execBlockedEnv"]), CanonicalJson(NormalizeRoot(await byName["exec_command"].ExecuteAsync(new JsonObject { ["command"] = "env" }), dir)));
      Assert.Equal(CanonicalJson(expected["execBlockedCustom"]), CanonicalJson(NormalizeRoot(await byName["exec_command"].ExecuteAsync(new JsonObject { ["command"] = "echo FORBIDDEN_CMD" }), dir)));
      Assert.Equal(CanonicalJson(expected["execCwdOut"]), CanonicalJson(NormalizeRoot(await byName["exec_command"].ExecuteAsync(new JsonObject { ["command"] = "ls", ["cwd"] = "/tmp" }), dir)));
      var execCwdCd = await byName["exec_command"].ExecuteAsync(new JsonObject { ["command"] = "cd /tmp && pwd", ["cwd"] = "/tmp" });
      Assert.Equal(IntVal(expected["execCwdCd"]!["exitCode"]), IntVal(execCwdCd?["exitCode"]));
      Assert.Equal(Str(expected["execCwdCd"]!["stdout"]), (Str(execCwdCd?["stdout"]) ?? "").Trim());
      Assert.Equal(CanonicalJson(expected["execFgServer"]), CanonicalJson(NormalizeRoot(await byName["exec_command"].ExecuteAsync(new JsonObject { ["command"] = "npx vite preview --port 4173" }), dir)));

      var bgStart = await byName["exec_command"].ExecuteAsync(new JsonObject { ["command"] = "echo bg-hello", ["run_in_background"] = true });
      bgTaskId = Str(bgStart?["taskId"]);
      Assert.NotNull(bgTaskId);
      Assert.Matches(@"^mol-bg-[a-z0-9]+-[a-z0-9]+$", bgTaskId!);
      var bgStopCmd = await AiTools.TaskStopCommandAsync(backend, bgTaskId);
      Assert.Equal($"sh /tmp/{bgTaskId}.stop", bgStopCmd);
      var bgWait = await byName["wait_for_task"].ExecuteAsync(new JsonObject { ["taskId"] = bgTaskId, ["timeout"] = 10_000 });
      Assert.Equal(Str(expected["bgTask"]!["status"]), Str(bgWait?["status"]));
      Assert.Equal(IntVal(expected["bgTask"]!["exitCode"]), IntVal(bgWait?["exitCode"]));
      Assert.Equal(Str(expected["bgTask"]!["stdout"]), (Str(bgWait?["stdout"]) ?? "").Trim());
      Assert.Equal(CanonicalJson(expected["waitBadId"]), CanonicalJson(NormalizeRoot(await byName["wait_for_task"].ExecuteAsync(new JsonObject { ["taskId"] = "bad-id" }), dir)));

      var missingRep = await AiTools.ReadPlaywrightRunReportAsync(backend, Path.Combine(dir, "nope.playwright.json"), AiTools.RedactSecrets);
      Assert.Equal(Str(expected["missingRunReport"]!["status"]), missingRep.Status);
      Assert.Null(missingRep.Stats);
      Assert.Empty(missingRep.Failures);
      Assert.Equal(IntVal(expected["missingRunReport"]!["omittedFailures"]), missingRep.OmittedFailures);

      string? sbRecordedCmd = null;
      var sbBackend = AiTools.CreateSandboxBackend(
        new StubSandbox(
          p => Task.FromResult($"sb:{p}"),
          (cmd, _) => { sbRecordedCmd = cmd; return Task.FromResult(new ExecRunResult("sb-out", "", 0)); }),
        "/workspace");
      Assert.Equal(Str(expected["sbRead"]), await sbBackend.ReadFileAsync("/workspace/x.ts"));
      var sbRun = await sbBackend.RunAsync("echo hi", new ExecRunOptions { Cwd = "/workspace/app", BudgetMs = 5000 });
      Assert.Equal(Str(expected["sbRun"]!["stdout"]), sbRun.Stdout);
      Assert.Equal(IntVal(expected["sbRun"]!["exitCode"]), sbRun.ExitCode);
      Assert.Equal(Str(expected["sbExecCmd"]), sbRecordedCmd);

      Assert.Equal(CanonicalJson(expected["planEmpty"]), CanonicalJson(NormalizeRoot(await byName["save_plan"].ExecuteAsync(new JsonObject { ["name"] = "test", ["content"] = "" }), dir)));
      Assert.Equal(CanonicalJson(expected["planProse"]), CanonicalJson(NormalizeRoot(await byName["save_plan"].ExecuteAsync(new JsonObject { ["name"] = "test", ["content"] = "Just some prose." }), dir)));
      var planOk = NormalizeRoot(await byName["save_plan"].ExecuteAsync(new JsonObject { ["name"] = "My Plan", ["body"] = "# Plan\n- [ ] Step 1\n" }), dir);
      Assert.Equal(Bool(expected["planOk"]!["ok"]), Bool(planOk["ok"]));
      Assert.Equal(Str(expected["planOk"]!["name"]), Str(planOk["name"]));
      Assert.Contains(".agents/plans/01-my-plan-", Str(planOk["path"]) ?? "", StringComparison.Ordinal);

      Assert.Equal(CanonicalJson(expected["skillByName"]), CanonicalJson(NormalizeRoot(await byName["load_skill"].ExecuteAsync(new JsonObject { ["name"] = "demo" }), dir)));
      Assert.Equal(CanonicalJson(expected["skillMissing"]), CanonicalJson(NormalizeRoot(await byName["load_skill"].ExecuteAsync(new JsonObject { ["name"] = "missing-skill" }), dir)));

      Assert.Equal(CanonicalJson(expected["diffs"]), CanonicalJson(diffs));
      Assert.Equal(CanonicalJson(expected["changes"]), CanonicalJson(changes));

      var expStatic = expected["staticExports"]!.AsObject();
      Assert.Equal(AiTools.SupportsBackgroundScriptPreparation, Bool(expStatic["supportsBackgroundScriptPreparation"]));
      Assert.Equal(AiTools.BackgroundScriptShell, Str(expStatic["BACKGROUND_SCRIPT_SHELL"]));
      Assert.Equal(AiTools.SplitWorkAdvice, Str(expStatic["SPLIT_WORK_ADVICE"]));
      Assert.Equal(AiTools.SuiteOverBudgetAdvice, Str(expStatic["SUITE_OVER_BUDGET_ADVICE"]));
      Assert.Equal(Str(expStatic["taskStopFile"]), AiTools.TaskStopFile("mol-bg-1-abc"));
      Assert.Equal(Str(expStatic["taskStopScript"]), AiTools.TaskStopScript("mol-bg-1-abc"));
      Assert.Equal(Str(expStatic["distNoteDts"]), AiTools.MoleculeDistReadNote("/workspace/node_modules/@molecule/api-ai/dist/index.d.ts"));
      Assert.Equal(Str(expStatic["distNoteJs"]), AiTools.MoleculeDistReadNote("/workspace/node_modules/@molecule/api-ai/dist/index.js"));
      Assert.Null(AiTools.RegisteredTaskLogCommand("not-a-task"));
      Assert.Equal(Str(expStatic["regLogValid"]), AiTools.RegisteredTaskLogCommand("mol-bg-1-abc"));
      Assert.Equal(Str(expStatic["installedRefusal"]), await AiTools.InstalledPackageWriteRefusalAsync("/workspace/node_modules/@molecule/api-ai/dist/a.js"));
      Assert.Null(await AiTools.InstalledPackageWriteRefusalAsync("/workspace/.mol-scratch/node_modules/a/b.js"));
    }
    finally
    {
      if (bgTaskId is not null)
      {
        foreach (var ext in new[] { ".sh", ".log", ".exit", ".pid", ".stop" })
        {
          var f = $"/tmp/{bgTaskId}{ext}";
          try { if (File.Exists(f)) File.Delete(f); } catch { }
        }
      }
      try { Directory.Delete(dir, true); } catch { }
    }
  }
}
