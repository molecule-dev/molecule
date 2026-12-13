using System.Diagnostics;
using System.Globalization;
using System.IO.Compression;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Core;

public sealed record DirectoryEntry(string Name, string Type);

public sealed class ExecRunOptions
{
  public string? Cwd { get; init; }
  public int? Timeout { get; init; }
  public int? BudgetMs { get; init; }
}

public sealed record ExecRunResult(string Stdout, string Stderr, int ExitCode);

public sealed class ReadFileForUpdateResult
{
  public string RealPath { get; init; } = "";
  public bool HasContent { get; init; }
  public string? Content { get; init; }
}

public sealed class ReplaceFileAndCheckResult
{
  public string RealPath { get; init; } = "";
  public bool Refused { get; init; }
  public string? OldContent { get; init; }
  public ExecRunResult? Check { get; init; }
}

public interface IExecutionBackend
{
  string ProjectRoot { get; }
  bool HostFs { get; }
  Task<string> ReadFileAsync(string path);
  Task WriteFileAsync(string path, string content);
  Task DeleteFileAsync(string path);
  Task<IReadOnlyList<DirectoryEntry>> ReadDirAsync(string path);
  Task<ExecRunResult> RunAsync(string command, ExecRunOptions? options = null);

  Func<string, string?, Task<ReadFileForUpdateResult>>? ReadFileForUpdateAsync => null;
  Func<string, string, string, Task<ExecRunResult?>>? WriteFileAndCheckAsync => null;
  Func<string, string, string?, string?, Task<ReplaceFileAndCheckResult?>>? ReplaceFileAndCheckAsync => null;
}

public interface ISandboxLike
{
  Task<string> ReadFileAsync(string path);
  Task WriteFileAsync(string path, string content);
  Task DeleteFileAsync(string path);
  Task<IReadOnlyList<DirectoryEntry>> ReadDirAsync(string path);
  Func<string, ExecRunOptions?, Task<ExecRunResult>>? ExecAsync { get; }
}

public sealed record SuiteBudgetDrift(string Used, string Suite);

public sealed class SuiteBudgetPin
{
  public IReadOnlyList<string> Flags { get; init; } = [];
  public string Note { get; init; } = "";
  public string? Config { get; init; }
  public IReadOnlyDictionary<string, string>? Values { get; init; }
  public IReadOnlyDictionary<string, SuiteBudgetDrift>? Drift { get; init; }
}

public sealed record FileDiffEvent(
  string Path,
  string? OldContent,
  string NewContent);

public sealed record FileChangeEvent(
  string Type,
  string Path);

public sealed record SkillEntry(
  string Name,
  string Description,
  string Path);

public sealed class PromptContext
{
  public required string AgentName { get; init; }
  public required string ProjectRoot { get; init; }
  public required IReadOnlyList<string> Tools { get; init; }
  public string? ProjectDocs { get; init; }
  public IReadOnlyList<string>? Skills { get; init; }
  public IReadOnlyList<SkillEntry>? DiscoveredSkills { get; init; }
  public IReadOnlyList<string>? CustomSections { get; init; }
}

public sealed class AiToolSchema
{
  public required string Name { get; init; }
  public required string Description { get; init; }
  public required JsonObject Parameters { get; init; }
}

public sealed class AiTool
{
  private readonly string _description;
  private readonly Func<string>? _descriptionProvider;

  public AiTool(string name, string description, JsonObject parameters, Func<JsonNode?, Task<JsonNode?>> execute)
  {
    Name = name;
    _description = description;
    Parameters = parameters;
    ExecuteAsync = execute;
  }

  public AiTool(string name, Func<string> descriptionProvider, JsonObject parameters, Func<JsonNode?, Task<JsonNode?>> execute)
  {
    Name = name;
    _description = "";
    _descriptionProvider = descriptionProvider;
    Parameters = parameters;
    ExecuteAsync = execute;
  }

  public string Name { get; }
  public string Description => _descriptionProvider is not null ? _descriptionProvider() : _description;
  public JsonObject Parameters { get; }
  public Func<JsonNode?, Task<JsonNode?>> ExecuteAsync { get; }
}

public sealed class ToolBuildConfig
{
  public IReadOnlyList<string>? Include { get; init; }
  public IReadOnlyList<string>? Exclude { get; init; }
  public bool PathGuards { get; init; } = true;
  public bool SymlinkGuards { get; init; }
  public bool RedactSecrets { get; init; } = true;
  public bool BlockDangerousCommands { get; init; }
  public Func<string, string, string?>? BlockCommand { get; init; }
  public int ExecTimeoutMs { get; init; } = 120_000;
  public int? CommandBudgetMs { get; init; }
  public int? WaitBudgetMs { get; init; }
  public Func<string, string?>? YieldOnFirstFailureFor { get; init; }
  public int OverCeilingGraceMs { get; init; } = 45_000;
  public IReadOnlyList<string>? SearchExcludedDirs { get; init; }
  public Func<bool>? OutlineLargeHtml { get; init; }
  public Func<IReadOnlyList<string>>? ExcludedTestTitles { get; init; }
  public Func<string, string, Task<IReadOnlyList<RunEnvSetting>?>>? RequiredSuiteEnv { get; init; }
  public Func<string, string, Task<SuiteBudgetPin?>>? SuiteBudget { get; init; }
  public Func<string, string, Task<double?>>? SuiteRunMs { get; init; }
  public Func<string, Task>? OnAfterWrite { get; init; }
  public Func<string, string, Task>? PrepareBackgroundScript { get; init; }
  public Action<FileDiffEvent>? OnFileDiff { get; init; }
  public Action<FileChangeEvent>? OnFileChange { get; init; }
}

public sealed class ToolInputError(string message) : Exception(message);

public sealed class NormalizableSchema
{
  public required string Name { get; init; }
  public JsonObject? Parameters { get; init; }
}

public sealed record NormalizedInput(
  JsonObject Input,
  IReadOnlyList<string> Missing,
  IReadOnlyList<string> Aliased);

public sealed class GuardOptions
{
  public Func<string, string>? RedactError { get; init; }
}

public sealed class DeferredToolCatalogOptions
{
  public required Func<IReadOnlyList<AiTool>> Available { get; init; }
  public required IReadOnlySet<string> InitialNames { get; init; }
  public IReadOnlyList<string>? LoadedNames { get; init; }
  public Action<IReadOnlyList<string>>? OnLoad { get; init; }
}

public sealed class DeferredToolCatalog
{
  public required AiTool Loader { get; init; }
  public required Func<IReadOnlyList<AiTool>> Select { get; init; }
}

public sealed record CharSpan(int Start, int End);
public sealed record LineDiffCount(int Added, int Removed);

public sealed record CommandSegment(
  string Program,
  IReadOnlyList<string> Args,
  string Text,
  double? TimeoutSeconds = null,
  bool Repeated = false);

public sealed record ExecutedCommand(
  string Program,
  IReadOnlyList<string> Args,
  string Text);

public sealed record LocatedCommandSegment(
  CommandSegment? Segment,
  int? Start,
  int? End,
  int? ProgramOffset,
  int? AssignmentOffset,
  IReadOnlyList<string> Assignments,
  string Separator,
  string Terminator,
  string? RedirectTarget = null,
  IReadOnlyList<string>? ShellScope = null,
  IReadOnlyList<string>? SourceAssignments = null);

public sealed record StatementBoundaryInfo(int TextEnd, bool LeavesGroupOpen);

public sealed record CommandPlanStep(
  string Id,
  string Command,
  string StartMarker,
  string EndMarker);

public sealed record CommandPlanDescriptor(
  string Id,
  IReadOnlyList<CommandPlanStep> Steps);

public sealed record CommandStepViewResult(
  string Command,
  string Output,
  bool Complete,
  string? StepKey = null);

public sealed record RunnerOutputFilter(
  string Stage,
  string Pipe,
  string Command);

public sealed record RunFailureClass(
  string Kind,
  string? Connection = null,
  int? Seconds = null,
  string? At = null);

public sealed record SuiteSummaryResult(
  int? Announced,
  int Accounted,
  bool Finished);

public sealed record CutRun(
  double Seconds,
  string StoppedBy,
  bool Background,
  int? ExitCode,
  int? Ran,
  int? Total,
  string Noun,
  string? Doing,
  string? InlineScript = null,
  string? BrowserProbe = null);

public sealed record LeadingSleep(double Seconds, string Rest);

public sealed record BrowserProbeLeak(string Variable);
public sealed record ForegroundBrowserProbe(string Variable, string Script);
public sealed record ForegroundServer(string Program);

public sealed record RequestScopedResult(string Command, string? Note);
public sealed record RunEnvSetting(string Name, string Value);

public class SuiteRunInFlight
{
  public bool RunsSuite { get; init; }
  public required string Target { get; init; }
  public bool StoppedByCommand { get; init; }
}

public sealed class DiagnosisRunContext
{
  public IReadOnlyList<string>? ApprovedExclusions { get; init; }
  public bool PlatformProof { get; init; }
}

public sealed record PlaywrightLocation(string File, int Line, int Column);

public sealed class PlaywrightTimingStep
{
  public string? Title { get; init; }
  public required string Category { get; init; }
  public DateTimeOffset? StartTime { get; init; }
  public double? StartTimeMs { get; init; }
  public double Duration { get; init; }
  public PlaywrightLocation? Location { get; init; }
  public object? Error { get; init; }
  public IReadOnlyList<PlaywrightTimingStep> Steps { get; init; } = [];
}

public sealed class PlaywrightAttemptStep
{
  public int? Parent { get; init; }
  public required string Category { get; init; }
  public string? StartTime { get; init; }
  public double? DurationMs { get; init; }
  public bool Unfinished { get; init; }
  public PlaywrightLocation? Location { get; init; }
  public bool Failed { get; init; }
}

public sealed class PlaywrightAttemptTimingsResult
{
  public int Version { get; init; } = 1;
  public string? StartTime { get; init; }
  public double DurationMs { get; init; }
  public IReadOnlyList<PlaywrightAttemptStep> Steps { get; init; } = [];
  public int OmittedSteps { get; init; }
}

public sealed record PlaywrightReportAttachment(
  string Name,
  string? ContentType,
  string Path);

public sealed class PlaywrightReportTest
{
  public string? Id { get; init; }
  public string? Project { get; init; }
  public required string File { get; init; }
  public int Line { get; init; }
  public int Column { get; init; }
  public IReadOnlyList<string> TitlePath { get; init; } = [];
  public required string Title { get; init; }
  public required string Status { get; init; }
  public int Attempts { get; init; }
  public int Retry { get; init; }
  public double DurationMs { get; init; }
  public string? Error { get; init; }
  public IReadOnlyList<PlaywrightReportAttachment> Attachments { get; init; } = [];
}

public sealed record PlaywrightReportStats(
  int Expected,
  int Skipped,
  int Unexpected,
  int Flaky,
  double DurationMs);

public sealed record PlaywrightArtifactRetention(
  string Status,
  int OmittedAttachments,
  long Bytes,
  string? Directory = null);

public sealed class PlaywrightRunReport
{
  public PlaywrightArtifactRetention? ArtifactRetention { get; init; }
  public required string Status { get; init; }
  public required string Path { get; init; }
  public string? Reason { get; init; }
  public PlaywrightReportStats? Stats { get; init; }
  public IReadOnlyList<PlaywrightReportTest> Failures { get; init; } = [];
  public int OmittedFailures { get; init; }
  public IReadOnlyList<string>? OmittedFailureNames { get; init; }
}

public sealed record FeedbackSource(string Path, string Content);

public sealed record FeedbackSpec(string Path, string Content, string Command, string Cwd);

public sealed class FeedbackProject
{
  public string? Root { get; init; }
  public IReadOnlyList<FeedbackSource> Sources { get; init; } = [];
  public IReadOnlyList<FeedbackSpec> Specs { get; init; } = [];
  public IReadOnlyList<string>? TestRoots { get; init; }
}

public sealed class PlaywrightFeedbackFailure
{
  public required string Spec { get; init; }
  public int Line { get; init; }
  public required string Error { get; init; }
  public required string Locator { get; init; }
  public string? TestId { get; init; }
  public string? Rendered { get; init; }
  public IReadOnlyList<string> SourceFiles { get; init; } = [];
}

public sealed record FeedbackTestOutcome(
  string Id,
  string Status,
  double StartedAfter,
  int? Revision = null);

public sealed class PlaywrightFeedbackResult
{
  public required string Spec { get; init; }
  public int Revision { get; init; }
  public double DurationMs { get; init; }
  public required string Status { get; init; }
  public IReadOnlyList<PlaywrightFeedbackFailure> Failures { get; init; } = [];
  public PlaywrightReportStats? NativeStats { get; init; }
  public string? Reason { get; init; }
  public IReadOnlyList<FeedbackTestOutcome>? Tests { get; init; }
  public IReadOnlyList<string>? SelectedTests { get; init; }
  public string? LastRun { get; init; }
  public IReadOnlyList<string>? PassedTests { get; init; }
  public IReadOnlyList<IReadOnlyList<string>>? SerialGroups { get; init; }
  public string? Selection { get; init; }
}

public sealed class PlaywrightFeedbackCheckOptions
{
  public bool FailedOnly { get; init; }
}

public sealed class PlaywrightFeedbackOptions
{
  public required Func<Task<FeedbackProject>> LoadAsync { get; init; }
  public required Func<FeedbackSpec, IReadOnlyList<string>, int, Action<PlaywrightFeedbackResult>, CancellationToken, string?, Task<PlaywrightFeedbackResult>> RunAsync { get; init; }
  public Action<PlaywrightFeedbackResult>? OnResult { get; init; }
}

public sealed class PlaywrightFeedbackController
{
  public required Action<IReadOnlyList<string>> Changed { get; init; }
  public required Func<PlaywrightFeedbackCheckOptions?, Task<IReadOnlyList<PlaywrightFeedbackResult>>> CheckAsync { get; init; }
  public required Func<IReadOnlyList<string>> FailingSpecs { get; init; }
  public required Func<int> Revision { get; init; }
  public required Action<IReadOnlyList<PlaywrightFeedbackResult>, int> Record { get; init; }
  public required Func<Task> CloseAsync { get; init; }
}

public sealed record NativeTimedOutcome(string Id, string Status, double StartedAfterMs);

public sealed class NativeTestOutcomesResult
{
  public IReadOnlyList<string> Failed { get; init; } = [];
  public IReadOnlyList<string> Passed { get; init; } = [];
  public IReadOnlyList<string> Skipped { get; init; } = [];
  public IReadOnlyList<string>? Selected { get; init; }
  public IReadOnlyList<IReadOnlyList<string>> Serial { get; init; } = [];
  public IReadOnlyList<NativeTimedOutcome> Tests { get; init; } = [];
}

public sealed class RunPlaywrightFeedbackOptions
{
  public required Func<IReadOnlyList<string>, string> Command { get; init; }
  public string? ScratchRoot { get; init; }
  public int? TimeoutMs { get; init; }
  public Action<PlaywrightFeedbackResult>? Emit { get; init; }
  public int? PollMs { get; init; }
  public CancellationToken CancellationToken { get; init; }
  public bool Foreground { get; init; }
  public string? LastFailed { get; init; }
}

public sealed class TraceRequest
{
  public required string Method { get; init; }
  public required string Path { get; init; }
  public int Status { get; init; }
  public string? Failure { get; init; }
  public string? Sent { get; init; }
  public string? Got { get; init; }
  public string? Type { get; init; }
  public double? StartedAt { get; init; }
  public bool? SentAuthorization { get; init; }
  public string? Authorization { get; init; }
  public bool? SentCookie { get; init; }
  public string? Context { get; init; }
  public string? PageId { get; init; }
}

public sealed class TraceLastAction
{
  public required string Api { get; init; }
  public double Start { get; init; }
  public double? End { get; init; }
  public IReadOnlyList<TraceRequest> Requests { get; init; } = [];
  public string? PageBefore { get; init; }
  public string? PageAfter { get; init; }
}

public sealed class TraceRequestRepeat
{
  public required string Method { get; init; }
  public required string Path { get; init; }
  public int Count { get; init; }
  public int? Status { get; init; }
  public string? Type { get; init; }
  public double? Ms { get; init; }
}

public sealed class TraceMissingText
{
  public required string Text { get; init; }
  public required string Method { get; init; }
  public required string Path { get; init; }
  public bool? Dropped { get; init; }
}

public sealed class TraceReadContradiction
{
  public required string Field { get; init; }
  public bool WriteValue { get; init; }
  public bool ReadValue { get; init; }
  public required TraceRequest Write { get; init; }
  public required TraceRequest Read { get; init; }
}

public sealed class TraceHiddenBoxImage
{
  public string? Src { get; init; }
  public string? Width { get; init; }
  public string? Height { get; init; }
  public string? Style { get; init; }
  public string? ClassName { get; init; }
  public string? Alt { get; init; }
}

public sealed class TraceHiddenBox
{
  public required string Locator { get; init; }
  public required string Tag { get; init; }
  public string? Style { get; init; }
  public TraceHiddenBoxImage? Image { get; init; }
  public bool? Empty { get; init; }
}

public sealed class TraceCountMatch
{
  public required string Tag { get; init; }
  public string? Classes { get; init; }
  public string? Text { get; init; }
  public string? Path { get; init; }
  public bool? InForm { get; init; }
}

public sealed class TraceCountMismatch
{
  public required string Locator { get; init; }
  public string? Selector { get; init; }
  public double Expected { get; init; }
  public double Received { get; init; }
  public required string Source { get; init; }
  public IReadOnlyList<TraceCountMatch>? Matched { get; init; }
  public double? MatchedTotal { get; init; }
  public string? MatchedFrom { get; init; }
  public string? Unreadable { get; init; }
}

public sealed class TraceTimeoutSlowest
{
  public required string Method { get; init; }
  public required string Path { get; init; }
  public int Status { get; init; }
  public double WaitMs { get; init; }
  public double TotalMs { get; init; }
}

public sealed class TraceTimeoutTiming
{
  public double BudgetMs { get; init; }
  public double ResponseWaitMs { get; init; }
  public IReadOnlyList<TraceTimeoutSlowest> Slowest { get; init; } = [];
}

public sealed class TraceOtherContext
{
  public required string Context { get; init; }
  public IReadOnlyList<TraceRequest> Requests { get; init; } = [];
}

public sealed class TraceActionEntry
{
  public required string Api { get; init; }
  public double Start { get; init; }
  public double? End { get; init; }
  public string? Context { get; init; }
  public string? PageId { get; init; }
  public string? FrameId { get; init; }
  public string? Selector { get; init; }
  public string? Value { get; init; }
}

public sealed class TraceArtifact
{
  public string? Dir { get; init; }
  public string? Spec { get; init; }
  public int Line { get; init; }
  public TraceRequest? Lead { get; init; }
  public TraceLastAction? LastAction { get; init; }
  public IReadOnlyList<TraceRequest> Requests { get; init; } = [];
  public IReadOnlyList<TraceRequestRepeat>? Repeated { get; init; }
  public TraceMissingText? MissingText { get; init; }
  public TraceReadContradiction? ReadContradiction { get; init; }
  public TraceHiddenBox? HiddenBox { get; init; }
  public TraceCountMismatch? CountMismatch { get; init; }
  public TraceTimeoutTiming? TimeoutTiming { get; init; }
  public IReadOnlyList<string> Console { get; init; } = [];
  public IReadOnlyList<TraceActionEntry> Actions { get; init; } = [];
  public bool? Unattributed { get; init; }
  public IReadOnlyList<TraceOtherContext>? OtherContexts { get; init; }
}

public sealed class TraceRunFailure
{
  public required string Spec { get; init; }
  public int Line { get; init; }
  public string? Operation { get; init; }
  public double? BudgetMs { get; init; }
}

public sealed record TraceCallSite(string Method, string Path, string File);

public sealed class TraceRunReport
{
  public IReadOnlyList<TraceRunFailure>? Failures { get; init; }
  public bool ProductionBuildAdvised { get; init; }
  public IReadOnlyList<string>? AuthEndpoints { get; init; }
  public IReadOnlyList<TraceCallSite>? CallSites { get; init; }
}

public sealed record DiagnosisTraceRewrite(string Command, string? Change);

internal static class PosixPath
{
  internal static string Normalize(string path)
  {
    if (string.IsNullOrEmpty(path)) return ".";
    var isAbsolute = path[0] == '/';
    var trailingSlash = path[^1] == '/';
    var parts = new List<string>();
    foreach (var segment in path.Split('/'))
    {
      if (segment.Length == 0 || segment == ".") continue;
      if (segment == "..")
      {
        if (parts.Count > 0 && parts[^1] != "..")
          parts.RemoveAt(parts.Count - 1);
        else if (!isAbsolute)
          parts.Add("..");
      }
      else
      {
        parts.Add(segment);
      }
    }
    var joined = string.Join('/', parts);
    if (joined.Length == 0 && !isAbsolute) joined = ".";
    if (joined.Length > 0 && trailingSlash) joined += "/";
    return isAbsolute ? "/" + joined : joined;
  }

  internal static string Join(params string[] paths)
  {
    var nonEmpty = new List<string>();
    foreach (var p in paths)
    {
      if (!string.IsNullOrEmpty(p)) nonEmpty.Add(p);
    }
    if (nonEmpty.Count == 0) return ".";
    return Normalize(string.Join('/', nonEmpty));
  }

  internal static string Resolve(params string[] paths)
  {
    var resolved = "";
    var isAbsolute = false;
    for (var i = paths.Length - 1; i >= 0 && !isAbsolute; i--)
    {
      var p = paths[i];
      if (string.IsNullOrEmpty(p)) continue;
      resolved = resolved.Length == 0 ? p : p + "/" + resolved;
      isAbsolute = p[0] == '/';
    }
    var parts = new List<string>();
    foreach (var segment in resolved.Split('/'))
    {
      if (segment.Length == 0 || segment == ".") continue;
      if (segment == "..")
      {
        if (parts.Count > 0 && parts[^1] != "..")
          parts.RemoveAt(parts.Count - 1);
        else if (!isAbsolute)
          parts.Add("..");
      }
      else
      {
        parts.Add(segment);
      }
    }
    var normalized = string.Join('/', parts);
    if (isAbsolute) return "/" + normalized;
    return normalized.Length > 0 ? normalized : ".";
  }

  internal static string Dirname(string path)
  {
    if (string.IsNullOrEmpty(path)) return ".";
    var hasRoot = path[0] == '/';
    var end = -1;
    var matchedSlash = true;
    for (var i = path.Length - 1; i >= 1; i--)
    {
      if (path[i] == '/')
      {
        if (!matchedSlash)
        {
          end = i;
          break;
        }
      }
      else
      {
        matchedSlash = false;
      }
    }
    if (end == -1) return hasRoot ? "/" : ".";
    if (hasRoot && end == 1) return "//";
    return path[..end];
  }

  internal static string Basename(string path)
  {
    if (string.IsNullOrEmpty(path)) return "";
    var end = path.Length;
    while (end > 0 && path[end - 1] == '/') end--;
    if (end == 0) return "";
    var start = path.LastIndexOf('/', end - 1) + 1;
    return path[start..end];
  }

  internal static string Extname(string path)
  {
    var baseName = Basename(path);
    var dot = baseName.LastIndexOf('.');
    if (dot <= 0) return "";
    return baseName[dot..];
  }

  internal static string Relative(string from, string to)
  {
    var f = Resolve(from).TrimEnd('/');
    var t = Resolve(to).TrimEnd('/');
    if (f == t) return "";
    var fParts = f.Split('/', StringSplitOptions.RemoveEmptyEntries);
    var tParts = t.Split('/', StringSplitOptions.RemoveEmptyEntries);
    var common = 0;
    var limit = Math.Min(fParts.Length, tParts.Length);
    while (common < limit && fParts[common] == tParts[common]) common++;
    var outParts = new List<string>();
    for (var i = common; i < fParts.Length; i++) outParts.Add("..");
    for (var i = common; i < tParts.Length; i++) outParts.Add(tParts[i]);
    return string.Join('/', outParts);
  }
}

public static class AiToolSchemas
{
  private static JsonObject SchemaJson(string json) => JsonNode.Parse(json)!.AsObject();

  public static IReadOnlyDictionary<string, AiToolSchema> ToolSchemas { get; } = BuildSchemas();

  private static Dictionary<string, AiToolSchema> BuildSchemas() => new(StringComparer.Ordinal)
  {
    ["list_files"] = new AiToolSchema
    {
      Name = "list_files",
      Description = "List files and directories at a given path. Returns entry names with type indicators.",
      Parameters = SchemaJson("""
      {
        "type": "object",
        "properties": {
          "path": {
            "type": "string",
            "description": "Directory path to list. Omit or use '/' for project root. Supports relative or absolute paths."
          }
        },
        "required": []
      }
      """)
    },
    ["read_file"] = new AiToolSchema
    {
      Name = "read_file",
      Description =
        "Read the full content of one file, or of SEVERAL files in a single call. Always read a " +
        "file before editing it. When you need more than one file \u2014 surveying a project, " +
        "gathering the files behind one feature \u2014 pass them all as `paths` in ONE call rather " +
        "than calling this tool once per file: same content, a fraction of the time. " +
        "Independent calls go in ONE response: read every file you need together (one `paths` " +
        "call, or several `read_file` calls in the same response) \u2014 they run at once. Only a call " +
        "that needs another call\u2019s result waits for it. " +
        "For a @molecule package\u2019s docs call read_molecule_doc instead \u2014 one call, the whole " +
        "document. A file that fits one read result comes back whole; do not page through it with " +
        "offset/limit.",
      Parameters = SchemaJson("""
      {
        "type": "object",
        "properties": {
          "path": {
            "type": "string",
            "description": "Path to a single file to read (relative or absolute)."
          },
          "paths": {
            "type": "array",
            "items": { "type": "string" },
            "description": "Paths to SEVERAL files to read in one call \u2014 preferred whenever you want more than one file. Returns `files`, one entry per path in the order given, each with that file's content or its own error. Whole files are returned up to what one read result carries; every path past that comes back in the same list marked `not returned` \u2014 read those next, in their own calls. No file is ever returned in part."
          },
          "offset": {
            "type": "number",
            "description": "First line to return, 1-based. NEGATIVE counts from the end, so `offset: -30` is the last 30 lines. Use with `limit` to read PART of a large file instead of all of it \u2014 never pipe a file through head/tail in the shell."
          },
          "limit": {
            "type": "number",
            "description": "How many lines to return from `offset`. The result reports `offset`, `lines` and `totalLines` so you can ask for the next window."
          }
        },
        "required": []
      }
      """)
    },
    ["write_file"] = new AiToolSchema
    {
      Name = "write_file",
      Description =
        "Create or overwrite a file with full content. Use edit_file for small targeted changes instead. The result gives the file's line count (and a small file's numbered lines). Independent calls go in ONE response: write every file you already know the content of together \u2014 one write_file call per file, different paths, in the same response \u2014 instead of one file per round trip. Only a call that needs another call's result waits for it.",
      Parameters = SchemaJson("""
      {
        "type": "object",
        "properties": {
          "intentional_redaction_placeholder": {
            "type": "boolean",
            "description": "Set true only when intentionally authoring a literal [REDACTED] placeholder. Default false: newly copied output placeholders are refused. This never disables secret-output masking."
          },
          "path": {
            "type": "string",
            "description": "Path to the file to write."
          },
          "content": {
            "type": "string",
            "description": "Full file content to write."
          }
        },
        "required": ["path", "content"]
      }
      """)
    },
    ["edit_file"] = new AiToolSchema
    {
      Name = "edit_file",
      Description =
        "Make targeted search-and-replace edits to a file. Preferred over write_file for small changes. Send exactly ONE edit form: either a nonempty replacements array (every edit, in order) or a single top-level old_string/new_string pair \u2014 never both, and the two forms are not merged. Each old_string must match exactly once in the file, unless that replacement sets replace_all to change every occurrence (a rename, a repeated call). The result shows each edited region as it now reads, with line numbers, so there is no need to re-read the file to check an edit. Independent calls go in ONE response: edits to different files you already know how to make go together in the same response, one edit_file call per file. Only a call that needs another call\u2019s result waits for it.",
      Parameters = SchemaJson("""
      {
        "type": "object",
        "properties": {
          "intentional_redaction_placeholder": {
            "type": "boolean",
            "description": "Set true only when intentionally authoring a literal [REDACTED] placeholder. Default false: newly copied output placeholders are refused. This never disables secret-output masking."
          },
          "path": {
            "type": "string",
            "description": "Path to the file to edit."
          },
          "replacements": {
            "type": "array",
            "description": "Batch edit form: search-and-replace operations applied sequentially. Use this OR the top-level old_string/new_string pair, never both.",
            "items": {
              "type": "object",
              "properties": {
                "old_string": {
                  "type": "string",
                  "description": "Exact string to find. Must match exactly once in the file."
                },
                "new_string": {
                  "type": "string",
                  "description": "Replacement string."
                },
                "replace_all": {
                  "type": "boolean",
                  "description": "Replace every occurrence of old_string instead of requiring exactly one (default false)."
                }
              },
              "required": ["old_string", "new_string"]
            }
          },
          "old_string": {
            "type": "string",
            "description": "Single-edit form: exact string to find. Must match exactly once in the file. Send with new_string, and without replacements."
          },
          "new_string": {
            "type": "string",
            "description": "Single-edit form: replacement for the top-level old_string. Send with old_string, and without replacements."
          },
          "replace_all": {
            "type": "boolean",
            "description": "Single-edit form: replace every occurrence of the top-level old_string instead of requiring exactly one (default false)."
          }
        },
        "required": ["path"]
      }
      """)
    },
    ["search_files"] = new AiToolSchema
    {
      Name = "search_files",
      Description = "Search for a text pattern across files using grep. Returns matching lines with file paths and line numbers.",
      Parameters = SchemaJson("""
      {
        "type": "object",
        "properties": {
          "pattern": {
            "type": "string",
            "description": "Extended regex (`a|b`, `(x)+`) or plain text to search for; a pattern that is not a valid regex is searched as plain text."
          },
          "path": {
            "type": "string",
            "description": "Directory to search in. Defaults to project root."
          },
          "include": {
            "type": "string",
            "description": "File glob pattern to filter files (e.g. '*.ts', '*.tsx'). Several extensions go in one brace group of comma-separated alternatives: '*.{ts,tsx,yml,json,md}' (up to 16). Optional."
          },
          "contextLines": {
            "type": "number",
            "description": "Lines of surrounding context to return with each match, like `grep -C`. Each result carries `match: true` for the matching line and `false` for context. Use this instead of grepping through the shell."
          }
        },
        "required": ["pattern"]
      }
      """)
    },
    ["find_files"] = new AiToolSchema
    {
      Name = "find_files",
      Description = "Find files by name or glob pattern recursively. Excludes node_modules and .git. Use for discovering files by name (e.g. '*.tsx', 'Dashboard*', 'index.*'). A pattern containing '/' matches the path instead: 'e2e/*.spec.ts', 'src/**/App.tsx', '**/SELECTORS.md'. Several extensions go in one brace group: '*.{ts,tsx}'.",
      Parameters = SchemaJson("""
      {
        "type": "object",
        "properties": {
          "pattern": {
            "type": "string",
            "description": "File name or glob pattern (e.g. '*.tsx', 'Dashboard*'). A pattern containing '/' is matched against the file's path, so 'src/**/App.tsx' and 'e2e/*.spec.ts' work. Several extensions go in one brace group of comma-separated alternatives: '*.{ts,tsx,yml}' (up to 16)."
          },
          "path": {
            "type": "string",
            "description": "Directory to search in. Defaults to project root."
          }
        },
        "required": ["pattern"]
      }
      """)
    },
    ["create_directory"] = new AiToolSchema
    {
      Name = "create_directory",
      Description = "Create a directory and any necessary parent directories.",
      Parameters = SchemaJson("""
      {
        "type": "object",
        "properties": {
          "path": {
            "type": "string",
            "description": "Directory path to create."
          }
        },
        "required": ["path"]
      }
      """)
    },
    ["rename_file"] = new AiToolSchema
    {
      Name = "rename_file",
      Description = "Rename or move a file or directory.",
      Parameters = SchemaJson("""
      {
        "type": "object",
        "properties": {
          "old_path": {
            "type": "string",
            "description": "Current path of the file or directory."
          },
          "new_path": {
            "type": "string",
            "description": "New path for the file or directory."
          }
        },
        "required": ["old_path", "new_path"]
      }
      """)
    },
    ["delete_file"] = new AiToolSchema
    {
      Name = "delete_file",
      Description = "Delete a file.",
      Parameters = SchemaJson("""
      {
        "type": "object",
        "properties": {
          "path": {
            "type": "string",
            "description": "Path to the file to delete."
          }
        },
        "required": ["path"]
      }
      """)
    },
    ["exec_command"] = new AiToolSchema
    {
      Name = "exec_command",
      Description =
        "Run a shell command and return its output. Use for build checks, npm commands, verification, etc. " +
        "Pass `run_in_background` for anything long-running: it returns a handle at once instead of " +
        "being cut off at the time limit.",
      Parameters = SchemaJson("""
      {
        "type": "object",
        "properties": {
          "command": {
            "type": "string",
            "description": "Shell command to execute."
          },
          "description": {
            "type": "string",
            "description": "One short sentence saying WHY you are running this (e.g. \"Run the unit tests to confirm the fix\"). Shown to the person watching in place of the raw command."
          },
          "cwd": {
            "type": "string",
            "description": "Working directory. Defaults to project root."
          },
          "timeout": {
            "type": "number",
            "description": "Optional time budget in milliseconds. Clamped to this tool's ceiling \u2014 ask for more and the ceiling applies and is reported, so split the work into smaller commands instead of re-running the same long one."
          },
          "run_in_background": {
            "type": "boolean",
            "description": "Start the command DETACHED and return immediately with a handle instead of waiting. Use it for anything that may outrun the ceiling \u2014 a full test suite, a production build, a long install. The result gives a log path to read with read_file and an exit-code file that appears when it finishes. Do the next piece of work while it runs; when you need its result, call wait_for_task (one call, no polling)."
          }
        },
        "required": ["command"]
      }
      """)
    },
    ["wait_for_task"] = new AiToolSchema
    {
      Name = "wait_for_task",
      Description =
        "Wait for a command started with `run_in_background` and return its output and exit " +
        "code. Blocks until it finishes or the time budget runs out, then returns \u2014 one call, " +
        "no polling. Use it the moment you need that result to continue; never `sleep` and " +
        "read the log by hand. If it is still running when the budget ends, the result says so " +
        "and you can call it again. A suite whose failures keep repeating one cause comes back " +
        "EARLY with that cause named and the tests it hit \u2014 start fixing it, and still LET THE RUN " +
        "FINISH, because the run is what names its other causes; the note says so, and names the " +
        "command that stops the run only when that one cause is failing every test. A finished " +
        "run with failures comes back with a note grouping them by cause, so one round of fixes " +
        "covers every cause it found.",
      Parameters = SchemaJson("""
      {
        "type": "object",
        "properties": {
          "taskId": {
            "type": "string",
            "description": "The `taskId` the background command returned."
          },
          "timeout": {
            "type": "number",
            "description": "Optional time budget in milliseconds. Clamped to this tool\u2019s ceiling."
          }
        },
        "required": ["taskId"]
      }
      """)
    },
    ["save_plan"] = new AiToolSchema
    {
      Name = "save_plan",
      Description =
        "Save an implementation plan as a markdown file in .agents/plans/. Record registry package decisions in the typed `packages` field, not as Markdown lines or tables: one entry per needed domain. `use` must name the exact package to use or add; `own` and `skip` require that package doc to have been read.",
      Parameters = SchemaJson("""
      {
        "type": "object",
        "properties": {
          "name": {
            "type": "string",
            "description": "Short descriptive name for the plan."
          },
          "content": {
            "type": "string",
            "description": "Full plan content in markdown. MUST be a checklist: every actionable step is a `- [ ]` checkbox (grouped under short headings) so each one can be flipped to `- [x]` in this file as it is completed. This text is for people and is not parsed for package decisions."
          },
          "packages": {
            "type": "array",
            "description": "Typed registry decisions for every domain the request needs. Reasons are retained for people, not graded.",
            "items": {
              "type": "object",
              "properties": {
                "domain": {
                  "type": "string",
                  "description": "Registry domain, for example `article` or `comment`."
                },
                "decision": {
                  "type": "string",
                  "enum": ["use", "own", "skip"],
                  "description": "Use/add the package, implement the domain yourself, or skip it."
                },
                "package": {
                  "type": "string",
                  "description": "Exact @molecule/* package identity. Required for `use`; optional for `own`/`skip`."
                },
                "reason": {
                  "type": "string",
                  "description": "Human-readable rationale in any language; its wording is not judged."
                },
                "config": {
                  "type": "array",
                  "items": { "type": "string" },
                  "description": "Documented configuration field names selected for a declared app capability."
                }
              },
              "required": ["domain", "decision", "reason"]
            }
          }
        },
        "required": ["name", "content"]
      }
      """)
    },
    ["load_skill"] = new AiToolSchema
    {
      Name = "load_skill",
      Description = "Load a skill guide by name. Returns the full SKILL.md content for detailed reference on a topic.",
      Parameters = SchemaJson("""
      {
        "type": "object",
        "properties": {
          "name": {
            "type": "string",
            "description": "Skill name (e.g. \"api-patterns\", \"styling\") or relative path to SKILL.md."
          }
        },
        "required": ["name"]
      }
      """)
    }
  };
}

public static partial class AiTools
{
  internal static readonly JsonSerializerOptions RelaxedJson = new()
  {
    Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping
  };

  internal static string JsSlice(string text, int start, int? end = null)
  {
    var len = text.Length;
    var s = start < 0 ? Math.Max(len + start, 0) : Math.Min(start, len);
    var e = end is null ? len : (end.Value < 0 ? Math.Max(len + end.Value, 0) : Math.Min(end.Value, len));
    if (e <= s) return "";
    return text[s..e];
  }

  internal static string ReplaceFirst(string text, string oldValue, string newValue)
  {
    var idx = text.IndexOf(oldValue, StringComparison.Ordinal);
    if (idx < 0) return text;
    return string.Concat(text.AsSpan(0, idx), newValue, text.AsSpan(idx + oldValue.Length));
  }

  internal static string StripVtControlCharacters(string text) =>
    Regex.Replace(text, @"\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\)|[@-Z\\-_])", "");

  internal static bool TryGetString(JsonNode? node, out string value)
  {
    if (node is JsonValue jv && jv.TryGetValue<string>(out var s))
    {
      value = s;
      return true;
    }
    value = "";
    return false;
  }

  internal static bool TryGetBool(JsonNode? node, out bool value)
  {
    if (node is JsonValue jv && jv.TryGetValue<bool>(out var b))
    {
      value = b;
      return true;
    }
    value = false;
    return false;
  }

  internal static bool TryGetDouble(JsonNode? node, out double value)
  {
    if (node is JsonValue jv)
    {
      if (jv.TryGetValue<double>(out var d) && double.IsFinite(d))
      {
        value = d;
        return true;
      }
      if (jv.TryGetValue<long>(out var l))
      {
        value = l;
        return true;
      }
      if (jv.TryGetValue<int>(out var i))
      {
        value = i;
        return true;
      }
    }
    value = 0;
    return false;
  }

  internal static bool TryGetInt(JsonNode? node, out int value)
  {
    if (TryGetDouble(node, out var d) && d >= int.MinValue && d <= int.MaxValue && Math.Truncate(d) == d)
    {
      value = (int)d;
      return true;
    }
    value = 0;
    return false;
  }

  internal static string FormatJsDouble(double value) =>
    value.ToString("G15", CultureInfo.InvariantCulture);

  internal static string EscapeRegExp(string value) =>
    Regex.Replace(value, @"[.*+?^${}()|[\]\\]", @"\$&");

  // ── Backends ────────────────────────────────────────────────────────────────

  private static readonly string CommandShell = FindCommandShell();

  private static string FindCommandShell()
  {
    var pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
    foreach (var dir in pathEnv.Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries))
    {
      var candidate = Path.Combine(dir, "bash");
      if (File.Exists(candidate)) return "bash";
    }
    return "sh";
  }

  private sealed class LocalExecutionBackend(string projectRoot) : IExecutionBackend
  {
    public string ProjectRoot => projectRoot;
    public bool HostFs => true;

    public Task<string> ReadFileAsync(string path)
    {
      if (Directory.Exists(path))
        throw new IOException($"EISDIR: illegal operation on a directory, read '{path}'");
      return File.ReadAllTextAsync(path, Encoding.UTF8);
    }

    public async Task WriteFileAsync(string path, string content)
    {
      var dir = Path.GetDirectoryName(path);
      if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
      await File.WriteAllTextAsync(path, content, new UTF8Encoding(false));
    }

    public Task DeleteFileAsync(string path)
    {
      File.Delete(path);
      return Task.CompletedTask;
    }

    public Task<IReadOnlyList<DirectoryEntry>> ReadDirAsync(string path)
    {
      var info = new DirectoryInfo(path);
      if (!info.Exists) throw new DirectoryNotFoundException($"ENOENT: no such file or directory, scandir '{path}'");
      var list = new List<DirectoryEntry>();
      foreach (var entry in info.EnumerateFileSystemInfos())
      {
        var isDir = (entry.Attributes & FileAttributes.Directory) != 0;
        list.Add(new DirectoryEntry(entry.Name, isDir ? "directory" : "file"));
      }
      return Task.FromResult<IReadOnlyList<DirectoryEntry>>(list);
    }

    public async Task<ExecRunResult> RunAsync(string command, ExecRunOptions? options = null)
    {
      var cwd = !string.IsNullOrEmpty(options?.Cwd) ? options.Cwd : projectRoot;
      var timeoutMs = options?.Timeout is > 0 ? options.Timeout.Value : 30_000;
      if (options?.BudgetMs is > 0 && options.BudgetMs.Value < timeoutMs)
        timeoutMs = options.BudgetMs.Value;

      var psi = new ProcessStartInfo(CommandShell)
      {
        WorkingDirectory = cwd,
        RedirectStandardOutput = true,
        RedirectStandardError = true,
        UseShellExecute = false,
        CreateNoWindow = true,
      };
      psi.ArgumentList.Add("-c");
      psi.ArgumentList.Add(command);

      var stdoutSb = new StringBuilder();
      var stderrSb = new StringBuilder();
      var sync = new object();
      string? stopped = null;

      using var rawProc = new Process { StartInfo = psi };
      try
      {
        rawProc.Start();
      }
      catch (Exception ex)
      {
        return new ExecRunResult("", ex.Message, 1);
      }

      using var cts = new CancellationTokenSource(timeoutMs);
      var stdoutTask = ReadCappedAsync(rawProc.StandardOutput, stdoutSb, stderrSb, sync, () => stopped, s => stopped = s, () => TryKillTree(rawProc), true);
      var stderrTask = ReadCappedAsync(rawProc.StandardError, stdoutSb, stderrSb, sync, () => stopped, s => stopped = s, () => TryKillTree(rawProc), false);

      try
      {
        await rawProc.WaitForExitAsync(cts.Token);
      }
      catch (OperationCanceledException)
      {
        lock (sync)
        {
          stopped ??= "timeout";
        }
        TryKillTree(rawProc);
        try
        {
          await rawProc.WaitForExitAsync(new CancellationTokenSource(1000).Token);
        }
        catch
        {
          // Forceful timeout kill already attempted
        }
      }

      try { await Task.WhenAll(stdoutTask, stderrTask); } catch { }

      var exitCode = stopped == "timeout" ? 124 : stopped is not null ? 1 : (rawProc.HasExited ? rawProc.ExitCode : 1);
      lock (sync)
      {
        return new ExecRunResult(stdoutSb.ToString(), stderrSb.ToString(), exitCode);
      }
    }

    private static async Task ReadCappedAsync(
      StreamReader reader,
      StringBuilder stdoutSb,
      StringBuilder stderrSb,
      object sync,
      Func<string?> getStopped,
      Action<string> setStopped,
      Action kill,
      bool isStdout)
    {
      var buf = new char[4096];
      const int maxOutput = 10 * 1024 * 1024;
      while (true)
      {
        int read;
        try { read = await reader.ReadAsync(buf, 0, buf.Length); }
        catch { break; }
        if (read <= 0) break;
        lock (sync)
        {
          if (getStopped() is not null) break;
          if (stdoutSb.Length + stderrSb.Length + read > maxOutput)
          {
            stderrSb.Append("\nCommand exceeded the 10 MB output limit.");
            setStopped("output");
            kill();
            break;
          }
          if (isStdout) stdoutSb.Append(buf, 0, read);
          else stderrSb.Append(buf, 0, read);
        }
      }
    }

    private static void TryKillTree(Process proc)
    {
      try { proc.Kill(entireProcessTree: true); } catch { }
    }
  }

  public static IExecutionBackend CreateLocalBackend(string projectRoot) =>
    new LocalExecutionBackend(projectRoot);

  private const int MaxSandboxEnvelope = 24_000;
  private const string SandboxWriteMark = "MOL_FILE_WRITTEN\n";
  private const string SandboxNoWriteMark = "MOL_FILE_NOT_WRITTEN\n";
  private const string SandboxRefusedMark = "MOL_FILE_REFUSED\n";

  private const string SandboxReadScript =
    "const fs=require('fs'),cp=require('child_process');const p=process.argv[1],root=process.argv[2];let realPath='';if(root){const r=cp.spawnSync('readlink',['-f',p],{encoding:'utf8'});realPath=(r.status===0?r.stdout:p).trim()}let out={realPath};if(!root||!realPath||realPath===root||realPath.startsWith(root==='/'?'/':root+'/')){try{if(fs.statSync(p).size<=24000){const content=fs.readFileSync(p,'utf8');if(content.charCodeAt(0)!==65279&&Buffer.byteLength(JSON.stringify({realPath,content}))<=24000)out={realPath,content}}}catch(e){if(e.code==='ENOENT'||e.code==='ENOTDIR')out.content=null;/* other errors use the native API */}}process.stdout.write(JSON.stringify(out))";

  private const string SandboxWriteScript =
    "const fs=require('fs'),cp=require('child_process'),path=require('path');const r=JSON.parse(Buffer.from(process.argv[1],'base64').toString('utf8'));try{fs.mkdirSync(path.dirname(r.path),{recursive:true});fs.writeFileSync(r.path,r.content,'utf8')}catch(e){process.stdout.write('MOL_FILE_NOT_WRITTEN\\n');process.exit(1)}process.stdout.write('MOL_FILE_WRITTEN\\n');const c=cp.spawnSync('sh',['-c',r.command],{cwd:path.dirname(r.path),encoding:'utf8',timeout:15000,maxBuffer:10*1024*1024});process.stdout.write(JSON.stringify({stdout:c.stdout||'',stderr:c.stderr||'',exitCode:c.status??1}))";

  private const string SandboxReplaceScript =
    "const fs=require('fs'),cp=require('child_process'),path=require('path');const r=JSON.parse(Buffer.from(process.argv[1],'base64').toString('utf8'));const p=r.path,root=r.root;let realPath='';if(root){const x=cp.spawnSync('readlink',['-f',p],{encoding:'utf8'});realPath=(x.status===0?x.stdout:p).trim()}if(root&&realPath&&realPath!==root&&!realPath.startsWith(root==='/'?'/':root+'/')){process.stdout.write('MOL_FILE_REFUSED\\n'+JSON.stringify({realPath}));process.exit(0)}let old;try{if(fs.statSync(p).size<=22000){const t=fs.readFileSync(p,'utf8');if(t.charCodeAt(0)!==65279&&Buffer.byteLength(JSON.stringify({realPath,oldContent:t}))<=22000)old=t}}catch(e){if(e.code==='ENOENT'||e.code==='ENOTDIR')old=null}if(old===undefined){process.stdout.write('MOL_FILE_NOT_WRITTEN\\n');process.exit(0)}try{fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,r.content,'utf8')}catch(e){process.stdout.write('MOL_FILE_NOT_WRITTEN\\n');process.exit(1)}process.stdout.write('MOL_FILE_WRITTEN\\n'+JSON.stringify({realPath,oldContent:old})+'\\n');if(r.command){const c=cp.spawnSync('sh',['-c',r.command],{cwd:path.dirname(p),encoding:'utf8',timeout:15000,maxBuffer:10*1024*1024});process.stdout.write(JSON.stringify({stdout:c.stdout||'',stderr:c.stderr||'',exitCode:c.status??1}))}";

  private static ExecRunResult? ParseSandboxCheck(string text)
  {
    try
    {
      if (JsonNode.Parse(text) is JsonObject obj &&
        TryGetString(obj["stdout"], out var stdout) &&
        TryGetString(obj["stderr"], out var stderr) &&
        TryGetInt(obj["exitCode"], out var exitCode))
      {
        return new ExecRunResult(stdout, stderr, exitCode);
      }
    }
    catch
    {
      // Truncated envelope after acknowledged write
    }
    return null;
  }

  private sealed class SandboxExecutionBackend : IExecutionBackend
  {
    private readonly ISandboxLike _sandbox;
    private bool _supported;

    public SandboxExecutionBackend(ISandboxLike sandbox, string projectRoot)
    {
      _sandbox = sandbox;
      ProjectRoot = projectRoot;
      if (sandbox.ExecAsync is not null)
      {
        ReadFileForUpdateAsync = ReadFileForUpdateImplAsync;
        WriteFileAndCheckAsync = WriteFileAndCheckImplAsync;
        ReplaceFileAndCheckAsync = ReplaceFileAndCheckImplAsync;
      }
    }

    public string ProjectRoot { get; }
    public bool HostFs => false;
    public Task<string> ReadFileAsync(string path) => _sandbox.ReadFileAsync(path);
    public Task WriteFileAsync(string path, string content) => _sandbox.WriteFileAsync(path, content);
    public Task DeleteFileAsync(string path) => _sandbox.DeleteFileAsync(path);
    public Task<IReadOnlyList<DirectoryEntry>> ReadDirAsync(string path) => _sandbox.ReadDirAsync(path);

    public Func<string, string?, Task<ReadFileForUpdateResult>>? ReadFileForUpdateAsync { get; }
    public Func<string, string, string, Task<ExecRunResult?>>? WriteFileAndCheckAsync { get; }
    public Func<string, string, string?, string?, Task<ReplaceFileAndCheckResult?>>? ReplaceFileAndCheckAsync { get; }

    public async Task<ExecRunResult> RunAsync(string command, ExecRunOptions? options = null)
    {
      var anchored = !string.IsNullOrEmpty(options?.Cwd) ? $"cd {ShellQuote(options.Cwd)} && {command}" : command;
      var budgetSeconds = options?.BudgetMs is > 0 ? Math.Max(1, (int)Math.Round(options.BudgetMs.Value / 1000.0, MidpointRounding.AwayFromZero)) : 0;
      var fullCommand = budgetSeconds > 0
        ? $"o=$(mktemp); e=$(mktemp); timeout -k 5 {budgetSeconds} bash -c {ShellQuote(anchored)} > \"$o\" 2> \"$e\" < /dev/null; c=$?; cat \"$o\"; cat \"$e\" >&2; rm -f \"$o\" \"$e\"; exit $c"
        : anchored;
      if (_sandbox.ExecAsync is null) throw new InvalidOperationException("Sandbox has no exec implementation.");
      var result = await _sandbox.ExecAsync(fullCommand, options is not null ? new ExecRunOptions { Timeout = options.Timeout } : null);
      return new ExecRunResult(result.Stdout, result.Stderr, result.ExitCode);
    }

    private async Task<ReadFileForUpdateResult> ReadFileForUpdateImplAsync(string path, string? symlinkRoot)
    {
      var q = ShellQuote(path);
      if (!path.StartsWith('/'))
      {
        if (string.IsNullOrEmpty(symlinkRoot)) return new ReadFileForUpdateResult { RealPath = "" };
        var checkedRes = await RunAsync($"readlink -f {q} 2>/dev/null || echo {q}", new ExecRunOptions { Timeout = 5000 });
        return new ReadFileForUpdateResult { RealPath = checkedRes.Stdout.Trim() };
      }
      var result = await RunAsync($"node -e {ShellQuote(SandboxReadScript)} {q} {ShellQuote(symlinkRoot ?? "")}", new ExecRunOptions { Timeout = 5000 });
      try
      {
        if (JsonNode.Parse(result.Stdout) is JsonObject body &&
          body.ContainsKey("realPath") &&
          TryGetString(body["realPath"], out var realPath))
        {
          _supported = true;
          if (body.ContainsKey("content"))
          {
            var cNode = body["content"];
            if (cNode is null) return new ReadFileForUpdateResult { RealPath = realPath, HasContent = true, Content = null };
            if (TryGetString(cNode, out var cStr)) return new ReadFileForUpdateResult { RealPath = realPath, HasContent = true, Content = cStr };
          }
          return new ReadFileForUpdateResult { RealPath = realPath };
        }
      }
      catch
      {
        // Fall through to native
      }
      _supported = false;
      if (string.IsNullOrEmpty(symlinkRoot)) return new ReadFileForUpdateResult { RealPath = "" };
      var fallback = await RunAsync($"readlink -f {q} 2>/dev/null || echo {q}", new ExecRunOptions { Timeout = 5000 });
      return new ReadFileForUpdateResult { RealPath = fallback.Stdout.Trim() };
    }

    private async Task<ExecRunResult?> WriteFileAndCheckImplAsync(string path, string content, string command)
    {
      if (!path.StartsWith('/') || !_supported) return null;
      var payload = new JsonObject { ["path"] = path, ["content"] = content, ["command"] = command }.ToJsonString(RelaxedJson);
      var request = Convert.ToBase64String(Encoding.UTF8.GetBytes(payload));
      if (request.Length > MaxSandboxEnvelope) return null;
      var result = await RunAsync($"node -e {ShellQuote(SandboxWriteScript)} {ShellQuote(request)}", new ExecRunOptions { Cwd = ProjectRoot, Timeout = 20_000 });
      if (!result.Stdout.StartsWith(SandboxWriteMark, StringComparison.Ordinal))
      {
        if (result.Stdout.StartsWith(SandboxNoWriteMark, StringComparison.Ordinal) ||
          (result.ExitCode == 127 && Regex.IsMatch(result.Stderr, @"node.*not found")))
          return null;
        throw new InvalidOperationException("Sandbox file write returned no completion acknowledgement; not retrying an uncertain write");
      }
      var check = ParseSandboxCheck(result.Stdout[SandboxWriteMark.Length..]);
      if (check is not null) return check;
      try
      {
        var lastSlash = path.LastIndexOf('/');
        var cwd = lastSlash > 0 ? path[..lastSlash] : "/";
        return await RunAsync(command, new ExecRunOptions { Cwd = cwd, Timeout = 15_000 });
      }
      catch
      {
        return new ExecRunResult("", "", 0);
      }
    }

    private async Task<ReplaceFileAndCheckResult?> ReplaceFileAndCheckImplAsync(string path, string content, string? command, string? symlinkRoot)
    {
      if (!path.StartsWith('/') || !_supported) return null;
      var obj = new JsonObject
      {
        ["path"] = path,
        ["content"] = content,
        ["command"] = command,
        ["root"] = symlinkRoot ?? "",
      };
      var request = Convert.ToBase64String(Encoding.UTF8.GetBytes(obj.ToJsonString(RelaxedJson)));
      if (request.Length > MaxSandboxEnvelope) return null;
      var result = await RunAsync($"node -e {ShellQuote(SandboxReplaceScript)} {ShellQuote(request)}", new ExecRunOptions { Cwd = ProjectRoot, Timeout = 20_000 });
      if (result.Stdout.StartsWith(SandboxRefusedMark, StringComparison.Ordinal))
      {
        try
        {
          if (JsonNode.Parse(result.Stdout[SandboxRefusedMark.Length..]) is JsonObject body &&
            TryGetString(body["realPath"], out var rp))
          {
            return new ReplaceFileAndCheckResult { RealPath = rp, Refused = true };
          }
        }
        catch { }
        return null;
      }
      if (!result.Stdout.StartsWith(SandboxWriteMark, StringComparison.Ordinal))
      {
        if (result.Stdout.StartsWith(SandboxNoWriteMark, StringComparison.Ordinal)) return null;
        if (result.ExitCode == 127 && Regex.IsMatch(result.Stderr, @"node.*not found"))
        {
          _supported = false;
          return null;
        }
        throw new InvalidOperationException("Sandbox file write returned no completion acknowledgement; not retrying an uncertain write");
      }
      var rest = result.Stdout[SandboxWriteMark.Length..];
      var newline = rest.IndexOf('\n');
      JsonObject? head = null;
      try { head = JsonNode.Parse(newline == -1 ? rest : rest[..newline]) as JsonObject; } catch { }
      if (head is null || !head.ContainsKey("realPath") || !TryGetString(head["realPath"], out var realPath) ||
        !head.ContainsKey("oldContent") || (head["oldContent"] is not null && !TryGetString(head["oldContent"], out _)))
      {
        throw new InvalidOperationException("Sandbox file write was acknowledged without its previous text; not retrying an uncertain write");
      }
      var oldContent = head["oldContent"] is null ? null : head["oldContent"]!.GetValue<string>();
      var check = !string.IsNullOrEmpty(command) && newline != -1 ? ParseSandboxCheck(rest[(newline + 1)..]) : null;
      return new ReplaceFileAndCheckResult { RealPath = realPath, OldContent = oldContent, Check = check };
    }
  }

  public static IExecutionBackend CreateSandboxBackend(ISandboxLike sandbox, string projectRoot = "/workspace") =>
    new SandboxExecutionBackend(sandbox, projectRoot);

  // ── System Prompt & Skills ──────────────────────────────────────────────────

  private static readonly Dictionary<string, string> PromptToolDescriptions = new(StringComparer.Ordinal)
  {
    ["list_files"] = "Browse the file tree",
    ["read_file"] = "Read any source file",
    ["write_file"] = "Create or overwrite files (full content)",
    ["edit_file"] = "Make targeted search-and-replace edits (preferred for small changes)",
    ["search_files"] = "Search for text patterns across files (grep)",
    ["find_files"] = "Find files by name/glob pattern recursively (a pattern with \"/\" matches the path)",
    ["create_directory"] = "Create directories (with parents)",
    ["rename_file"] = "Rename or move files and directories",
    ["delete_file"] = "Remove files",
    ["exec_command"] = "Run shell commands (build checks, npm, verification)",
    ["save_plan"] = "Save an implementation plan as markdown",
    ["load_skill"] = "Load a skill guide for detailed reference on a topic",
  };

  public static async Task<IReadOnlyList<SkillEntry>> DiscoverSkillsAsync(IExecutionBackend backend)
  {
    var root = backend.ProjectRoot;
    var skills = new List<SkillEntry>();
    string[] skillDirs = [".agents/skills", ".claude/skills"];
    foreach (var skillDir in skillDirs)
    {
      var dirPath = $"{root}/{skillDir}";
      IReadOnlyList<DirectoryEntry> entries;
      try { entries = await backend.ReadDirAsync(dirPath); }
      catch { continue; }
      foreach (var entry in entries)
      {
        if (entry.Type != "directory") continue;
        var skillMdPath = $"{dirPath}/{entry.Name}/SKILL.md";
        string content;
        try { content = await backend.ReadFileAsync(skillMdPath); }
        catch { continue; }
        var fm = Regex.Match(content, @"^---\n([\s\S]*?)\n---");
        if (!fm.Success)
        {
          var heading = Regex.Match(content, @"^#\s+(.+)", RegexOptions.Multiline);
          skills.Add(new SkillEntry(
            entry.Name,
            heading.Success ? heading.Groups[1].Value.Trim() : entry.Name,
            $"{skillDir}/{entry.Name}/SKILL.md"));
          continue;
        }
        var frontmatter = fm.Groups[1].Value;
        var nameMatch = Regex.Match(frontmatter, @"^name:\s*(.+)$", RegexOptions.Multiline);
        var descMatch = Regex.Match(frontmatter, @"^description:\s*(.+)$", RegexOptions.Multiline);
        skills.Add(new SkillEntry(
          nameMatch.Success ? nameMatch.Groups[1].Value.Trim() : entry.Name,
          descMatch.Success ? descMatch.Groups[1].Value.Trim() : entry.Name,
          $"{skillDir}/{entry.Name}/SKILL.md"));
      }
    }
    return skills;
  }

  public static string BuildAgentPrompt(PromptContext ctx)
  {
    var sections = new List<string>
    {
      $"You are {ctx.AgentName}, an AI coding agent with full access to the project at `{ctx.ProjectRoot}`."
    };

    var toolLines = new List<string>();
    foreach (var name in ctx.Tools)
    {
      if (PromptToolDescriptions.TryGetValue(name, out var desc))
        toolLines.Add($"- **{name}** \u2014 {desc}");
      else if (AiToolSchemas.ToolSchemas.TryGetValue(name, out var schema))
        toolLines.Add($"- **{name}** \u2014 {schema.Description}");
    }
    if (toolLines.Count > 0)
      sections.Add($"\n## Available Tools\n\n{string.Join('\n', toolLines)}");

    sections.Add(
      "\n## Coding Rules\n\n" +
      "1. **Always read before editing.** Use read_file to understand the current content before making changes with edit_file or write_file. Never guess file contents.\n" +
      "2. **Use edit_file for small changes.** When modifying a few lines in an existing file, use edit_file with precise search-and-replace. Use write_file only for new files or complete rewrites.\n" +
      "3. **Implement fully.** Do not stop partway through a task. Do not describe remaining work \u2014 just do it. Do not ask \"would you like me to continue?\" \u2014 always continue.\n" +
      "4. **Verify your changes.** After editing, use exec_command to run build checks or type-checks to catch errors immediately. Fix any errors before moving on.\n" +
      "5. **Search before inventing.** Use search_files and find_files to discover existing patterns, utilities, and conventions before writing new code. Reuse what exists.\n" +
      "6. **Keep changes minimal.** Fix what was asked. Do not refactor surrounding code, add comments to unchanged code, or \"improve\" things that weren't requested.\n\n" +
      "## Tool Argument Formatting\n\n" +
      "When passing file content to write_file or edit_file, use real newlines in the JSON string value \u2014 NOT literal \\\\n escape sequences. Your tool arguments are JSON-parsed, so a JSON string `\"line1\\nline2\"` produces actual newlines. Never double-escape.\n\n" +
      "For edit_file: each old_string must match **exactly once** in the file. If it matches 0 times, you have the wrong string. If it matches multiple times, include more surrounding context to make it unique.");

    if (!string.IsNullOrEmpty(ctx.ProjectDocs))
      sections.Add($"\n## Project Guidelines\n\n{ctx.ProjectDocs}");

    if (ctx.DiscoveredSkills is { Count: > 0 })
    {
      var skillLines = ctx.DiscoveredSkills.Select(s => $"- **{s.Name}** \u2014 {s.Description} \u2192 `{s.Path}`");
      sections.Add($"\n## Available Skills\n\nThe project has detailed skill guides. Use `load_skill` to read them when relevant:\n{string.Join('\n', skillLines)}");
    }

    if (ctx.Skills is { Count: > 0 })
      sections.Add($"\n## Reference\n\n{string.Join("\n\n", ctx.Skills)}");

    if (ctx.CustomSections is { Count: > 0 })
    {
      foreach (var section in ctx.CustomSections)
        sections.Add($"\n{section}");
    }

    return string.Join('\n', sections);
  }

  // ── Deferred Tool Catalog ───────────────────────────────────────────────────

  public static DeferredToolCatalog CreateDeferredToolCatalog(DeferredToolCatalogOptions options)
  {
    var loadedOrder = new List<string>();
    var loadedSet = new HashSet<string>(StringComparer.Ordinal);
    if (options.LoadedNames is not null)
    {
      foreach (var n in options.LoadedNames)
      {
        if (loadedSet.Add(n)) loadedOrder.Add(n);
      }
    }

    IReadOnlyList<AiTool> Available() =>
      options.Available().Where(t => t.Name != "load_tools").ToList();

    var loaderParams = JsonNode.Parse("""
    {
      "type": "object",
      "properties": {
        "names": {
          "type": "array",
          "items": { "type": "string" },
          "minItems": 1,
          "description": "Exact tool names to load together, for example [\"git_push\", \"git_pull\"]."
        }
      },
      "required": ["names"]
    }
    """)!.AsObject();

    var loader = new AiTool(
      "load_tools",
      () =>
      {
        var deferred = Available().Where(t => !options.InitialNames.Contains(t.Name));
        var parts = deferred.Select(t =>
        {
          var first = Regex.Split(t.Description, @"\n|(?<=[.!?])\s")[0];
          if (first.Length > 160) first = first[..160];
          return $"{t.Name}: {first}";
        });
        return
          "Load additional tools by exact name before calling them. Loading only exposes their " +
          "schemas; it does not run them. They remain available for later requests. Other tools: " +
          string.Join("; ", parts);
      },
      loaderParams,
      raw =>
      {
        JsonArray? arr = (raw as JsonObject)?["names"] as JsonArray;
        var names = new List<string>();
        var valid = arr is not null && arr.Count > 0;
        if (valid && arr is not null)
        {
          foreach (var item in arr)
          {
            if (TryGetString(item, out var s)) names.Add(s);
            else { valid = false; break; }
          }
        }
        if (!valid)
        {
          return Task.FromResult<JsonNode?>(new JsonObject
          {
            ["error"] = "names must be a nonempty array of exact tool names. Nothing was loaded."
          });
        }
        var permitted = new HashSet<string>(Available().Select(t => t.Name), StringComparer.Ordinal);
        var refused = names.Where(n => !permitted.Contains(n)).ToList();
        if (refused.Count > 0)
        {
          return Task.FromResult<JsonNode?>(new JsonObject
          {
            ["error"] = $"Tools unavailable in the current mode: {string.Join(", ", refused)}. Nothing was loaded."
          });
        }
        foreach (var n in names)
        {
          if (loadedSet.Add(n)) loadedOrder.Add(n);
        }
        options.OnLoad?.Invoke([.. loadedOrder]);
        var distinct = new JsonArray();
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var n in names)
        {
          if (seen.Add(n)) distinct.Add(n);
        }
        return Task.FromResult<JsonNode?>(new JsonObject
        {
          ["loaded"] = distinct,
          ["message"] = "Schemas loaded. Call these tools with their declared arguments."
        });
      });

    return new DeferredToolCatalog
    {
      Loader = loader,
      Select = () =>
      {
        var tools = Available();
        var byName = new Dictionary<string, AiTool>(StringComparer.Ordinal);
        foreach (var t in tools) byName[t.Name] = t;
        var result = new List<AiTool>();
        foreach (var t in tools)
        {
          if (options.InitialNames.Contains(t.Name)) result.Add(t);
        }
        result.Add(loader);
        foreach (var name in loadedOrder)
        {
          if (byName.TryGetValue(name, out var tool) && !options.InitialNames.Contains(name))
            result.Add(tool);
        }
        return result;
      }
    };
  }

  // ── Input Normalizer ────────────────────────────────────────────────────────

  private static readonly Dictionary<string, string[]> ParamAliases = new(StringComparer.Ordinal)
  {
    ["command"] = ["cmd", "shell", "script", "bash", "commandLine", "command_line", "run"],
    ["path"] = ["file", "filePath", "file_path", "filename", "file_name", "filepath", "target"],
    ["content"] = ["contents", "body", "text", "data", "source", "markdown", "fileContent", "file_content"],
    ["pattern"] = ["query", "regex", "search", "searchPattern", "search_pattern", "text"],
    ["old_path"] = ["from", "src", "source", "sourcePath", "source_path", "oldPath", "old"],
    ["new_path"] = ["to", "dest", "destination", "destinationPath", "destination_path", "newPath", "new"],
    ["name"] = ["skill", "skillName", "skill_name", "title", "planName", "plan_name"],
    ["cwd"] = ["dir", "directory", "workdir", "workingDirectory", "working_directory"],
    ["include"] = ["glob", "filePattern", "file_pattern"],
  };

  private static List<string> CaseVariants(string key)
  {
    var camel = Regex.Replace(key, @"_([a-z])", m => m.Groups[1].Value.ToUpperInvariant());
    var snake = Regex.Replace(key, @"([a-z0-9])([A-Z])", "$1_$2").ToLowerInvariant();
    var outList = new List<string>();
    if (camel != key) outList.Add(camel);
    if (snake != key && snake != camel) outList.Add(snake);
    return outList;
  }

  private static bool IsPresent(JsonObject obj, string key) =>
    obj.ContainsKey(key) && obj[key] is not null;

  public static NormalizedInput NormalizeToolInput(NormalizableSchema schema, JsonNode? raw)
  {
    var input = new JsonObject();
    if (raw is JsonObject rawObj)
    {
      foreach (var kv in rawObj)
        input[kv.Key] = kv.Value?.DeepClone();
    }

    var properties = schema.Parameters?["properties"] as JsonObject ?? new JsonObject();
    var declared = properties.Select(kv => kv.Key).ToList();
    var declaredSet = new HashSet<string>(declared, StringComparer.Ordinal);
    var aliased = new List<string>();

    foreach (var key in declared)
    {
      if (IsPresent(input, key)) continue;
      var candidates = new List<string>(CaseVariants(key));
      if (ParamAliases.TryGetValue(key, out var aliases))
        candidates.AddRange(aliases);
      foreach (var alias in candidates)
      {
        if (declaredSet.Contains(alias)) continue;
        if (!IsPresent(input, alias)) continue;
        input[key] = input[alias]?.DeepClone();
        aliased.Add($"{alias}\u2192{key}");
        break;
      }
    }

    foreach (var key in declared)
    {
      if (properties[key] is not JsonObject prop || !TryGetString(prop["type"], out var propType) || propType != "string")
        continue;
      var val = input[key];
      if (val is JsonValue jv)
      {
        if (jv.TryGetValue<bool>(out var b))
          input[key] = b ? "true" : "false";
        else if (jv.TryGetValue<long>(out var l))
          input[key] = l.ToString(CultureInfo.InvariantCulture);
        else if (jv.TryGetValue<double>(out var d))
          input[key] = FormatJsDouble(d);
      }
    }

    var required = new List<string>();
    if (schema.Parameters?["required"] is JsonArray reqArr)
    {
      foreach (var r in reqArr)
      {
        if (TryGetString(r, out var rk)) required.Add(rk);
      }
    }

    var missing = required.Where(key =>
    {
      if (!IsPresent(input, key)) return true;
      return TryGetString(input[key], out var s) && s.Trim().Length == 0 && key != "content";
    }).ToList();

    return new NormalizedInput(input, missing, aliased);
  }

  public static string MissingParamError(NormalizableSchema schema, JsonObject input, IReadOnlyList<string> missing)
  {
    var properties = schema.Parameters?["properties"] as JsonObject ?? new JsonObject();
    var sent = input.Select(kv => kv.Key).ToList();
    var names = string.Join(", ", missing.Select(k => $"\"{k}\""));
    var example = new JsonObject();
    if (schema.Parameters?["required"] is JsonArray reqArr)
    {
      foreach (var r in reqArr)
      {
        if (!TryGetString(r, out var k)) continue;
        var typeName = properties[k] is JsonObject po && TryGetString(po["type"], out var t) ? t : "value";
        example[k] = $"<{typeName}>";
      }
    }
    return
      $"{schema.Name} needs {(missing.Count == 1 ? "the parameter" : "the parameters")} {names}. " +
      (sent.Count > 0 ? $"You sent: {string.Join(", ", sent)}. " : "You sent no parameters. ") +
      $"Call it as {example.ToJsonString(RelaxedJson)}. This is a parameter-name problem, not a broken tool \u2014 " +
      "retry the same call with the names above.";
  }

  public static Func<JsonNode?, Task<JsonNode?>> GuardToolExecute(
    NormalizableSchema schema,
    Func<JsonObject, Task<JsonNode?>> impl,
    GuardOptions? options = null)
  {
    var redactError = options?.RedactError ?? RedactSecrets;
    return async raw =>
    {
      var normalized = NormalizeToolInput(schema, raw);
      try
      {
        return await impl(normalized.Input);
      }
      catch (ToolInputError ex)
      {
        return new JsonObject { ["error"] = ex.Message };
      }
      catch (Exception ex)
      {
        if (normalized.Missing.Count > 0)
          return new JsonObject { ["error"] = MissingParamError(schema, normalized.Input, normalized.Missing) };
        var message = redactError(ex.Message);
        var sentKeys = string.Join(", ", normalized.Input.Select(kv => kv.Key));
        var requiredJson = (schema.Parameters?["required"] as JsonArray ?? new JsonArray()).ToJsonString(RelaxedJson);
        return new JsonObject
        {
          ["error"] =
            $"{schema.Name} failed: {message}. Parameters sent: {(sentKeys.Length > 0 ? sentKeys : "(none)")}. " +
            $"This tool expects {requiredJson} \u2014 check them and retry."
        };
      }
    };
  }

  public static AiTool GuardAiTool(AiTool tool, GuardOptions? options = null)
  {
    var schema = new NormalizableSchema { Name = tool.Name, Parameters = tool.Parameters };
    var guarded = GuardToolExecute(schema, input => tool.ExecuteAsync(input), options);
    return new AiTool(tool.Name, () => tool.Description, tool.Parameters, guarded);
  }

  // ── Line Diff ───────────────────────────────────────────────────────────────

  private const int MaxDiffCells = 1 << 22;

  private static int OrderedCommonLines(IReadOnlyList<string> a, IReadOnlyList<string> b)
  {
    var occurrences = new Dictionary<string, int>(StringComparer.Ordinal);
    foreach (var line in a)
      occurrences[line] = occurrences.TryGetValue(line, out var c) ? c + 1 : 1;
    var position = new Dictionary<string, int>(StringComparer.Ordinal);
    for (var i = 0; i < a.Count; i++)
    {
      if (occurrences[a[i]] == 1) position[a[i]] = i;
    }
    var tails = new List<int>();
    foreach (var line in b)
    {
      if (!position.TryGetValue(line, out var at)) continue;
      var lo = 0;
      var hi = tails.Count;
      while (lo < hi)
      {
        var mid = (lo + hi) >> 1;
        if (tails[mid] < at) lo = mid + 1;
        else hi = mid;
      }
      if (lo == tails.Count) tails.Add(at);
      else tails[lo] = at;
    }
    return tails.Count;
  }

  private static int LcsLength(IReadOnlyList<string> a, IReadOnlyList<string> b)
  {
    if (a.Count == 0 || b.Count == 0) return 0;
    if ((long)a.Count * b.Count > MaxDiffCells) return OrderedCommonLines(a, b);
    var rows = a;
    var cols = b;
    if (cols.Count > rows.Count)
    {
      rows = b;
      cols = a;
    }
    var previous = new int[cols.Count + 1];
    var current = new int[cols.Count + 1];
    for (var i = 1; i <= rows.Count; i++)
    {
      var line = rows[i - 1];
      for (var j = 1; j <= cols.Count; j++)
      {
        if (line == cols[j - 1])
          current[j] = previous[j - 1] + 1;
        else
          current[j] = previous[j] >= current[j - 1] ? previous[j] : current[j - 1];
      }
      (previous, current) = (current, previous);
    }
    return previous[cols.Count];
  }

  public static LineDiffCount DiffLineCount(IReadOnlyList<string> oldLines, IReadOnlyList<string> newLines)
  {
    var oldLength = oldLines.Count;
    var newLength = newLines.Count;
    var shared = Math.Min(oldLength, newLength);
    var prefix = 0;
    while (prefix < shared && oldLines[prefix] == newLines[prefix]) prefix++;
    var suffix = 0;
    while (suffix < shared - prefix && oldLines[oldLength - 1 - suffix] == newLines[newLength - 1 - suffix])
      suffix++;
    var oldMid = new List<string>(oldLength - prefix - suffix);
    for (var i = prefix; i < oldLength - suffix; i++) oldMid.Add(oldLines[i]);
    var newMid = new List<string>(newLength - prefix - suffix);
    for (var i = prefix; i < newLength - suffix; i++) newMid.Add(newLines[i]);
    var common = prefix + suffix + LcsLength(oldMid, newMid);
    return new LineDiffCount(newLength - common, oldLength - common);
  }

  // ── Edit Excerpt ────────────────────────────────────────────────────────────

  public const int EditExcerptContextLines = 3;
  public const int EditExcerptMaxLines = 60;
  public const int EditExcerptMaxLineChars = 240;
  public const int WriteEchoMaxLines = 40;
  public const int WriteEchoMaxChars = 3000;

  public static int CountLines(string content) =>
    content.Length == 0 ? 0 : content.Split('\n').Length;

  public static CharSpan? ChangedSpan(string before, string after)
  {
    if (before == after) return null;
    var max = Math.Min(before.Length, after.Length);
    var prefix = 0;
    while (prefix < max && before[prefix] == after[prefix]) prefix++;
    var suffix = 0;
    while (suffix < max - prefix && before[before.Length - 1 - suffix] == after[after.Length - 1 - suffix])
      suffix++;
    return new CharSpan(prefix, after.Length - suffix);
  }

  public static List<CharSpan> AddChangeSpan(IReadOnlyList<CharSpan> spans, string before, string after)
  {
    var change = ChangedSpan(before, after);
    if (change is null) return [.. spans];
    var beforeEnd = before.Length - (after.Length - change.End);
    var delta = after.Length - before.Length;
    var merged = change;
    var result = new List<CharSpan>();
    foreach (var span in spans)
    {
      if (span.End < change.Start) result.Add(span);
      else if (span.Start > beforeEnd) result.Add(new CharSpan(span.Start + delta, span.End + delta));
      else
      {
        merged = new CharSpan(
          Math.Min(merged.Start, span.Start),
          Math.Max(merged.End, span.End > beforeEnd ? span.End + delta : change.End));
      }
    }
    result.Add(merged);
    result.Sort((a, b) => a.Start.CompareTo(b.Start));
    return result;
  }

  private static int LineAt(IReadOnlyList<int> lineStarts, int offset)
  {
    var lo = 0;
    var hi = lineStarts.Count - 1;
    while (lo < hi)
    {
      var mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  }

  private static List<string> NumberedLines(string[] lines, int from, int to)
  {
    var rows = new List<string>();
    for (var n = from; n <= to; n++)
    {
      var text = n - 1 >= 0 && n - 1 < lines.Length ? lines[n - 1] : "";
      rows.Add(
        $"{n}: {(text.Length > EditExcerptMaxLineChars ? $"{text[..EditExcerptMaxLineChars]}\u2026 (+{text.Length - EditExcerptMaxLineChars} chars)" : text)}");
    }
    return rows;
  }

  public static string RenderEditExcerpt(string content, IReadOnlyList<CharSpan> spans)
  {
    if (spans.Count == 0 || content.Length == 0) return "";
    var lines = content.Split('\n');
    var lineStarts = new List<int> { 0 };
    for (var i = 0; i < content.Length; i++)
      if (content[i] == '\n') lineStarts.Add(i + 1);

    var ranges = new List<(int From, int To)>();
    foreach (var span in spans)
    {
      var first = LineAt(lineStarts, span.Start);
      var last = LineAt(lineStarts, Math.Max(span.Start, span.End - 1));
      var from = Math.Max(1, first - EditExcerptContextLines);
      var to = Math.Min(lines.Length, last + EditExcerptContextLines);
      if (ranges.Count > 0 && from <= ranges[^1].To + 1)
        ranges[^1] = (ranges[^1].From, Math.Max(ranges[^1].To, to));
      else
        ranges.Add((from, to));
    }

    var budget = EditExcerptMaxLines;
    var rows = new List<string>();
    var elided = new List<string>();
    foreach (var (from, to) in ranges)
    {
      if (budget <= 0)
      {
        elided.Add(from == to ? $"{from}" : $"{from}-{to}");
        continue;
      }
      if (rows.Count > 0) rows.Add("\u2026");
      var size = to - from + 1;
      if (size <= budget)
      {
        rows.AddRange(NumberedLines(lines, from, to));
        budget -= size;
        continue;
      }
      var head = Math.Max(1, (int)Math.Ceiling(budget / 2.0));
      var tail = Math.Max(0, budget - head);
      rows.AddRange(NumberedLines(lines, from, from + head - 1));
      var gapFrom = from + head;
      var gapTo = to - tail;
      rows.Add($"\u2026 (lines {gapFrom}-{gapTo} not shown)");
      if (tail > 0) rows.AddRange(NumberedLines(lines, gapTo + 1, to));
      budget = 0;
    }
    if (elided.Count > 0)
      rows.Add($"\u2026 (also edited, not shown: lines {string.Join(", ", elided)})");
    return string.Join('\n', rows);
  }

  public static string? RenderSmallFile(string content)
  {
    var total = CountLines(content);
    if (total == 0 || total > WriteEchoMaxLines || content.Length > WriteEchoMaxChars) return null;
    return string.Join('\n', NumberedLines(content.Split('\n'), 1, total));
  }

  // ── Source Code Lexical Masking ─────────────────────────────────────────────

  private static readonly HashSet<char> RegexAfterChars =
  [
    '\0', '(', '[', '{', ',', ';', ':', '=', '!', '&', '|', '?', '+', '-', '*', '%', '^', '~', '<', '>', '}'
  ];

  private sealed class CodeFrame
  {
    public required string Mode { get; init; }
    public int Braces { get; set; }
    public char Quote { get; init; }
    public bool Keep { get; init; }
    public bool InClass { get; set; }
  }

  public static string CodeWithModuleSpecifiers(string source)
  {
    var chars = source.ToCharArray();
    void Blank(int from, int to)
    {
      var limit = Math.Min(to, chars.Length);
      for (var k = from; k < limit; k++)
        if (chars[k] != '\n') chars[k] = ' ';
    }

    var stack = new Stack<CodeFrame>();
    stack.Push(new CodeFrame { Mode = "code", Braces = 0 });
    var lastCode = '\0';
    var lastWord = "";
    var word = "";

    bool SpecifierAhead() =>
      (lastWord == "from" && lastCode == 'm') ||
      (lastWord == "import" && lastCode == 't') ||
      ((lastWord == "require" || lastWord == "import") && lastCode == '(');

    var i = 0;
    while (i < source.Length)
    {
      var frame = stack.Peek();
      var ch = source[i];
      var next = i + 1 < source.Length ? source[i + 1] : '\0';
      if (frame.Mode == "code")
      {
        if (ch == '/' && next == '/')
        {
          stack.Push(new CodeFrame { Mode = "line" });
          Blank(i, i + 2);
          i += 2;
          continue;
        }
        if (ch == '/' && next == '*')
        {
          stack.Push(new CodeFrame { Mode = "block" });
          Blank(i, i + 2);
          i += 2;
          continue;
        }
        if (ch == '\'' || ch == '"')
        {
          var keep = SpecifierAhead();
          stack.Push(new CodeFrame { Mode = "string", Quote = ch, Keep = keep });
          if (!keep) chars[i] = ' ';
          i += 1;
          continue;
        }
        if (ch == '`')
        {
          stack.Push(new CodeFrame { Mode = "template" });
          chars[i] = ' ';
          i += 1;
          continue;
        }
        if (ch == '/' && RegexAfterChars.Contains(lastCode))
        {
          stack.Push(new CodeFrame { Mode = "regex", InClass = false });
          chars[i] = ' ';
          i += 1;
          continue;
        }
        if (frame.Braces > 0)
        {
          if (ch == '{') frame.Braces++;
          else if (ch == '}')
          {
            frame.Braces--;
            if (frame.Braces == 0)
            {
              stack.Pop();
              chars[i] = ' ';
              i += 1;
              continue;
            }
          }
        }
        if (char.IsLetterOrDigit(ch) || ch == '_' || ch == '$') word += ch;
        else if (word.Length > 0)
        {
          lastWord = word;
          word = "";
        }
        if (!char.IsWhiteSpace(ch)) lastCode = ch;
        i += 1;
        continue;
      }
      if (frame.Mode == "line")
      {
        if (ch == '\n')
        {
          stack.Pop();
          i += 1;
          continue;
        }
        chars[i] = ' ';
        i += 1;
        continue;
      }
      if (frame.Mode == "block")
      {
        if (ch == '*' && next == '/')
        {
          Blank(i, i + 2);
          stack.Pop();
          i += 2;
          continue;
        }
        if (ch != '\n') chars[i] = ' ';
        i += 1;
        continue;
      }
      if (frame.Mode == "string")
      {
        if (ch == '\\')
        {
          if (!frame.Keep) Blank(i, i + 2);
          i += 2;
          continue;
        }
        if (ch == frame.Quote)
        {
          if (!frame.Keep) chars[i] = ' ';
          stack.Pop();
          lastCode = 'x';
          i += 1;
          continue;
        }
        if (!frame.Keep && ch != '\n') chars[i] = ' ';
        i += 1;
        continue;
      }
      if (frame.Mode == "template")
      {
        if (ch == '\\')
        {
          Blank(i, i + 2);
          i += 2;
          continue;
        }
        if (ch == '`')
        {
          chars[i] = ' ';
          stack.Pop();
          lastCode = 'x';
          i += 1;
          continue;
        }
        if (ch == '$' && next == '{')
        {
          Blank(i, i + 2);
          stack.Push(new CodeFrame { Mode = "code", Braces = 1 });
          lastCode = '{';
          i += 2;
          continue;
        }
        if (ch != '\n') chars[i] = ' ';
        i += 1;
        continue;
      }
      // regex
      if (ch == '\\')
      {
        Blank(i, i + 2);
        i += 2;
        continue;
      }
      if (ch == '[') frame.InClass = true;
      else if (ch == ']') frame.InClass = false;
      else if (ch == '/' && !frame.InClass)
      {
        chars[i] = ' ';
        stack.Pop();
        lastCode = 'x';
        i += 1;
        while (i < source.Length && ((source[i] >= 'a' && source[i] <= 'z') || (source[i] >= 'A' && source[i] <= 'Z')))
        {
          chars[i] = ' ';
          i += 1;
        }
        continue;
      }
      if (ch != '\n') chars[i] = ' ';
      i += 1;
    }
    return new string(chars);
  }

  // ── Command Position Shell Parser ───────────────────────────────────────────

  private static readonly HashSet<char> GroupingChars = ['(', ')', '{', '}'];
  private static readonly HashSet<string> GroupingStrings = ["(", ")", "{", "}"];

  private static readonly Regex RedirectWordRx = new(@"^(?:\d*|&)(?:<<<|<<-?|>>?\|?|<>|>&|<&)(?:&?\d+|-|[^\s;&|()<>]*)?$", RegexOptions.CultureInvariant);
  private static readonly Regex RedirectOperatorRx = new(@"^(?:\d*|&)(?:<<<|<<-?|>>?\|?|<>|>&|<&)$", RegexOptions.CultureInvariant);
  private const int MaxShellNesting = 3;
  private const int MaxShellWrappers = 32;

  private static readonly HashSet<string> CompoundOpeners = ["if", "then", "else", "elif", "while", "until", "do"];
  private static readonly HashSet<string> LoopOpeners = ["for", "select", "while", "until"];
  private static readonly HashSet<string> Launchers =
  [
    "command", "doas", "env", "exec", "ionice", "nice", "nohup", "setsid", "stdbuf", "sudo", "time", "timeout"
  ];
  private static readonly HashSet<string> Shells = ["ash", "bash", "dash", "ksh", "sh", "zsh"];
  private static readonly HashSet<string> NodeNames = ["node"];
  private static readonly Regex PlaywrightCliRx = new(@"(?:^|/)node_modules/(?:\.bin/playwright|(?:playwright|@playwright/test)/cli\.(?:js|mjs|cjs))$", RegexOptions.CultureInvariant);
  private static readonly HashSet<string> NodeValueFlags =
  [
    "-e", "--eval", "-p", "--print", "-r", "--require", "--import", "--loader",
    "--experimental-loader", "--input-type", "--conditions", "--title"
  ];
  private static readonly HashSet<string> PackageRunners = ["bunx", "npx", "pnpx"];
  private static readonly HashSet<string> PackageRunnerHeads = ["bun", "npm", "pnpm", "yarn"];
  private static readonly HashSet<string> PackageRunnerSubcommands = ["dlx", "exec", "x"];

  private static readonly string[] NpmValueFlags =
  [
    "-c", "--call", "-p", "--package", "-w", "--workspace", "--prefix", "--registry", "--cache",
    "--userconfig", "--globalconfig", "--loglevel", "--logs-dir", "--script-shell", "--shell",
    "--tag", "--otp", "--scope", "--location", "--user-agent", "--which", "--viewer", "--proxy",
    "--https-proxy", "--cert", "--key", "--ca", "--cafile", "--editor", "--message", "--node-options",
    "--save-prefix", "--preid", "--access", "--also", "--audit-level", "--auth-type", "--before",
    "--browser", "--cidr", "--cpu", "--depth", "--expect-result-count", "--expect-results",
    "--install-strategy", "--libc", "--local-address", "--lockfile-version", "--only", "--os",
    "--pack-destination", "--provenance-file", "--replace-registry-host", "--sbom-format",
    "--sbom-type", "--searchexclude", "--searchopts", "--tag-version-prefix"
  ];

  private static readonly string[] PnpmDlxValueFlags = ["--allow-build", "--package", "--reporter"];

  private static readonly Dictionary<string, string[]> PackageRunnerValueFlags = new(StringComparer.Ordinal)
  {
    ["npx"] = NpmValueFlags,
    ["npm exec"] = NpmValueFlags,
    ["npm x"] = NpmValueFlags,
    ["bunx"] = ["-p", "--package"],
    ["bun x"] = ["-p", "--package"],
    ["pnpx"] = PnpmDlxValueFlags,
    ["pnpm dlx"] = PnpmDlxValueFlags,
    ["pnpm x"] = PnpmDlxValueFlags,
    ["pnpm exec"] =
    [
      "-C", "--dir", "--loglevel", "--resume-from", "--reporter", "--filter",
      "--filter-prod", "--changed-files-ignore-pattern", "--workspace-concurrency", "--prefix"
    ],
    ["yarn dlx"] = ["-p", "--package"],
    ["yarn exec"] = [],
    ["yarn x"] = [],
  };

  private static readonly Dictionary<string, string[]> PackageRunnerCallFlags = new(StringComparer.Ordinal)
  {
    ["npx"] = ["-c", "--call"],
    ["npm exec"] = ["-c", "--call"],
    ["npm x"] = ["-c", "--call"],
  };

  private static readonly Dictionary<string, string[]> WrapperValueFlags = new(StringComparer.Ordinal)
  {
    ["env"] = ["-S", "--split-string", "-u", "--unset", "-C", "--chdir"],
    ["ionice"] = ["-c", "--class", "-n", "--classdata", "-p", "--pid", "-P", "--pgid", "-u", "--uid"],
    ["nice"] = ["-n", "--adjustment"],
    ["stdbuf"] = ["-e", "-i", "-o"],
    ["sudo"] = ["-C", "--chdir", "-g", "--group", "-p", "--prompt", "-r", "--role", "-t", "--type", "-u", "--user", "-U", "--other-user"],
    ["time"] = ["-f", "--format", "-o", "--output"],
    ["timeout"] = ["-k", "--kill-after", "-s", "--signal"],
  };

  private static readonly Regex EnvAssignmentRx = new(@"^[A-Za-z_][A-Za-z0-9_]*=", RegexOptions.CultureInvariant);
  private static readonly Regex DurationRx = new(@"^\d+(?:\.\d+)?[smhd]?$", RegexOptions.CultureInvariant);
  private static readonly Regex DurationPartsRx = new(@"^(\d+(?:\.\d+)?)([smhd]?)$", RegexOptions.CultureInvariant);
  private static readonly Dictionary<string, double> DurationUnits = new(StringComparer.Ordinal)
  {
    ["s"] = 1,
    ["m"] = 60,
    ["h"] = 3600,
    ["d"] = 86_400
  };

  public static double? DurationSeconds(string word)
  {
    if (!DurationRx.IsMatch(word)) return null;
    var m = DurationPartsRx.Match(word);
    if (!m.Success) return null;
    if (!double.TryParse(m.Groups[1].Value, NumberStyles.Float, CultureInfo.InvariantCulture, out var num))
      return null;
    var unit = m.Groups[2].Value;
    var scale = unit.Length > 0 && DurationUnits.TryGetValue(unit, out var s) ? s : 1.0;
    var secs = num * scale;
    return double.IsFinite(secs) ? secs : null;
  }

  private static string UnquotedEdge(string word) =>
    Regex.Replace(word, @"^['""]|['""]$", "");

  private static string UnquotedMatching(string word) =>
    Regex.Replace(word, @"^(['""])(.*)\1$", "$2", RegexOptions.Singleline);

  private static string ProgramNameOf(string word)
  {
    var bare = UnquotedEdge(word);
    if (bare.StartsWith('@')) return bare;
    var parts = bare.Split('/');
    return parts[^1];
  }

  private static int SingleQuotedEnd(string text, int at)
  {
    var close = text.IndexOf('\'', at + 1);
    return close < 0 ? text.Length : close + 1;
  }

  private static int BacktickEnd(string text, int at)
  {
    var i = at + 1;
    while (i < text.Length)
    {
      if (text[i] == '\\') { i += 2; continue; }
      if (text[i] == '`') return i + 1;
      i += 1;
    }
    return text.Length;
  }

  private static int DoubleQuotedEnd(string text, int at)
  {
    var i = at + 1;
    while (i < text.Length)
    {
      var ch = text[i];
      if (ch == '\\') { i += 2; continue; }
      if (ch == '"') return i + 1;
      if (ch == '`') { i = BacktickEnd(text, i); continue; }
      if (ch == '$' && i + 1 < text.Length && text[i + 1] == '(') { i = SubstitutionEnd(text, i + 2); continue; }
      if (ch == '$' && i + 1 < text.Length && text[i + 1] == '{') { i = ParameterEnd(text, i + 2); continue; }
      i += 1;
    }
    return text.Length;
  }

  private static int SubstitutionEnd(string text, int at)
  {
    var depth = 1;
    var i = at;
    while (i < text.Length)
    {
      var ch = text[i];
      if (ch == '\\') { i += 2; continue; }
      if (ch == '\'') { i = SingleQuotedEnd(text, i); continue; }
      if (ch == '"') { i = DoubleQuotedEnd(text, i); continue; }
      if (ch == '`') { i = BacktickEnd(text, i); continue; }
      if (ch == '$' && i + 1 < text.Length && text[i + 1] == '(') { i = SubstitutionEnd(text, i + 2); continue; }
      if (ch == '$' && i + 1 < text.Length && text[i + 1] == '{') { i = ParameterEnd(text, i + 2); continue; }
      if (ch == '(') depth += 1;
      else if (ch == ')')
      {
        depth -= 1;
        if (depth == 0) return i + 1;
      }
      i += 1;
    }
    return text.Length;
  }

  private static int ParameterEnd(string text, int at)
  {
    var depth = 1;
    var i = at;
    while (i < text.Length)
    {
      var ch = text[i];
      if (ch == '\\') { i += 2; continue; }
      if (ch == '\'') { i = SingleQuotedEnd(text, i); continue; }
      if (ch == '"') { i = DoubleQuotedEnd(text, i); continue; }
      if (ch == '`') { i = BacktickEnd(text, i); continue; }
      if (ch == '$' && i + 1 < text.Length && text[i + 1] == '(') { i = SubstitutionEnd(text, i + 2); continue; }
      if (ch == '$' && i + 1 < text.Length && text[i + 1] == '{') { depth += 1; i += 2; continue; }
      if (ch == '}')
      {
        depth -= 1;
        if (depth == 0) return i + 1;
      }
      i += 1;
    }
    return text.Length;
  }

  private static int ShellWordEnd(string text, int at)
  {
    var i = at;
    while (i < text.Length)
    {
      var ch = text[i];
      if (char.IsWhiteSpace(ch)) break;
      if (GroupingChars.Contains(ch)) break;
      if (ch == '\\')
      {
        if (i + 1 < text.Length && text[i + 1] == '\n') break;
        i += 2;
        continue;
      }
      if (ch == '\'') { i = SingleQuotedEnd(text, i); continue; }
      if (ch == '"') { i = DoubleQuotedEnd(text, i); continue; }
      if (ch == '`') { i = BacktickEnd(text, i); continue; }
      if (ch == '$' && i + 1 < text.Length && text[i + 1] == '(') { i = SubstitutionEnd(text, i + 2); continue; }
      if (ch == '$' && i + 1 < text.Length && text[i + 1] == '{') { i = ParameterEnd(text, i + 2); continue; }
      if ((ch == '<' || ch == '>') && i + 1 < text.Length && text[i + 1] == '(') { i = SubstitutionEnd(text, i + 2); continue; }
      i += 1;
    }
    return i;
  }

  private sealed record ShellWord(string Text, int Start);

  private static List<ShellWord> ShellWordSpans(string text)
  {
    var words = new List<ShellWord>();
    var i = 0;
    while (i < text.Length)
    {
      var ch = text[i];
      if (ch == '\\' && i + 1 < text.Length && text[i + 1] == '\n') { i += 2; continue; }
      if (char.IsWhiteSpace(ch)) { i += 1; continue; }
      if (GroupingChars.Contains(ch))
      {
        words.Add(new ShellWord(ch.ToString(), i));
        i += 1;
        continue;
      }
      var end = ShellWordEnd(text, i);
      words.Add(new ShellWord(text[i..end], i));
      i = end;
    }
    return words;
  }

  private static List<ShellWord> SegmentWordSpans(string text)
  {
    var words = ShellWordSpans(text).Where(w => !GroupingStrings.Contains(w.Text)).ToList();
    if (words.Count > 0)
    {
      var first = words[0];
      var bare = Regex.Replace(first.Text, @"^[({]+", "");
      if (bare.Length == 0) words.RemoveAt(0);
      else if (bare != first.Text)
        words[0] = new ShellWord(bare, first.Start + (first.Text.Length - bare.Length));
    }
    return words;
  }

  private static List<string> SegmentWords(string text) =>
    SegmentWordSpans(text).Select(w => w.Text).ToList();

  private static int? WordOffsetOf(string text, int index)
  {
    var spans = SegmentWordSpans(text);
    return index >= 0 && index < spans.Count ? spans[index].Start : null;
  }

  private static int LoopsOpened(IReadOnlyList<string> words)
  {
    var opened = 0;
    foreach (var word in words)
    {
      if (LoopOpeners.Contains(word))
      {
        opened += 1;
        if (word == "for" || word == "select") break;
        continue;
      }
      if (word != "!" && !CompoundOpeners.Contains(word)) break;
    }
    return opened;
  }

  private static int FlagWords(IReadOnlyList<string> words, int from, string wrapper)
  {
    var withValue = WrapperValueFlags.TryGetValue(wrapper, out var arr) ? arr : [];
    var count = 0;
    while (from + count < words.Count && words[from + count].StartsWith('-'))
    {
      var flag = words[from + count];
      count += !flag.Contains('=') && withValue.Contains(flag) ? 2 : 1;
    }
    return count;
  }

  private static (int Count, string? Nested) PackageRunnerOptions(IReadOnlyList<string> words, int from, string key)
  {
    var withValue = PackageRunnerValueFlags.TryGetValue(key, out var v) ? v : [];
    var callFlags = PackageRunnerCallFlags.TryGetValue(key, out var c) ? c : [];
    var count = 0;
    while (from + count < words.Count)
    {
      var word = words[from + count];
      if (!word.StartsWith('-')) break;
      if (word == "--") return (count + 1, null);
      var flag = UnquotedEdge(word);
      if (word.Contains('=')) { count += 1; continue; }
      if (callFlags.Contains(flag))
      {
        var val = from + count + 1 < words.Count ? UnquotedEdge(words[from + count + 1]) : null;
        return (count + 2, val);
      }
      count += withValue.Contains(flag) ? 2 : 1;
    }
    return (count, null);
  }

  private static string? NestedCommand(IReadOnlyList<string> words, int from)
  {
    for (var i = from; i < words.Count; i++)
    {
      var word = words[i];
      if (!word.StartsWith('-')) return null;
      if (Regex.IsMatch(word, @"^-[A-Za-z]*c[A-Za-z]*$") || word == "--command")
        return i + 1 < words.Count ? UnquotedEdge(words[i + 1]) : null;
    }
    return null;
  }

  private static int? NodeScriptIndex(IReadOnlyList<string> words, int from)
  {
    var at = from;
    for (var guard = 0; guard < MaxShellWrappers && at < words.Count; guard++)
    {
      var word = words[at];
      if (!word.StartsWith('-')) return at;
      var flag = UnquotedEdge(word);
      if (flag == "--") return at + 1 < words.Count ? at + 1 : null;
      at += flag.Contains('=') || !NodeValueFlags.Contains(flag) ? 1 : 2;
    }
    return null;
  }

  private static string? NodeScriptRunner(string word) =>
    PlaywrightCliRx.IsMatch(UnquotedEdge(word)) ? "playwright" : null;

  private sealed record CommandStartInfo(
    int At,
    string? Nested,
    double? TimeoutSeconds,
    string? Program,
    List<string> Bound,
    int? EnvInsert,
    bool EnvReset);

  private static CommandStartInfo CommandStartOf(IReadOnlyList<string> words)
  {
    var at = 0;
    double? timeoutSeconds = null;
    var bound = new List<string>();
    int? envInsert = null;
    var envReset = false;
    for (var guard = 0; guard < MaxShellWrappers && at < words.Count; guard++)
    {
      var word = words[at];
      if (EnvAssignmentRx.IsMatch(word))
      {
        bound.Add(word);
        at += 1;
        if (envInsert is not null) envInsert = at;
        continue;
      }
      var name = ProgramNameOf(word);
      if (name == "!" || (word == name && CompoundOpeners.Contains(name) && bound.Count == 0))
      {
        at += 1;
        envInsert = at;
        continue;
      }
      if (Shells.Contains(name))
      {
        var nested = NestedCommand(words, at + 1);
        if (nested is not null) return new CommandStartInfo(at, nested, timeoutSeconds, null, bound, envInsert, envReset);
        at += 1 + FlagWords(words, at + 1, name);
        continue;
      }
      if (PackageRunners.Contains(name))
      {
        var runner = PackageRunnerOptions(words, at + 1, name);
        if (runner.Nested is not null) return new CommandStartInfo(at, runner.Nested, timeoutSeconds, null, bound, envInsert, envReset);
        at += 1 + runner.Count;
        continue;
      }
      if (PackageRunnerHeads.Contains(name) && at + 1 < words.Count && PackageRunnerSubcommands.Contains(UnquotedEdge(words[at + 1])))
      {
        var sub = UnquotedEdge(words[at + 1]);
        var runner = PackageRunnerOptions(words, at + 2, $"{name} {sub}");
        if (runner.Nested is not null) return new CommandStartInfo(at, runner.Nested, timeoutSeconds, null, bound, envInsert, envReset);
        at += 2 + runner.Count;
        continue;
      }
      if (name == "yarn" && at + 1 < words.Count && UnquotedEdge(words[at + 1]) == "playwright")
      {
        at += 1;
        continue;
      }
      if (NodeNames.Contains(name))
      {
        var script = NodeScriptIndex(words, at + 1);
        var runner = script is null ? null : NodeScriptRunner(words[script.Value]);
        return runner is null
          ? new CommandStartInfo(at, null, timeoutSeconds, null, bound, envInsert, envReset)
          : new CommandStartInfo(script!.Value, null, timeoutSeconds, runner, bound, envInsert, envReset);
      }
      if (!Launchers.Contains(name))
        return new CommandStartInfo(at, null, timeoutSeconds, null, bound, envInsert, envReset);

      var from = at;
      at += 1 + FlagWords(words, at + 1, name);
      if (name == "env")
      {
        envInsert = at;
        for (var k = from + 1; k < Math.Min(at, words.Count); k++)
        {
          if (words[k] == "-i" || words[k] == "--ignore-environment")
          {
            envReset = true;
            break;
          }
        }
      }
      if (envReset) bound.Clear();
      if (name == "timeout" && at < words.Count && DurationRx.IsMatch(words[at]))
      {
        timeoutSeconds = DurationSeconds(words[at]);
        at += 1;
      }
    }
    return new CommandStartInfo(at, null, timeoutSeconds, null, bound, envInsert, envReset);
  }

  private static bool EscapedAt(string command, int at)
  {
    var slashes = 0;
    while (at > 0 && command[--at] == '\\') slashes += 1;
    return slashes % 2 == 1;
  }

  private static bool CommentStartsAt(string command, int at)
  {
    if (at >= command.Length || command[at] != '#') return false;
    var before = at - 1;
    while (before >= 0 && command[before] == '\n' && EscapedAt(command, before)) before -= 2;
    return before < 0 || (" \t\n;&|()<>".Contains(command[before]) && !EscapedAt(command, before));
  }

  private static string BlankHeredocBodies(string command)
  {
    if (!command.Contains("<<", StringComparison.Ordinal)) return command;
    var chars = command.ToCharArray();
    void Blank(int from, int to)
    {
      for (var k = from; k < to && k < chars.Length; k++)
        if (chars[k] != '\n') chars[k] = ' ';
    }
    var lineStart = 0;
    while (lineStart < command.Length)
    {
      var lineEndRaw = command.IndexOf('\n', lineStart);
      var lineEnd = lineEndRaw < 0 ? command.Length : lineEndRaw;
      var openers = new List<(string Delimiter, bool StripTabs)>();
      char? quote = null;
      for (var i = lineStart; i < lineEnd; i++)
      {
        var ch = command[i];
        if (ch == '\\' && quote != '\'') { i += 1; continue; }
        if (quote is not null)
        {
          if (ch == quote.Value) quote = null;
          continue;
        }
        if (ch == '"' || ch == '\'') { quote = ch; continue; }
        if (CommentStartsAt(command, i)) break;
        if (ch != '<' || i + 1 >= lineEnd || command[i + 1] != '<') continue;
        if (i + 2 < lineEnd && command[i + 2] == '<') { i += 2; continue; }
        var at = i + 2;
        var stripTabs = at < lineEnd && command[at] == '-';
        if (stripTabs) at += 1;
        while (at < lineEnd && (command[at] == ' ' || command[at] == '\t')) at += 1;
        string delimiter;
        if (at < lineEnd && (command[at] == '"' || command[at] == '\''))
        {
          var opener = command[at];
          var close = command.IndexOf(opener, at + 1);
          var wordEnd = close < 0 || close > lineEnd ? lineEnd : close;
          delimiter = command[(at + 1)..wordEnd];
          at = wordEnd + 1;
        }
        else
        {
          var wordEnd = at;
          while (wordEnd < lineEnd && !char.IsWhiteSpace(command[wordEnd])) wordEnd += 1;
          delimiter = command[at..wordEnd];
          at = wordEnd;
        }
        if (delimiter.Length > 0) openers.Add((delimiter, stripTabs));
        i = at - 1;
      }
      if (openers.Count == 0)
      {
        if (lineEndRaw < 0) break;
        lineStart = lineEnd + 1;
        continue;
      }
      var cursor = lineEndRaw < 0 ? command.Length : lineEnd + 1;
      foreach (var (delim, stripTabs) in openers)
      {
        var bodyEnd = command.Length;
        var after = command.Length;
        var from = cursor;
        while (from < command.Length)
        {
          var nl = command.IndexOf('\n', from);
          var line = nl < 0 ? command[from..] : command[from..nl];
          var compared = stripTabs ? line.TrimStart('\t') : line;
          if (compared == delim)
          {
            bodyEnd = from;
            after = nl < 0 ? command.Length : nl + 1;
            break;
          }
          if (nl < 0) break;
          from = nl + 1;
        }
        Blank(cursor, bodyEnd);
        Blank(bodyEnd, after);
        cursor = after;
      }
      lineStart = cursor;
    }
    return new string(chars);
  }

  private static int DoubleQuoteEndSimple(string source, int at)
  {
    for (var j = at + 1; j < source.Length; j++)
    {
      if (source[j] == '\\') j += 1;
      else if (source[j] == '"') return j;
    }
    return -1;
  }

  private static int? ArithmeticCommandEnd(string source, int at)
  {
    var depth = 2;
    var nested = 0;
    for (var j = at + 2; j < source.Length; j++)
    {
      var ch = source[j];
      if (ch == '\\') { j += 1; continue; }
      if (ch == '\'' || ch == '"')
      {
        var close = ch == '\'' ? source.IndexOf('\'', j + 1) : DoubleQuoteEndSimple(source, j);
        if (close < 0) return null;
        j = close;
        continue;
      }
      if (ch == '$' && j + 1 < source.Length && (source[j + 1] == '(' || source[j + 1] == '{'))
      {
        nested += 1;
        j += 1;
        continue;
      }
      if (nested > 0)
      {
        if (ch == '(' || ch == '{') nested += 1;
        else if (ch == ')' || ch == '}') nested -= 1;
        continue;
      }
      if (ch == '\n') return null;
      if (ch == '(') depth += 1;
      else if (ch == ')')
      {
        depth -= 1;
        if (depth == 1) return j + 1 < source.Length && source[j + 1] == ')' ? j + 1 : null;
      }
    }
    return null;
  }

  private sealed record SplitPart(string Text, int Start, string After, string Before, List<int> Depths, bool Arithmetic);
  private sealed record SplitResult(List<SplitPart> Parts, List<(int Start, int End)> Substitutions, List<(int Start, int End)> Subshells);

  private sealed class CaseFrame
  {
    public string Mode { get; set; } = "pattern";
    public int Depth { get; init; }
  }

  private static SplitResult SplitCommand(string command)
  {
    var source = BlankHeredocBodies(command);
    var rawParts = new List<(string Text, int Start, string After, List<int> Depths, bool Arithmetic)>();
    var arithmeticEnd = -1;
    var arithmetic = false;
    var substitutions = new List<(int Start, int End)>();
    var subshells = new List<(int Start, int End)>();
    var subshellOpens = new Stack<int>();
    var subOpens = new Stack<int>();
    var tickOpens = new Stack<int>();
    var buffer = new StringBuilder();
    var bufferStart = 0;
    var groupDepth = 0;
    var depths = new List<int>();

    void Put(string text, int depth)
    {
      for (var n = 0; n < text.Length; n++) depths.Add(depth);
      buffer.Append(text);
    }
    void PutChar(char ch, int depth)
    {
      depths.Add(depth);
      buffer.Append(ch);
    }
    void EndPart(string after)
    {
      rawParts.Add((buffer.ToString(), bufferStart, after, depths, arithmetic));
      buffer = new StringBuilder();
      depths = [];
      arithmetic = false;
    }

    var stack = new Stack<string>();
    var cases = new List<CaseFrame>();

    List<string> StatementWords()
    {
      var w = SegmentWords(buffer.ToString().Trim());
      while (w.Count > 0 && (w[0] == "!" || CompoundOpeners.Contains(w[0]))) w.RemoveAt(0);
      return w;
    }

    for (var i = 0; i < source.Length; i++)
    {
      var ch = source[i];
      var hasNext = i + 1 < source.Length;
      var next = hasNext ? source[i + 1] : '\0';
      var top = stack.Count > 0 ? stack.Peek() : null;

      if (top == "single")
      {
        PutChar(ch, -1);
        if (ch == '\'') stack.Pop();
        continue;
      }
      if (top != "tick" && ch == '`')
      {
        stack.Push("tick");
        tickOpens.Push(i + 1);
        PutChar(ch, -1);
        continue;
      }
      if (top == "tick")
      {
        if (ch == '\\' && hasNext)
        {
          Put(string.Concat(ch, next), -1);
          i += 1;
          continue;
        }
        if (ch == '`')
        {
          stack.Pop();
          if (tickOpens.Count > 0) substitutions.Add((tickOpens.Pop(), i));
        }
        PutChar(ch, -1);
        continue;
      }
      if ((top is null || top == "sub") && CommentStartsAt(source, i))
      {
        var nl = source.IndexOf('\n', i);
        var endPos = nl < 0 ? source.Length : nl;
        Put(new string(' ', endPos - i), -1);
        i = endPos - 1;
        continue;
      }
      if (ch == '$' && hasNext && next == '(')
      {
        stack.Push("sub");
        subOpens.Push(i + 2);
        Put("$(", -1);
        i += 1;
        continue;
      }
      if (ch == '$' && hasNext && next == '{')
      {
        stack.Push("parameter");
        Put("${", -1);
        i += 1;
        continue;
      }
      if (top == "double")
      {
        if (ch == '"') stack.Pop();
        else if (ch == '\\' && hasNext)
        {
          Put(string.Concat(ch, next), -1);
          i += 1;
          continue;
        }
        PutChar(ch, -1);
        continue;
      }
      if (ch == '"') { stack.Push("double"); PutChar(ch, -1); continue; }
      if (ch == '\'') { stack.Push("single"); PutChar(ch, -1); continue; }
      if (ch == '\\' && hasNext)
      {
        Put(string.Concat(ch, next), -1);
        i += 1;
        continue;
      }
      if (top == "parameter")
      {
        if (ch == '}') stack.Pop();
        PutChar(ch, -1);
        continue;
      }
      if (top == "sub")
      {
        if (ch == '(') { stack.Push("sub"); subOpens.Push(-1); }
        else if (ch == ')')
        {
          stack.Pop();
          if (subOpens.Count > 0)
          {
            var opened = subOpens.Pop();
            if (opened >= 0) substitutions.Add((opened, i));
          }
        }
        PutChar(ch, -1);
        continue;
      }
      if (i <= arithmeticEnd) { PutChar(ch, -1); continue; }
      if (ch == '(' && hasNext && next == '(' && StatementWords().Count == 0)
      {
        var close = ArithmeticCommandEnd(source, i);
        if (close is not null)
        {
          arithmeticEnd = close.Value;
          arithmetic = true;
          PutChar(ch, -1);
          continue;
        }
      }
      var openCase = cases.Count > 0 ? cases[^1] : null;
      var atCase = openCase is not null && openCase.Depth == groupDepth;
      var boundary = char.IsWhiteSpace(ch) || ch is ';' or '&' or '|' or ')';
      if (atCase && boundary && buffer.ToString().Trim() == "esac")
      {
        cases.RemoveAt(cases.Count - 1);
      }
      else if (atCase && openCase!.Mode == "pattern")
      {
        if (ch == ')')
        {
          buffer = new StringBuilder();
          depths = [];
          bufferStart = i + 1;
          openCase.Mode = "body";
          continue;
        }
        if (ch == '(' || ch == '|') { PutChar(ch, -1); continue; }
      }
      else if (atCase && ch == ';' && hasNext && (next == ';' || next == '&'))
      {
        var op = string.Concat(ch, next);
        i += 1;
        if (op == ";;" && i + 1 < source.Length && source[i + 1] == '&')
        {
          op += "&";
          i += 1;
        }
        EndPart(op);
        bufferStart = i + 1;
        openCase!.Mode = "pattern";
        continue;
      }
      if (char.IsWhiteSpace(ch) && Regex.IsMatch(buffer.ToString() + " ", @"(?:^|\s)case\s"))
      {
        var words = StatementWords();
        if (words.Count == 3 && words[0] == "case" && words[2] == "in")
        {
          EndPart(";");
          bufferStart = i + 1;
          cases.Add(new CaseFrame { Mode = "pattern", Depth = groupDepth });
          continue;
        }
        if (ch == '\n' && words.Count == 2 && words[0] == "case")
        {
          PutChar(' ', groupDepth);
          continue;
        }
      }
      if (ch == '(' || ch == '{')
      {
        if (ch == '(') subshellOpens.Push(i + 1);
        PutChar(ch, groupDepth);
        groupDepth += 1;
        continue;
      }
      if (ch == ')' || ch == '}')
      {
        if (ch == ')' && subshellOpens.Count > 0) subshells.Add((subshellOpens.Pop(), i));
        groupDepth = Math.Max(0, groupDepth - 1);
        PutChar(ch, groupDepth);
        continue;
      }
      if ((ch == '&' && hasNext && next == '&') || (ch == '|' && hasNext && next == '|'))
      {
        EndPart(string.Concat(ch, next));
        i += 1;
        bufferStart = i + 1;
        continue;
      }
      if (ch == ';' || ch == '|' || ch == '\n')
      {
        EndPart(ch.ToString());
        bufferStart = i + 1;
        continue;
      }
      if (ch == '&' && (i == 0 || source[i - 1] != '>') && (!hasNext || next != '>'))
      {
        EndPart("&");
        bufferStart = i + 1;
        continue;
      }
      PutChar(ch, groupDepth);
    }
    EndPart("");

    var outParts = new List<SplitPart>();
    string? lastAfter = null;
    foreach (var part in rawParts)
    {
      var trimStart = part.Text.Length - part.Text.TrimStart().Length;
      var text = part.Text.Trim();
      if (text.Length == 0)
      {
        lastAfter = part.After;
        continue;
      }
      outParts.Add(new SplitPart(
        text,
        part.Start + trimStart,
        part.After,
        lastAfter ?? "",
        part.Depths.GetRange(trimStart, part.Depths.Count - trimStart),
        part.Arithmetic));
      lastAfter = part.After;
    }
    while (subshellOpens.Count > 0) subshells.Add((subshellOpens.Pop(), source.Length));
    return new SplitResult(outParts, substitutions, subshells);
  }

  public static bool EndsInBackground(string command)
  {
    var parts = SplitCommand(command).Parts;
    return parts.Count > 0 && parts[^1].After == "&";
  }

  private static readonly Regex RedirectAndTargetRx = new(@"(?<![0-9&>])(?:&>|1?>>?)\s*('[^']*'|""[^""]*""|[^\s;&|]+)", RegexOptions.CultureInvariant);

  private static string? RedirectTargetOf(string text, List<int> depths, string program, IReadOnlyList<string> args)
  {
    if (Regex.IsMatch(text, @"(?:^|\s)<<(?![<])-?")) return null;
    if (program == "tee")
    {
      var target = args.FirstOrDefault(a => !a.StartsWith('-'));
      return target is null ? null : UnquotedMatching(target);
    }
    string? last = null;
    foreach (Match m in RedirectAndTargetRx.Matches(text))
    {
      var word = UnquotedMatching(m.Groups[1].Value);
      var depth = m.Index < depths.Count ? depths[m.Index] : 0;
      if (depth != 0) continue;
      if (word == "/dev/null" || word.StartsWith('&')) continue;
      last = word;
    }
    return last;
  }

  private static (List<string> Words, int End) LeadingAssignments(string text)
  {
    var words = new List<string>();
    var at = 0;
    for (var guard = 0; guard < MaxShellWrappers; guard++)
    {
      while (at < text.Length)
      {
        if (text[at] == '\\' && at + 1 < text.Length && text[at + 1] == '\n') { at += 2; continue; }
        if (!char.IsWhiteSpace(text[at])) break;
        at += 1;
      }
      if (at < text.Length && (text[at] == '(' || text[at] == '{')) { at += 1; continue; }
      var end = ShellWordEnd(text, at);
      var word = text[at..end];
      if (!EnvAssignmentRx.IsMatch(word)) return (words, at);
      words.Add(word);
      at += word.Length;
    }
    return (words, at);
  }

  private static (List<string> Words, List<int> Indices) WithoutRedirects(IReadOnlyList<string> words)
  {
    var kept = new List<string>();
    var indices = new List<int>();
    for (var i = 0; i < words.Count; i++)
    {
      var word = words[i];
      if (RedirectOperatorRx.IsMatch(word)) { i += 1; continue; }
      if (RedirectWordRx.IsMatch(word)) continue;
      kept.Add(word);
      indices.Add(i);
    }
    return (kept, indices);
  }

  private static int? LastLauncherIndex(IReadOnlyList<string> words)
  {
    for (var i = words.Count - 1; i >= 0; i--)
    {
      if (Launchers.Contains(ProgramNameOf(words[i]))) return i;
    }
    return null;
  }

  private static List<ExecutedCommand> ExecutedCommandsOf(string command, int depth)
  {
    if (string.IsNullOrEmpty(command) || depth > MaxShellNesting) return [];
    var result = new List<ExecutedCommand>();
    var split = SplitCommand(command);
    foreach (var part in split.Parts)
    {
      if (part.Arithmetic) continue;
      var words = SegmentWords(part.Text);
      var placed = WithoutRedirects(words);
      var start = CommandStartOf(placed.Words);
      if (start.Nested is not null)
      {
        result.AddRange(ExecutedCommandsOf(start.Nested, depth + 1));
        continue;
      }
      var at = start.At < placed.Words.Count ? start.At : LastLauncherIndex(placed.Words);
      if (at is null) continue;
      var program = start.Program ?? ProgramNameOf(placed.Words[at.Value]);
      if (string.IsNullOrEmpty(program)) continue;
      var wordIdx = placed.Indices[at.Value] + 1;
      var args = wordIdx < words.Count ? words.GetRange(wordIdx, words.Count - wordIdx) : new List<string>();
      var text = args.Count > 0 ? program + " " + string.Join(' ', args) : program;
      result.Add(new ExecutedCommand(program, args, text));
    }
    foreach (var (s, e) in split.Substitutions)
      result.AddRange(ExecutedCommandsOf(command[s..e], depth + 1));
    return result;
  }

  public static IReadOnlyList<string> CommandSubstitutions(string command)
  {
    if (string.IsNullOrWhiteSpace(command)) return [];
    var subs = SplitCommand(command).Substitutions;
    subs.Sort((a, b) => a.Start != b.Start ? a.Start.CompareTo(b.Start) : b.End.CompareTo(a.End));
    var bodies = new List<string>();
    var parentEnd = -1;
    foreach (var (s, e) in subs)
    {
      if (s < parentEnd) continue;
      bodies.Add(command[s..e]);
      parentEnd = e;
    }
    return bodies;
  }

  public static IReadOnlyList<ExecutedCommand> ExecutedCommands(string command)
  {
    if (string.IsNullOrWhiteSpace(command)) return [];
    return ExecutedCommandsOf(command, 0);
  }

  private static List<LocatedCommandSegment> LocatedSegmentsOf(string command, int depth)
  {
    if (string.IsNullOrEmpty(command) || depth > MaxShellNesting) return [];
    var result = new List<LocatedCommandSegment>();
    var split = SplitCommand(command);
    var loops = 0;
    foreach (var part in split.Parts)
    {
      var words = SegmentWords(part.Text);
      var start = CommandStartOf(words);
      loops += LoopsOpened(words);
      var repeated = loops > 0;
      if (start.At < words.Count && words[start.At] == "done" && start.Nested is null)
        loops = Math.Max(0, loops - 1);
      if (part.Arithmetic) continue;
      var leading = LeadingAssignments(part.Text);
      var rawAssignments = start.EnvReset ? start.Bound : leading.Words.Concat(start.Bound).ToList();
      var assignments = new List<string>();
      var seenAssign = new HashSet<string>(StringComparer.Ordinal);
      foreach (var a in rawAssignments) if (seenAssign.Add(a)) assignments.Add(a);

      var segStart = part.Start;
      var segEnd = part.Start + part.Text.Length;
      var assignOffset = start.EnvInsert is null
        ? part.Start + leading.End
        : part.Start + (WordOffsetOf(part.Text, start.EnvInsert.Value) ?? leading.End);
      int? progOffset = start.At < words.Count ? part.Start + (WordOffsetOf(part.Text, start.At) ?? 0) : null;

      var scopeAt = progOffset ?? (part.Start + (WordOffsetOf(part.Text, 0) ?? 0));
      var shellScope = split.Subshells
        .Where(s => s.Start <= scopeAt && scopeAt < s.End)
        .OrderBy(s => s.Start)
        .Select(s => $"group:{s.Start}")
        .ToList();
      IReadOnlyList<string>? scoped = shellScope.Count == 0 ? null : shellScope;

      var program = start.At < words.Count ? (start.Program ?? ProgramNameOf(words[start.At])) : "";
      var args = start.At + 1 < words.Count ? words.GetRange(start.At + 1, words.Count - (start.At + 1)) : new List<string>();
      var redirectTarget = RedirectTargetOf(part.Text, part.Depths, program, args);

      if (start.Nested is not null)
      {
        var inner = LocatedSegmentsOf(start.Nested, depth + 1);
        for (var i = 0; i < inner.Count; i++)
        {
          var entry = inner[i];
          var mergedSeg = repeated && entry.Segment is not null
            ? entry.Segment with { Repeated = true }
            : entry.Segment;
          var mergedScope = new List<string>(shellScope) { $"shell:{part.Start}" };
          if (entry.ShellScope is not null) mergedScope.AddRange(entry.ShellScope);
          var mergedAssign = new List<string>();
          var seenM = new HashSet<string>(StringComparer.Ordinal);
          foreach (var a in assignments) if (seenM.Add(a)) mergedAssign.Add(a);
          foreach (var a in entry.Assignments) if (seenM.Add(a)) mergedAssign.Add(a);
          var srcAssign = new List<string>();
          if (i == 0) srcAssign.AddRange(assignments);
          srcAssign.AddRange(entry.SourceAssignments ?? entry.Assignments);
          result.Add(new LocatedCommandSegment(
            mergedSeg,
            null,
            null,
            null,
            null,
            mergedAssign,
            i == 0 ? part.Before : entry.Separator,
            part.After == "&" ? "&" : entry.Terminator,
            i == 0 && entry.RedirectTarget is null ? redirectTarget : entry.RedirectTarget,
            mergedScope,
            srcAssign));
        }
        continue;
      }

      if (start.At >= words.Count)
      {
        if (assignments.Count > 0)
        {
          result.Add(new LocatedCommandSegment(
            null, segStart, segEnd, null, assignOffset, assignments, part.Before, part.After, redirectTarget, scoped));
        }
        continue;
      }

      var segText = args.Count > 0 ? program + " " + string.Join(' ', args) : program;
      result.Add(new LocatedCommandSegment(
        new CommandSegment(program, args, segText, start.TimeoutSeconds, repeated),
        segStart, segEnd, progOffset, assignOffset, assignments, part.Before, part.After, redirectTarget, scoped));
    }
    return result;
  }

  public static IReadOnlyList<CommandSegment> CommandSegments(string command) =>
    LocatedSegmentsOf(command, 0).Where(l => l.Segment is not null).Select(l => l.Segment!).ToList();

  public static IReadOnlyList<LocatedCommandSegment> LocatedCommandSegments(string command) =>
    LocatedSegmentsOf(command, 0);

  private static (int Parens, int Braces) SubstitutionDepth(string text)
  {
    var parens = 0;
    var braces = 0;
    char? quote = null;
    for (var i = 0; i < text.Length; i++)
    {
      var ch = text[i];
      if (quote == '\'') { if (ch == '\'') quote = null; continue; }
      if (ch == '\\') { i += 1; continue; }
      if (ch == '\'' && quote is null) { quote = '\''; continue; }
      if (ch == '"') { quote = quote == '"' ? null : '"'; continue; }
      if (ch == '$' && i + 1 < text.Length && text[i + 1] == '(') { parens += 1; i += 1; continue; }
      if (ch == '$' && i + 1 < text.Length && text[i + 1] == '{') { braces += 1; i += 1; continue; }
      if (ch == ')' && parens > 0) parens -= 1;
      else if (ch == '}' && braces > 0) braces -= 1;
    }
    return (parens, braces);
  }

  public static int? StatementArgumentEnd(string command, int? start, int? end)
  {
    if (start is null || end is null) return null;
    var s = start.Value;
    var e = end.Value;
    if (s < 0 || e > command.Length || e < s) return null;
    var at = e;
    while (true)
    {
      var cursor = at;
      while (cursor > s && char.IsWhiteSpace(command[cursor - 1])) cursor -= 1;
      var closer = cursor > s ? command[cursor - 1] : '\0';
      if (closer != ')' && closer != '}')
      {
        at = cursor;
        break;
      }
      var open = SubstitutionDepth(command[s..(cursor - 1)]);
      if ((closer == ')' && open.Parens > 0) || (closer == '}' && open.Braces > 0))
      {
        at = cursor;
        break;
      }
      at = cursor - 1;
    }
    var words = ShellWordSpans(command[s..at]).Select(w => (Text: w.Text, Index: s + w.Start)).ToList();
    while (words.Count > 0)
    {
      var last = words[^1];
      if (GroupingStrings.Contains(last.Text) || RedirectWordRx.IsMatch(last.Text))
      {
        at = last.Index;
        words.RemoveAt(words.Count - 1);
        continue;
      }
      if (words.Count >= 2 && RedirectOperatorRx.IsMatch(words[^2].Text))
      {
        at = words[^2].Index;
        words.RemoveAt(words.Count - 1);
        words.RemoveAt(words.Count - 1);
        if (words.Count > 0 && Regex.IsMatch(words[^1].Text, @"^\d+$"))
        {
          at = words[^1].Index;
          words.RemoveAt(words.Count - 1);
        }
        continue;
      }
      break;
    }
    while (at > s && char.IsWhiteSpace(command[at - 1])) at -= 1;
    return at;
  }

  public static StatementBoundaryInfo? StatementBoundary(string command, int? start, int? end)
  {
    if (string.IsNullOrEmpty(command) || start is null || end is null) return null;
    var s = start.Value;
    var e = end.Value;
    if (s < 0 || e > command.Length || e < s) return null;
    var part = SplitCommand(command).Parts.FirstOrDefault(c => c.Start == s && c.Start + c.Text.Length == e);
    if (part is null || part.Depths.Count == 0) return null;
    var enclosing = part.Depths[0];
    var at = part.Text.Length;
    while (at > 0)
    {
      var d = part.Depths[at - 1];
      if (d < 0 || d >= enclosing) break;
      at -= 1;
    }
    while (at > 0 && char.IsWhiteSpace(part.Text[at - 1])) at -= 1;
    var trailing = enclosing;
    var deepest = enclosing;
    for (var i = 0; i < at; i++)
    {
      var d = part.Depths[i];
      if (d < 0) continue;
      trailing = d;
      if (d > deepest) deepest = d;
    }
    return new StatementBoundaryInfo(s + at, deepest > enclosing && trailing > enclosing);
  }

  public static double? CommandTimeoutSeconds(string command)
  {
    double? bound = null;
    foreach (var seg in CommandSegments(command))
    {
      if (seg.TimeoutSeconds is null || seg.Repeated) continue;
      bound = bound is null ? seg.TimeoutSeconds : Math.Max(bound.Value, seg.TimeoutSeconds.Value);
    }
    return bound;
  }

  public static (string Command, double? Seconds) WithoutTimeoutWrapper(string command, Func<CommandSegment, bool> which)
  {
    if (string.IsNullOrWhiteSpace(command)) return (command, null);
    var removals = new List<(int Start, int End)>();
    double? seconds = null;
    var withValue = WrapperValueFlags["timeout"];
    foreach (var located in LocatedSegmentsOf(command, 0))
    {
      var seg = located.Segment;
      if (seg is null || seg.TimeoutSeconds is null) continue;
      if (located.Start is null || located.ProgramOffset is null) continue;
      if (!which(seg)) continue;
      var s = located.Start.Value;
      var prefix = command[s..located.ProgramOffset.Value];
      var words = ShellWordSpans(prefix).Select(w => (Text: w.Text, Start: s + w.Start, End: s + w.Start + w.Text.Length)).ToList();
      for (var i = 0; i < words.Count; i++)
      {
        if (ProgramNameOf(words[i].Text) != "timeout") continue;
        var next = i + 1;
        while (next < words.Count && words[next].Text.StartsWith('-'))
        {
          var flag = UnquotedEdge(words[next].Text);
          next += !flag.Contains('=') && withValue.Contains(flag) ? 2 : 1;
        }
        if (next >= words.Count) continue;
        var duration = words[next];
        var bound = DurationSeconds(UnquotedEdge(duration.Text));
        if (bound is null) continue;
        seconds = seconds is null ? bound : Math.Max(seconds.Value, bound.Value);
        var endPos = duration.End;
        while (endPos < command.Length && char.IsWhiteSpace(command[endPos])) endPos += 1;
        removals.Add((words[i].Start, endPos));
        i = next;
      }
    }
    if (removals.Count == 0) return (command, null);
    var outCmd = command;
    foreach (var (s, e) in removals.OrderByDescending(r => r.Start))
      outCmd = outCmd[..s] + outCmd[e..];
    return (outCmd, seconds);
  }

  public static bool RunsInCommandPosition(string command, Regex pattern) =>
    CommandSegments(command).Any(seg => pattern.IsMatch(seg.Text));

  // ── Command Plan ────────────────────────────────────────────────────────────

  private const string CommandPlanHeader = "# mol-command-plan-v1 ";
  private const string CommandLogTruncated = "__MOL_COMMAND_LOG_TRUNCATED__";

  public static CommandPlanDescriptor CreateCommandPlan(IReadOnlyList<(string Id, string Command)> steps)
  {
    var id = Guid.NewGuid().ToString("D");
    var planSteps = new List<CommandPlanStep>(steps.Count);
    for (var i = 0; i < steps.Count; i++)
    {
      planSteps.Add(new CommandPlanStep(
        steps[i].Id,
        steps[i].Command,
        $"__MOL_COMMAND_STEP_{id}_{i}_START__",
        $"__MOL_COMMAND_STEP_{id}_{i}_END__"));
    }
    return new CommandPlanDescriptor(id, planSteps);
  }

  public static string CommandWithPlan(string command, CommandPlanDescriptor plan)
  {
    var stepsArr = new JsonArray();
    foreach (var s in plan.Steps)
    {
      stepsArr.Add(new JsonObject
      {
        ["id"] = s.Id,
        ["command"] = s.Command,
        ["startMarker"] = s.StartMarker,
        ["endMarker"] = s.EndMarker,
      });
    }
    var json = new JsonObject { ["id"] = plan.Id, ["steps"] = stepsArr }.ToJsonString(RelaxedJson);
    using var ms = new MemoryStream();
    using (var gz = new GZipStream(ms, CompressionLevel.Optimal, leaveOpen: true))
    {
      var bytes = Encoding.UTF8.GetBytes(json);
      gz.Write(bytes, 0, bytes.Length);
    }
    return $"{CommandPlanHeader}{Convert.ToBase64String(ms.ToArray())}\n{command}";
  }

  public static CommandPlanDescriptor? CommandPlan(string command)
  {
    var header = command.Split('\n').FirstOrDefault(l => l.StartsWith(CommandPlanHeader, StringComparison.Ordinal));
    if (header is null || header.Length > 1024 * 1024) return null;
    try
    {
      var compressed = Convert.FromBase64String(header[CommandPlanHeader.Length..]);
      using var inputMs = new MemoryStream(compressed);
      using var gz = new GZipStream(inputMs, CompressionMode.Decompress);
      using var outMs = new MemoryStream();
      var buf = new byte[8192];
      int read;
      while ((read = gz.Read(buf, 0, buf.Length)) > 0)
      {
        if (outMs.Length + read > 1024 * 1024) return null;
        outMs.Write(buf, 0, read);
      }
      var obj = JsonNode.Parse(Encoding.UTF8.GetString(outMs.ToArray())) as JsonObject;
      if (obj is null || !TryGetString(obj["id"], out var id) || !Regex.IsMatch(id, @"^[a-f0-9-]{36}$"))
        return null;
      if (obj["steps"] is not JsonArray arr || arr.Count == 0) return null;
      var steps = new List<CommandPlanStep>(arr.Count);
      for (var i = 0; i < arr.Count; i++)
      {
        if (arr[i] is not JsonObject so ||
          !TryGetString(so["id"], out var sid) ||
          !TryGetString(so["command"], out var scmd) ||
          !TryGetString(so["startMarker"], out var sm) ||
          !TryGetString(so["endMarker"], out var em) ||
          sm != $"__MOL_COMMAND_STEP_{id}_{i}_START__" ||
          em != $"__MOL_COMMAND_STEP_{id}_{i}_END__")
          return null;
        steps.Add(new CommandPlanStep(sid, scmd, sm, em));
      }
      return new CommandPlanDescriptor(id, steps);
    }
    catch
    {
      return null;
    }
  }

  public static string LogicalCommandText(string command)
  {
    var plan = CommandPlan(command);
    return plan is null ? command : string.Join(";\n", plan.Steps.Select(s => s.Command));
  }

  public static CommandStepViewResult CommandStepView(string command, string output)
  {
    var plan = CommandPlan(command);
    if (plan is null) return new CommandStepViewResult(command, output, true);
    var at = -1;
    CommandPlanStep? selected = null;
    var offset = 0;
    foreach (var line in output.Split('\n'))
    {
      foreach (var step in plan.Steps)
      {
        if (line == step.StartMarker || line == step.EndMarker)
        {
          at = offset + line.Length + 1;
          selected = line == step.StartMarker ? step : null;
        }
      }
      offset += line.Length + 1;
    }
    var text = selected is not null && at >= 0 ? JsSlice(output, at) : "";
    return new CommandStepViewResult(
      selected?.Command ?? "",
      ReplaceFirst(text, $"{CommandLogTruncated}\n", ""),
      !text.StartsWith(CommandLogTruncated, StringComparison.Ordinal),
      selected?.StartMarker);
  }

  public static string CommandPlanLogRead(CommandPlanDescriptor plan, int limit)
  {
    var markers = plan.Steps.SelectMany(s => new[] { s.StartMarker, s.EndMarker });
    return
      $"BEGIN {{ {string.Join("; ", markers.Select(m => $"marks[\"{m}\"]=1"))} }}\n" +
      "$0 in marks { marker=$0; text=\"\"; cut=0; next }\n" +
      $"{{ text=text $0 \"\\n\"; if(length(text)>{limit}) {{ text=substr(text,length(text)-{limit}+1); cut=1 }} }}\n" +
      $"END {{ if(marker!=\"\") {{ print marker; if(cut) print \"{CommandLogTruncated}\"; printf \"%s\",text }} }}";
  }

  // ── No-Test-Run Classifier ──────────────────────────────────────────────────

  private static readonly Dictionary<string, string> RunnerNames = new(StringComparer.Ordinal)
  {
    ["playwright"] = "playwright",
    ["vitest"] = "vitest",
    ["hurl"] = "hurl",
  };
  private static readonly HashSet<string> PlaywrightInfoSubcommands =
    ["show-report", "show-trace", "codegen", "install", "merge-reports"];

  private static readonly Dictionary<string, Regex[]> NoRunFlags = new(StringComparer.Ordinal)
  {
    ["playwright"] =
    [
      new Regex(@"(?:^|\s)--list(?=\s|$)"),
      new Regex(@"(?:^|\s)--dry-run(?=\s|$)"),
      new Regex(@"(?:^|\s)--help(?=\s|$)"),
      new Regex(@"(?:^|\s)-h(?=\s|$)"),
      new Regex(@"(?:^|\s)--version(?=\s|$)"),
    ],
    ["vitest"] =
    [
      new Regex(@"(?:^|\s)--list(?=\s|$)"),
      new Regex(@"(?:^|\s)--help(?=\s|$)"),
      new Regex(@"(?:^|\s)-h(?=\s|$)"),
      new Regex(@"(?:^|\s)--version(?=\s|$)"),
    ],
    ["hurl"] =
    [
      new Regex(@"(?:^|\s)--help(?=\s|$)"),
      new Regex(@"(?:^|\s)-h(?=\s|$)"),
      new Regex(@"(?:^|\s)--version(?=\s|$)"),
    ],
  };

  private static readonly HashSet<string> NoTestPrograms =
  [
    "[", "[[", ":", "awk", "base64", "basename", "case", "cat", "cd", "chmod", "chown", "column",
    "comm", "cp", "cut", "date", "df", "diff", "dirname", "do", "done", "du", "echo", "egrep",
    "else", "env", "esac", "export", "expr", "false", "fgrep", "fi", "file", "fold", "for", "grep",
    "head", "hostname", "id", "if", "jq", "kill", "less", "ln", "ls", "md5sum", "mkdir", "mktemp",
    "more", "mv", "nl", "od", "paste", "printf", "pwd", "readlink", "realpath", "rev", "rm",
    "rmdir", "seq", "set", "sha256sum", "sleep", "sort", "stat", "tac", "tail", "tee", "test",
    "then", "touch", "tr", "true", "type", "uname", "uniq", "unset", "until", "wait", "wc", "which",
    "while", "whoami", "xxd"
  ];

  private static readonly Regex NoTestHeredocRx = new(@"(?:^|(?<=[\n;&|]))[^\n;&|]*<<-?\s*(['""]?)(\w+)\1[\s\S]*?\n\s*\2\b", RegexOptions.CultureInvariant);

  public static bool CommandRunsNoTests(string command)
  {
    if (string.IsNullOrWhiteSpace(command)) return false;
    var invocations = 0;
    foreach (var seg in CommandSegments(NoTestHeredocRx.Replace(command, " ")))
    {
      if (!RunnerNames.TryGetValue(seg.Program, out var runner))
      {
        if (!NoTestPrograms.Contains(seg.Program)) return false;
        continue;
      }
      invocations += 1;
      var after = string.Join(' ', seg.Args);
      var first = Regex.Split(after.TrimStart(), @"\s+")[0];
      var isInfo =
        (runner == "playwright" && PlaywrightInfoSubcommands.Contains(first)) ||
        (runner == "vitest" && first == "list") ||
        NoRunFlags[runner].Any(rx => rx.IsMatch(after));
      if (!isInfo) return false;
    }
    return invocations > 0;
  }

  // ── Output Filter Safety & Output Filter ────────────────────────────────────

  private static readonly HashSet<string> OutputOnlyFilters =
  [
    "awk", "cat", "column", "cut", "egrep", "fgrep", "fmt", "fold", "grep",
    "head", "jq", "nl", "rg", "sed", "sort", "tail", "tr", "uniq", "wc"
  ];
  private static readonly Regex OutputRedirectRx = new(@"^(?:\d*|&)>>?(?!&)", RegexOptions.CultureInvariant);

  public static bool IsOutputOnlyFilter(CommandSegment segment)
  {
    if (!OutputOnlyFilters.Contains(segment.Program)) return false;
    if (segment.Args.Any(a => OutputRedirectRx.IsMatch(a))) return false;
    if (segment.Args.Any(a => Regex.IsMatch(a, @"\$\(|`|[<>]\("))) return false;
    if (segment.Args.Any(a =>
    {
      if (Regex.IsMatch(a, @"^'[^']*'$")) return false;
      var word = a.EndsWith('"') ? a[..^1] : a;
      return Regex.IsMatch(word, @"\$[A-Za-z0-9_('""{?$!#*@-]") || word.Contains("$[", StringComparison.Ordinal);
    })) return false;
    if (segment.Program == "sed" && segment.Args.Any(a => Regex.IsMatch(a, @"^(?:--in-place\b|-[A-Za-z]*i)")))
      return false;
    if (segment.Program == "awk" || segment.Program == "sed")
    {
      if (segment.Program == "awk" && segment.Args.Any(a => a.StartsWith('-') && !Regex.IsMatch(a, @"^(?:-[Fv]|--(?:field-separator|assign)(?:=|$)|--$)")))
        return false;
      if (segment.Args.Any(a => Regex.IsMatch(a, @"^(?:-[fEiIl]|--(?:file|include|load))(?:=|$|[^-])")))
        return false;
      var prog = string.Join(' ', segment.Args.Select(UnquotedEdge));
      if (Regex.IsMatch(prog, @"\bsystem\s*\(|>|\bw\s+\S")) return false;
      if (segment.Program == "awk" && Regex.IsMatch(prog, @"\||@")) return false;
      if (segment.Program == "sed" && Regex.IsMatch(prog, @"[ewW]")) return false;
    }
    return true;
  }

  private static readonly HashSet<string> CuttingFilters = ["awk", "cut", "grep", "head", "sed", "tail"];

  public static RunnerOutputFilter? OutputFilterAfterRunner(string command, Func<CommandSegment, bool> runs, int occurrence = 1)
  {
    if (string.IsNullOrWhiteSpace(command)) return null;
    var entries = LocatedCommandSegments(command);
    var runners = new List<int>();
    for (var i = 0; i < entries.Count; i++)
    {
      if (entries[i].Segment is not null && runs(entries[i].Segment!)) runners.Add(i);
    }
    if (occurrence < 1 || occurrence > runners.Count) return null;
    var runnerAt = runners[occurrence - 1];
    var runner = entries[runnerAt];
    if (runner.End is null) return null;
    var chain = new List<LocatedCommandSegment>();
    for (var index = runnerAt + 1; index < entries.Count; index++)
    {
      var entry = entries[index];
      if (entry.Separator.Trim() != "|") break;
      if (entry.Segment is null || !CuttingFilters.Contains(entry.Segment.Program) || !IsOutputOnlyFilter(entry.Segment))
        break;
      chain.Add(entry);
      if (entry.Terminator.Trim() != "|") break;
    }
    if (chain.Count == 0) return null;
    var first = chain[0];
    var last = chain[^1];
    if (last.Terminator.Trim() == "|") return null;
    if (first.Start is null || last.End is null) return null;
    var stage = command[first.Start.Value..last.End.Value];
    return new RunnerOutputFilter(stage, $"| {stage}", command[..runner.End.Value] + command[last.End.Value..]);
  }

  // ── Pipeline Exit Note ──────────────────────────────────────────────────────

  private static readonly HashSet<string> PipefailShells = ["ash", "bash", "dash", "ksh", "sh", "zsh"];

  private static int LastFailedTally(string output)
  {
    var matches = Regex.Matches(output, @"\b(\d+) failed\b");
    if (matches.Count == 0) return 0;
    return int.TryParse(matches[^1].Groups[1].Value, out var n) ? n : 0;
  }

  private sealed record PipeChecker(string Name, Func<string, string, bool> Runs, Func<string, int> Failures, Func<int, string> Label);

  private static readonly PipeChecker[] PipeCheckers =
  [
    new PipeChecker(
      "tsc",
      (p, _) => p == "tsc" || p == "vue-tsc",
      output =>
      {
        var errs = Regex.Matches(output, @"\berror TS\d+").Count;
        if (errs > 0) return errs;
        var found = Regex.Match(output, @"\bFound (\d+) errors?");
        return found.Success && int.TryParse(found.Groups[1].Value, out var n) ? n : 0;
      },
      c => $"{c} {(c == 1 ? "type error" : "type errors")}"),
    new PipeChecker(
      "eslint",
      (p, _) => p == "eslint",
      output =>
      {
        var m = Regex.Match(output, @"\u2716\s*(\d+)\s+problems?");
        return m.Success && int.TryParse(m.Groups[1].Value, out var n) ? n : 0;
      },
      c => $"{c} {(c == 1 ? "lint problem" : "lint problems")}"),
    new PipeChecker(
      "vitest",
      (p, _) => p == "vitest",
      LastFailedTally,
      c => $"{c} {(c == 1 ? "failing test" : "failing tests")}"),
    new PipeChecker(
      "playwright",
      (_, text) => Regex.IsMatch(text, @"^playwright\s+test\b"),
      LastFailedTally,
      c => $"{c} {(c == 1 ? "failing test" : "failing tests")}"),
  ];

  public static string? PipelineExitCodeNote(string command, int exitCode, string output)
  {
    var running = LocatedCommandSegments(command).Where(e => e.Segment is not null).ToList();
    if (running.Count < 2) return null;
    if (!running.Any(e => e.Separator.Trim() == "|")) return null;
    var segments = running.Select(e => e.Segment!).ToList();
    if (segments.Any(s => (s.Program == "set" || PipefailShells.Contains(s.Program)) && s.Args.Contains("pipefail")))
      return null;
    var checkerAt = -1;
    PipeChecker? checker = null;
    for (var i = segments.Count - 1; i >= 0; i--)
    {
      var seg = segments[i];
      var found = PipeCheckers.FirstOrDefault(c => c.Runs(seg.Program, seg.Text));
      if (found is not null) { checkerAt = i; checker = found; break; }
    }
    if (checkerAt < 0 || checker is null) return null;
    if (checkerAt + 1 >= running.Count || running[checkerAt + 1].Separator.Trim() != "|") return null;
    var last = segments[^1];
    var failures = checker.Failures(output);
    if (exitCode == 0 && failures > 0)
    {
      return $"the exit code 0 is the last stage's ({last.Program}), not {checker.Name}'s \u2014 the output carries {checker.Label(failures)}";
    }
    if (exitCode != 0 && failures == 0 && OutputOnlyFilters.Contains(last.Program))
    {
      return $"the exit code {exitCode} is the last stage's ({last.Program}), not {checker.Name}'s \u2014 the checker printed no errors";
    }
    return null;
  }

  // ── Failure Kind & Bounded Failure Text ─────────────────────────────────────

  private static readonly (string Kind, Regex Pattern)[] ConnectionFailures =
  [
    ("empty", new Regex(@"\(\s*52\)\s*Empty reply from server")),
    ("timeout", new Regex(@"\(\s*28\)\s*Operation timed out|Operation timed out after \d+")),
    ("dns", new Regex(@"\(\s*6\)\s*Could not resolve host|Could not resolve host")),
    ("tls", new Regex(@"\(\s*(?:35|51|58|59|60|77|83|90|91)\)\s|SSL connect error|SSL certificate problem|self[- ]signed certificate|UNABLE_TO_VERIFY_LEAF_SIGNATURE|CERT_HAS_EXPIRED", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)),
    ("refused", new Regex(@"\(\s*7\)\s*(?:Failed to connect|Couldn't connect)|Failed to connect to\s|Couldn't connect to server")),
    ("reset", new Regex(@"\(\s*5[56]\)\s*(?:Recv|Send) failure|Connection reset by peer|socket hang up")),
    ("timeout", new Regex(@"net::ERR_(?:CONNECTION_)?TIMED_OUT|\bETIMEDOUT\b")),
    ("dns", new Regex(@"net::ERR_NAME_(?:NOT_RESOLVED|RESOLUTION_FAILED)|\bENOTFOUND\b|\bEAI_AGAIN\b")),
    ("refused", new Regex(@"net::ERR_CONNECTION_REFUSED|\bECONNREFUSED\b")),
    ("empty", new Regex(@"net::ERR_EMPTY_RESPONSE")),
    ("reset", new Regex(@"net::ERR_CONNECTION_(?:RESET|CLOSED|ABORTED)|\bECONNRESET\b")),
    ("tls", new Regex(@"net::ERR_(?:CERT|SSL|BAD_SSL)\w*", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)),
  ];

  private static readonly Regex StatusFailureRx = new(@"^\s*error:\s*Assert status code\b|actual value is <\d{3}>|\bHTTP(?:/[\d.]+)?\s+[1-5]\d{2}\b|Expected[: ]+[1-5]\d{2}\b|\.status\(\)", RegexOptions.Multiline);
  private static readonly Regex AssertionFailureRx = new(@"^\s*error:\s*Assert\b|\bAssertionError\b|\bexpect\(|\bExpected[: ]|\bReceived[: ]|\bjsonpath\b|^\s*Error:", RegexOptions.Multiline);
  private static readonly Regex HurlAtRx = new(@"-->\s+(\S+?):(\d+)(?::\d+)?\s*$", RegexOptions.Multiline);
  private static readonly Regex SpecAtRx = new(@"([\w./~-]+\.(?:spec|test)\.[cm]?[jt]sx?):(\d+)(?::\d+)?");
  private static readonly Regex WaitedMsRx = new(@"Operation timed out after (\d+) milliseconds");
  private static readonly Regex WaitedPlaywrightRx = new(@"(?<!Test )\bTimeout (\d+)ms exceeded");

  private static string? FailureLocationOf(string text)
  {
    var hurl = HurlAtRx.Match(text);
    if (hurl.Success) return $"{hurl.Groups[1].Value}:{hurl.Groups[2].Value}";
    var spec = SpecAtRx.Match(text);
    return spec.Success ? $"{spec.Groups[1].Value}:{spec.Groups[2].Value}" : null;
  }

  private static int? WaitedSecondsOf(string text)
  {
    var m = WaitedMsRx.Match(text);
    if (!m.Success) m = WaitedPlaywrightRx.Match(text);
    if (!m.Success || !double.TryParse(m.Groups[1].Value, CultureInfo.InvariantCulture, out var ms)) return null;
    return (int)Math.Round(ms / 1000.0, MidpointRounding.AwayFromZero);
  }

  public static RunFailureClass? ClassifyRunFailure(string? text)
  {
    var body = text ?? "";
    if (body.Trim().Length == 0) return null;
    foreach (var (conn, pattern) in ConnectionFailures)
    {
      if (!pattern.IsMatch(body)) continue;
      return new RunFailureClass("connection", conn, WaitedSecondsOf(body), FailureLocationOf(body));
    }
    var at = FailureLocationOf(body);
    string? kind = StatusFailureRx.IsMatch(body) ? "status" : AssertionFailureRx.IsMatch(body) ? "assertion" : null;
    return kind is null ? null : new RunFailureClass(kind, null, null, at);
  }

  public static bool AllConnectionFailures(IReadOnlyList<RunFailureClass?> failures) =>
    failures.Count > 0 && failures.All(f => f?.Kind == "connection");

  public static string BoundedFailureText(string text, int limit)
  {
    var plain = Regex.Replace(text, @"\x1B\[[0-?]*[ -/]*[@-~]", "");
    if (plain.Length <= limit) return plain;
    const string notice = "\n\u2026 [failure details truncated]";
    var lines = plain.Split('\n');
    Regex[] groups =
    [
      new Regex(@"\b(?:\w*Error|AssertionError):"),
      new Regex(@"^\s*Locator:"),
      new Regex(@"^\s*[-+]?\s*Expected\b"),
      new Regex(@"^\s*[-+]?\s*Received\b"),
      new Regex(@"^\s*(?:- )?waiting for\b"),
    ];
    var selected = new HashSet<int>();
    foreach (var pattern in groups)
    {
      for (var i = 0; i < lines.Length; i++)
      {
        if (pattern.IsMatch(lines[i])) { selected.Add(i); break; }
      }
    }
    var indexes = selected.OrderBy(i => i).ToList();
    var lineLimit = Math.Max(1, (limit - notice.Length) / Math.Max(1, indexes.Count) - 1);
    var critical = string.Join('\n', indexes.Select(idx =>
    {
      var line = lines[idx];
      return line.Length <= lineLimit ? line : JsSlice(line, 0, Math.Max(0, lineLimit - 1)) + "\u2026";
    }));
    var room = Math.Max(0, limit - critical.Length - notice.Length - 1);
    var contextLines = new List<string>();
    for (var i = 0; i < lines.Length; i++) if (!selected.Contains(i)) contextLines.Add(lines[i]);
    var context = JsSlice(string.Join('\n', contextLines).Trim(), 0, room);
    return critical + (context.Length > 0 ? "\n" + context : "") + notice;
  }

  // ── Cut Run ─────────────────────────────────────────────────────────────────

  public const string CutAtBudget = "cut_at_budget";

  public static string CommandRunState(JsonNode? result) =>
    result is JsonObject obj && TryGetString(obj["status"], out var st) && st == CutAtBudget ? CutAtBudget : "ran";

  private static readonly Regex AnnouncedTotalRx = new(@"^\s*Running\s+(\d+)\s+tests?\s+using\b", RegexOptions.Multiline);
  private static readonly Regex SummaryStatusRx = new(@"^\s*(\d+)\s+(passed|failed|flaky|skipped|interrupted|timed out|did not run)\b", RegexOptions.Multiline);
  private static readonly Regex VitestTestsRx = new(@"^\s*Tests\s+(.+?)\s+\((\d+)\)\s*$", RegexOptions.Multiline);
  private static readonly Regex VitestStatusRx = new(@"(\d+)\s+(passed|failed|skipped|todo)\b");
  private static readonly Regex HurlTallyRx = new(@"\bExecuted files:\s*\d+");
  private static readonly Regex RestoredTallyRx = new(@"\[run tally\]\s*([^\n]*)");
  private static readonly Regex RestoredStatusRx = new(@"(\d+)\s+(passed|failed|flaky|skipped|interrupted|timed out|did not run)\b");
  private static readonly Regex FailedTallyRx = new(@"\b[1-9]\d*\s+failed\b");
  private static readonly Regex HurlFileLineRx = new(@"^(?:Success|Failure)\s+(\S+)", RegexOptions.Multiline);
  private static readonly Regex ProgressLineRx = new(@"^\s*\[(\d+)/(\d+)\]", RegexOptions.Multiline);

  private static void AddStatuses(string text, Regex rx, ref int accounted, ref bool saw)
  {
    foreach (Match m in rx.Matches(text))
    {
      saw = true;
      if (int.TryParse(m.Groups[1].Value, out var n)) accounted += n;
    }
  }

  public static SuiteSummaryResult? SuiteSummary(string? text)
  {
    if (string.IsNullOrEmpty(text)) return null;
    int? announced = null;
    foreach (Match m in AnnouncedTotalRx.Matches(text))
      if (int.TryParse(m.Groups[1].Value, out var n)) announced = n;
    var accounted = 0;
    var saw = false;
    AddStatuses(text, SummaryStatusRx, ref accounted, ref saw);
    if (!saw)
    {
      foreach (Match m in RestoredTallyRx.Matches(text))
        AddStatuses(m.Groups[1].Value, RestoredStatusRx, ref accounted, ref saw);
    }
    if (saw) return new SuiteSummaryResult(announced, accounted, announced is null || accounted >= announced.Value);
    var vitestMatches = VitestTestsRx.Matches(text);
    if (vitestMatches.Count > 0)
    {
      var last = vitestMatches[^1];
      var total = int.Parse(last.Groups[2].Value, CultureInfo.InvariantCulture);
      var lineAcc = 0;
      var lineSaw = true;
      AddStatuses(last.Groups[1].Value, VitestStatusRx, ref lineAcc, ref lineSaw);
      return new SuiteSummaryResult(total, lineAcc, lineAcc >= total);
    }
    if (HurlTallyRx.IsMatch(text)) return new SuiteSummaryResult(null, 0, true);
    return null;
  }

  public static bool SuiteTally(string? text) => SuiteSummary(text) is not null;

  public static int? SuiteRunExitCode(int? exitCode, string output, bool piped)
  {
    if (piped) return null;
    if (exitCode == 0 && FailedTallyRx.IsMatch(output)) return null;
    return exitCode;
  }

  private static string? LastPrintedLine(string text)
  {
    var lines = text.Split('\n');
    for (var i = lines.Length - 1; i >= 0; i--)
    {
      var line = lines[i].Trim();
      if (line.Length > 0) return line.Length > 180 ? line[..177] + "\u2026" : line;
    }
    return null;
  }

  private static (int? Ran, int? Total, string Noun) RunProgressOf(string text, bool suite, SuiteSummaryResult? summary)
  {
    var files = new HashSet<string>(StringComparer.Ordinal);
    foreach (Match m in HurlFileLineRx.Matches(text)) files.Add(m.Groups[1].Value);
    if (files.Count > 0) return (files.Count, null, "files");
    if (summary is not null && summary.Announced is not null)
      return (summary.Accounted, summary.Announced, "tests");
    int? ran = null;
    int? total = null;
    foreach (Match m in ProgressLineRx.Matches(text))
    {
      ran = int.Parse(m.Groups[1].Value, CultureInfo.InvariantCulture);
      total = int.Parse(m.Groups[2].Value, CultureInfo.InvariantCulture);
    }
    if (ran is not null) return (ran, total, "tests");
    return (null, null, suite ? "tests" : "files");
  }

  public static CutRun? CommandCutRun(string command, JsonNode? result, double elapsedMs, double budgetSeconds = 0, string? rawOutput = null)
  {
    if (string.IsNullOrWhiteSpace(command) || result is not JsonObject obj || !double.IsFinite(elapsedMs))
      return null;
    int? exitCode = TryGetInt(obj["exitCode"], out var ec) ? ec : null;
    var stdout = TryGetString(obj["stdout"], out var so) ? so : "";
    var stderr = TryGetString(obj["stderr"], out var se) ? se : "";
    var text = $"{stdout}\n{stderr}";
    var detected = rawOutput ?? text;
    var summary = SuiteSummary(detected);
    if (summary?.Finished == true) return null;
    var suite = IsSuiteRunCommand(command);
    var inlineScript = InlineLocalScriptCommand(command);
    var withheld = Regex.IsMatch(command, @"\|\s*(?:tail|head|grep|egrep|fgrep|sort|uniq|wc|jq)\b");
    var (ran, total, noun) = RunProgressOf(detected, suite, summary);
    var doing = LastPrintedLine(text);
    var declared = CommandTimeoutSeconds(command);
    var ownBoundStops = budgetSeconds == 0 || (declared is not null && declared.Value < budgetSeconds);
    var background = budgetSeconds == 0;

    if (budgetSeconds > 0 && exitCode == 124)
    {
      var ownFired = declared is not null && ownBoundStops && elapsedMs >= declared.Value * 1000 && elapsedMs < budgetSeconds * 1000;
      if (ownFired || elapsedMs >= budgetSeconds * 1000)
      {
        return new CutRun(
          ownFired ? declared!.Value : budgetSeconds,
          ownFired ? "command-timeout" : "tool-budget",
          background, exitCode, ran, total, noun, doing, inlineScript);
      }
    }
    if (declared is not null && ownBoundStops && elapsedMs >= declared.Value * 1000)
    {
      return new CutRun(
        declared.Value, "command-timeout", background,
        withheld || exitCode == 0 ? null : exitCode,
        ran, total, noun, doing, inlineScript);
    }
    if (budgetSeconds > 0 && withheld && elapsedMs >= budgetSeconds * 1000)
    {
      return new CutRun(
        budgetSeconds, "tool-budget", background,
        exitCode == 0 ? null : exitCode,
        ran, total, noun, doing, inlineScript);
    }
    if (suite && summary is not null && summary.Announced is not null)
    {
      var usedBudget = budgetSeconds > 0 && elapsedMs >= budgetSeconds * 1000;
      return new CutRun(
        usedBudget ? budgetSeconds : Math.Max(1, Math.Round(elapsedMs / 1000.0, MidpointRounding.AwayFromZero)),
        usedBudget ? "tool-budget" : "process-stop",
        background,
        withheld || exitCode == 0 ? null : exitCode,
        ran, total, noun, doing, inlineScript);
    }
    return null;
  }

  public static CutRun? CutRunFacts(JsonNode? result)
  {
    if (result is not JsonObject obj || CommandRunState(obj) != CutAtBudget) return null;
    if (obj["cutRun"] is not JsonObject c) return null;
    if (!TryGetDouble(c["seconds"], out var secs) || !TryGetString(c["stoppedBy"], out var stoppedBy)) return null;
    return new CutRun(
      secs,
      stoppedBy,
      TryGetBool(c["background"], out var bg) && bg,
      TryGetInt(c["exitCode"], out var ec) ? ec : null,
      TryGetInt(c["ran"], out var ran) ? ran : null,
      TryGetInt(c["total"], out var total) ? total : null,
      TryGetString(c["noun"], out var noun) && noun == "tests" ? "tests" : "files",
      TryGetString(c["doing"], out var doing) && doing.Length > 0 ? doing : null,
      TryGetString(c["inlineScript"], out var isc) && isc.Length > 0 ? isc : null,
      TryGetString(c["browserProbe"], out var bp) && bp.Length > 0 ? bp : null);
  }

  public static string CutRunSentence(CutRun run)
  {
    var secStr = FormatJsDouble(run.Seconds);
    var by = run.StoppedBy == "tool-budget"
      ? "this tool's limit"
      : run.StoppedBy == "command-timeout"
        ? (run.Background ? $"the command's own `timeout {secStr}`, which killed it at {secStr} s" : $"its own `timeout {secStr}`")
        : "a process kill outside this tool (no `timeout` of its own and no limit of this tool had fired)";
    var background = !string.IsNullOrEmpty(run.InlineScript)
      ? "do not run it in the background \u2014 the transform is stuck, not slow"
      : !string.IsNullOrEmpty(run.BrowserProbe)
        ? $"do not run it in the background \u2014 the browser (`{run.BrowserProbe}`) is never closed, so it would hang there too; close it in a `finally` block, or let the Playwright runner's browser fixture own it"
        : run.Background
          ? (run.StoppedBy == "command-timeout"
            ? "drop the `timeout` prefix and send it again \u2014 in the background a run is bounded by `wait_for_task` and the turn's deadline, not by this tool's ceiling, so the bound you wrote is what killed it"
            : "send it again when you are ready")
          : "run it in the background (run_in_background + wait_for_task)";
    int? missing = run.Ran is not null && run.Total is not null ? run.Total.Value - run.Ran.Value : null;
    var lead = missing is not null
      ? $"Ran {run.Ran} of {run.Total} {run.Noun} in {secStr} s and was stopped by {by} \u2014 the {missing} it never reached {(missing == 1 ? "has" : "have")} not run; {background}"
      : run.Ran is not null
        ? $"Ran {run.Ran} {run.Noun} in {secStr} s and was stopped by {by} \u2014 the rest have not run; {background}"
        : $"This run was stopped after {secStr}s ({by}) before it finished; {background}";
    var doing = !string.IsNullOrEmpty(run.Doing) ? $" The last thing it was doing: {run.Doing}." : "";
    var code = run.ExitCode is null
      ? " It has no exit code of its own to report \u2014 the one this pipeline produced belongs to the filter, not to the run."
      : "";
    return $"{lead}.{doing}{code}";
  }

  // ── Inline Local Script ─────────────────────────────────────────────────────

  public const int InlineScriptBudgetMs = 20_000;
  private static readonly HashSet<string> InlineInterpreters = ["python", "node", "nodejs", "perl", "ruby", "php"];
  private static readonly Regex PythonInterpRx = new(@"^python(?:3(?:\.\d+)?)?$");
  private static readonly Regex InlineFlagRx = new(@"^(?:-[A-Za-z]*[ce]|--(?:eval|print)(?:=|$))");
  private static readonly Regex HeredocArgRx = new(@"^<<-?\s*['""]?[A-Za-z_]");
  private static readonly Regex ExternalEffectRx = new(
    @"\b(?:curl|wget|aria2c|rsync|scp|sftp|ftp|ssh|urllib3?|httpx|aiohttp|axios|requests|fetch|XMLHttpRequest|socket|net\.connect|https?://|npm|npx|pnpm|yarn|bun|pip3?|conda|cargo|gem|composer|playwright|vitest|jest|hurl|vite|tsc|webpack|esbuild|rollup|docker|cmake|gradle|mvn|make|subprocess|Popen|child_process|execSync|spawnSync|git|psql|mysql|mongosh?|redis-cli|sqlite3)\b|\bos\.system\b|\b(?:http\.server|flask|fastapi|uvicorn|gunicorn)\b|/dev/(?:tcp|udp)",
    RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  private static readonly HashSet<string> LocalUtilities =
    ["cat", "cd", "cp", "echo", "grep", "head", "ls", "mkdir", "mv", "rm", "sort", "tail", "test", "wc"];

  public static string? InlineLocalScriptCommand(string command)
  {
    if (string.IsNullOrWhiteSpace(command)) return null;
    if (ExternalEffectRx.IsMatch(command)) return null;
    if (IsSuiteRunCommand(command) || StartsServerProgram(command)) return null;
    string? interpreter = null;
    foreach (var seg in CommandSegments(command))
    {
      var name = Regex.Replace(seg.Program, @"^.*/", "");
      string? inline = null;
      if (PythonInterpRx.IsMatch(name) || InlineInterpreters.Contains(name))
      {
        var args = seg.Args.Select(UnquotedMatching);
        if (args.Any(a => a == "-" || HeredocArgRx.IsMatch(a) || InlineFlagRx.IsMatch(a)))
          inline = name;
      }
      if (inline is not null)
      {
        interpreter ??= inline;
        continue;
      }
      if (!LocalUtilities.Contains(seg.Program)) return null;
    }
    return interpreter;
  }

  public static string InlineScriptRunawaySentence(string interpreter, double seconds) =>
    $"{interpreter} ran {FormatJsDouble(seconds)} s without finishing on a local text transform \u2014 that is a " +
    "runaway (e.g. regex backtracking on a large file), not slow work; do not move it to the " +
    "background. Rewrite the transform (a non-backtracking pattern, or a plain string split), " +
    "or check whether the step is needed at all.";

  // ── Sleep Peek ──────────────────────────────────────────────────────────────

  public const int MinPeekSleepSeconds = 5;

  public static LeadingSleep? LeadingSleepPeek(string command)
  {
    if (string.IsNullOrEmpty(command)) return null;
    var located = LocatedCommandSegments(command);
    if (located.Count == 0) return null;
    var first = located[0];
    if (first.Start is null || first.Segment is null || first.Segment.Program != "sleep") return null;
    double seconds = 0;
    foreach (var arg in first.Segment.Args)
    {
      var part = DurationSeconds(arg);
      if (part is null) return null;
      seconds += part.Value;
    }
    if (seconds < MinPeekSleepSeconds) return null;
    var end = command.Length;
    for (var i = first.Start.Value; i < command.Length; i++)
    {
      var ch = command[i];
      if (ch == '|') return null;
      if (ch == ';' || ch == '\n' || ch == '&') { end = i; break; }
    }
    var at = end;
    while (at < command.Length && (command[at] == ';' || command[at] == '&' || char.IsWhiteSpace(command[at])))
      at += 1;
    return new LeadingSleep(seconds, command[at..].Trim());
  }

  // ── Browser Probe & Server Command ──────────────────────────────────────────

  private static readonly Regex BrowserLaunchRx = new(@"(?<![\w$.])(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*await\s+(?:([A-Za-z_$][\w$]*)\s*\.\s*)?(chromium|firefox|webkit)\s*\.\s*launch\s*\(", RegexOptions.CultureInvariant);
  private const string SafeBrowserMethodPattern =
    "(?:newPage|newContext|version|isConnected|contexts|browserType|on|once|off|addListener|" +
    "removeListener|removeAllListeners|eventNames|listenerCount|rawListeners|setMaxListeners|" +
    "getMaxListeners|prependListener|prependOnceListener|startTracing|stopTracing)";
  private static readonly Regex ExplicitExitRx = new(@"\bprocess\s*\.\s*exit\s*\(");
  private static readonly Regex ThrowRx = new(@"(?<![\w$.])throw\b");
  private static readonly Regex IndirectCodeRx = new(@"\b(?:eval|new\s+Function)\s*\(|\bimport\s*\(");
  private static readonly Regex PersistentIntentRx = new(@"\bsetInterval\s*\(|\bwhile\s*\(\s*true\s*\)|\bfor\s*\(\s*;\s*;\s*\)|\bprocess\s*\.\s*(?:on|once)\s*\(|\.\s*(?:connectOverCDP|launchServer|launchPersistentContext|connect)\s*\(|\.\s*listen\s*\(");
  private static readonly Regex DisposalScopeRx = new(@"\b(?:await\s+)?using\s+[A-Za-z_$][\w$]*\s*=");
  private static readonly Regex AnyCleanupRx = new(@"\.\s*(?:close|disconnect|dispose)\s*\(|[A-Za-z_$][\w$]*\s*\[\s*['""](?:close|disconnect|dispose)['""]\s*\]");
  private static readonly Regex CleanupHintRx = new(@"cleanup|teardown|close|dispose|shutdown|quit", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  private const string PlaywrightPackagePattern = @"(?:playwright-core|playwright|@playwright/test)";

  private static int BraceDepthAt(string code, int at)
  {
    var depth = 0;
    for (var i = 0; i < at && i < code.Length; i++)
    {
      if (code[i] == '{') depth += 1;
      else if (code[i] == '}') depth = Math.Max(0, depth - 1);
    }
    return depth;
  }

  private static bool TopLevelThrow(string code)
  {
    foreach (Match m in ThrowRx.Matches(code))
      if (BraceDepthAt(code, m.Index) == 0) return true;
    return false;
  }

  private static bool StartsLine(string code, int at)
  {
    for (var i = at - 1; i >= 0; i--)
    {
      if (code[i] == '\n') return true;
      if (!char.IsWhiteSpace(code[i])) return false;
    }
    return true;
  }

  private static bool LocallyDeclared(string code, string name) =>
    Regex.IsMatch(code, $@"\b(?:const|let|var|function|class)\s+{EscapeRegExp(name)}(?![\w$])");

  private static bool NamedPlaywrightBinding(string code, string name)
  {
    foreach (Match m in Regex.Matches(code, $@"\bimport\s*\{{([^}}]*)\}}\s*from\s*['""]{PlaywrightPackagePattern}['""]"))
      if (m.Groups[1].Value.Split(',').Any(p => p.Trim() == name)) return true;
    foreach (Match m in Regex.Matches(code, $@"\b(?:const|let|var)\s*\{{([^}}]*)\}}\s*=\s*require\s*\(\s*['""]{PlaywrightPackagePattern}['""]\s*\)"))
      if (m.Groups[1].Value.Split(',').Any(p => p.Trim() == name)) return true;
    return false;
  }

  private static bool NamespacePlaywrightBinding(string code, string name)
  {
    foreach (Match m in Regex.Matches(code, $@"\bimport\s+(?:\*\s+as\s+)?([A-Za-z_$][\w$]*)\s+from\s*['""]{PlaywrightPackagePattern}['""]"))
      if (m.Groups[1].Value == name) return true;
    foreach (Match m in Regex.Matches(code, $@"\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\s*\(\s*['""]{PlaywrightPackagePattern}['""]\s*\)"))
      if (m.Groups[1].Value == name) return true;
    return false;
  }

  private static bool PlaywrightEngine(string code, string? qualifier, string engine)
  {
    if (qualifier is null)
    {
      if (LocallyDeclared(code, engine)) return false;
      return NamedPlaywrightBinding(code, engine);
    }
    if (LocallyDeclared(code, qualifier)) return false;
    return NamedPlaywrightBinding(code, qualifier) || NamespacePlaywrightBinding(code, qualifier);
  }

  private static bool ImportsCleanupHelper(string code)
  {
    foreach (Match m in Regex.Matches(code, @"\bimport\s+([^;]*?)\s+from\s*['""]([^'""]+)['""]"))
      if (CleanupHintRx.IsMatch(m.Groups[1].Value) || CleanupHintRx.IsMatch(m.Groups[2].Value)) return true;
    foreach (Match m in Regex.Matches(code, @"\brequire\s*\(\s*['""]([^'""]+)['""]\s*\)"))
      if (CleanupHintRx.IsMatch(m.Groups[1].Value)) return true;
    return false;
  }

  public static BrowserProbeLeak? StandaloneBrowserLeak(string source)
  {
    if (string.IsNullOrWhiteSpace(source)) return null;
    var code = CodeWithModuleSpecifiers(source);
    if (ExplicitExitRx.IsMatch(code) || TopLevelThrow(code) || IndirectCodeRx.IsMatch(code)) return null;
    if (PersistentIntentRx.IsMatch(code) || DisposalScopeRx.IsMatch(code)) return null;
    if (AnyCleanupRx.IsMatch(code) || ImportsCleanupHelper(code)) return null;
    foreach (Match m in BrowserLaunchRx.Matches(code))
    {
      var variable = m.Groups[1].Value;
      var qualifier = m.Groups[2].Success && m.Groups[2].Value.Length > 0 ? m.Groups[2].Value : null;
      var engine = m.Groups[3].Value;
      if (string.IsNullOrEmpty(variable) || string.IsNullOrEmpty(engine)) continue;
      if (BraceDepthAt(code, m.Index) != 0) continue;
      if (!StartsLine(code, m.Index)) continue;
      if (!PlaywrightEngine(code, qualifier, engine)) continue;
      var total = Regex.Matches(code, $@"(?<![\w$.]){EscapeRegExp(variable)}(?![\w$])").Count;
      var direct = Regex.Matches(code, $@"(?<![\w$.]){EscapeRegExp(variable)}\s*\.\s*{SafeBrowserMethodPattern}\s*\(").Count;
      if (total == direct + 1) return new BrowserProbeLeak(variable);
    }
    return null;
  }

  public static string BrowserProbeRefusal(ForegroundBrowserProbe probe, double budgetSeconds, bool piped = false) =>
    $"`{probe.Script}` binds the launched browser to `{probe.Variable}`. " +
    "This probe launches a browser and never closes it, so Node will stay alive after its last " +
    "statement. Put the page work in try { \u2026 } finally { await " +
    $"{probe.Variable}.close() }}, or use a Playwright test whose browser fixture is cleaned up by " +
    "the runner. " +
    $"Run in the foreground it would hold this tool for its whole {FormatJsDouble(budgetSeconds)} s budget and " +
    "return nothing." +
    (piped ? " Its `| tail` pipe would also withhold its output until it exits: run it without the pipe so its progress streams." : "");

  public static string BrowserProbeOverBudgetAdvice(ForegroundBrowserProbe probe) =>
    $"`{probe.Script}` binds the launched browser to `{probe.Variable}`. " +
    "This probe launches a browser and never closes it, so Node will stay alive after its last " +
    "statement. It is not a bigger unit to split, and starting it in the background only moves the " +
    "hang. Put the page work in try { \u2026 } finally { await " +
    $"{probe.Variable}.close() }}, or use a Playwright test whose browser fixture is cleaned up by " +
    "the runner.";

  public static readonly Regex BackgroundedRegex = new(@"(?:^|[^&>])&(?!&|>)|\b(?:nohup|setsid)\b", RegexOptions.CultureInvariant);
  public static readonly Regex ServerProgramRegex = new(
    @"\bserver\.[cm]?[jt]s\b|\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:start|dev|serve|preview)\b|\bvite\s+(?:preview|dev|serve)\b|\bvite(?![.\w-])(?!\s+(?:build|optimize)\b)|\bnext\s+(?:start|dev)\b|\b(?:uvicorn|gunicorn)\b|\bflask\s+run\b|\bpython\d?\s+-m\s+http\.server\b",
    RegexOptions.CultureInvariant);

  public const string ServerOverBudgetAdvice =
    "A server is not a bigger unit to split: it never exits, so stopped here it reports nothing. " +
    "Start it with `run_in_background: true` (it keeps serving and hands back a task id to " +
    "`wait_for_task`), or probe the API already running on :4000.";

  private static readonly HashSet<string> ScriptRunners = ["bun", "deno", "node", "nodejs", "tsx", "ts-node"];
  private static readonly HashSet<string> ServerProgramsSet =
    ["bun", "deno", "flask", "gunicorn", "next", "node", "nodejs", "python", "python3", "tsx", "ts-node", "uvicorn", "vite"];
  private static readonly Regex ScriptFileRx = new(@"\.(?:[cm]?[jt]s|tsx)$");
  private static readonly Regex TestFileRx = new(@"(?:^|/)__tests__/|\.(?:test|spec)\.[cm]?[jt]sx?$");
  private static readonly Regex ServeScriptsRx = new(@"^(?:start|dev|serve|preview)$");
  private static readonly Regex TestRunnersRx = new(@"^(?:hurl|jest|mocha|playwright|vitest)$");
  private static readonly Regex StartsListeningRx = new(@"\b(?:server|app)\.listen\s*\(");
  private static readonly Regex NodeInlineFlagRx = new(@"^(?:-[A-Za-z]*[ep]|--(?:eval|print)(?:=|$))");
  private static readonly Regex PythonInlineFlagRx = new(@"^-[A-Za-z]*c$");
  private static readonly Regex NodeCheckFlagRx = new(@"^(?:-c|--check)$");
  private static readonly Regex NodeExecutionFlagRx = new(@"^(?:-r(?:.|$)|--require(?:=|$)|--import(?:=|$)|--experimental-loader(?:=|$)|--loader(?:=|$))");

  private static bool IsInlineProgram(CommandSegment segment)
  {
    var flag = PythonInterpRx.IsMatch(segment.Program) ? PythonInlineFlagRx : NodeInlineFlagRx;
    return segment.Args.Any(w => { var arg = UnquotedMatching(w); return arg == "-" || flag.IsMatch(arg); });
  }

  private static bool IsNodeSyntaxCheck(CommandSegment segment)
  {
    if (!Regex.IsMatch(segment.Program, @"^node(?:js)?$")) return false;
    var check = false;
    foreach (var arg in segment.Args)
    {
      var word = UnquotedMatching(arg);
      if (word == "--" || !word.StartsWith('-')) return check;
      if (NodeExecutionFlagRx.IsMatch(word)) return false;
      if (NodeCheckFlagRx.IsMatch(word)) check = true;
    }
    return false;
  }

  private static bool RunsServerProgram(CommandSegment segment)
  {
    if (TestRunnersRx.IsMatch(segment.Program)) return false;
    if (Regex.IsMatch(segment.Program, @"^(?:npm|pnpm|yarn|bun)$"))
    {
      var words = segment.Args.Select(UnquotedMatching).ToList();
      var script = words.Count > 0 && words[0] == "run" ? (words.Count > 1 ? words[1] : null) : (words.Count > 0 ? words[0] : null);
      if (script is not null && ServeScriptsRx.IsMatch(script)) return true;
    }
    if (!ServerProgramsSet.Contains(segment.Program)) return false;
    if (IsInlineProgram(segment) || IsNodeSyntaxCheck(segment)) return false;
    return ServerProgramRegex.IsMatch(segment.Text);
  }

  private static string? ScriptPathOf(CommandSegment segment)
  {
    if (!ScriptRunners.Contains(segment.Program)) return null;
    if (IsInlineProgram(segment) || IsNodeSyntaxCheck(segment)) return null;
    foreach (var arg in segment.Args)
    {
      var word = UnquotedMatching(arg);
      if (word.StartsWith('-')) continue;
      if (ScriptFileRx.IsMatch(word) && !TestFileRx.IsMatch(word)) return word;
    }
    return null;
  }

  public static bool StartsServerProgram(string command)
  {
    var text = WithoutHeredocs(command);
    if (BackgroundedRegex.IsMatch(text)) return false;
    return CommandSegments(text).Any(RunsServerProgram);
  }

  public static async Task<ForegroundServer?> ForegroundServerCommandAsync(string command, Func<string, Task<string>> readScript)
  {
    var text = WithoutHeredocs(command);
    if (BackgroundedRegex.IsMatch(text)) return null;
    foreach (var seg in CommandSegments(text))
    {
      if (RunsServerProgram(seg)) return new ForegroundServer(seg.Program);
      var script = ScriptPathOf(seg);
      if (script is null) continue;
      string source;
      try { source = await readScript(script); }
      catch { continue; }
      if (ServerProgramRegex.IsMatch(source) || StartsListeningRx.IsMatch(source))
        return new ForegroundServer($"{seg.Program} {script}");
    }
    return null;
  }

  public static async Task<ForegroundBrowserProbe?> ForegroundBrowserProbeAsync(string command, Func<string, Task<string>> readScript)
  {
    var text = WithoutHeredocs(command);
    if (BackgroundedRegex.IsMatch(text)) return null;
    foreach (var seg in CommandSegments(text))
    {
      var script = ScriptPathOf(seg);
      if (script is null) continue;
      string source;
      try { source = await readScript(script); }
      catch { continue; }
      var leak = StandaloneBrowserLeak(source);
      if (leak is not null) return new ForegroundBrowserProbe(leak.Variable, script);
    }
    return null;
  }

  public static string ServerCommandRefusal(ForegroundServer server, double budgetSeconds) =>
    $"`{server.Program}` starts a server, and a server never exits: run in the foreground it " +
    $"would hold this tool for its whole {FormatJsDouble(budgetSeconds)} s budget and return nothing. Start it " +
    "with `run_in_background: true` and collect it with `wait_for_task`, or probe the API already " +
    "running on :4000 with a command that finishes.";

  // ── Request Test Exclusions ─────────────────────────────────────────────────

  private static string? LiteralShellWord(string word)
  {
    var quote = '\0';
    var sb = new StringBuilder();
    for (var i = 0; i < word.Length; i++)
    {
      var ch = word[i];
      if (quote == '\'')
      {
        if (ch == '\'') quote = '\0';
        else sb.Append(ch);
      }
      else if (ch == '\\')
      {
        if (++i >= word.Length) return null;
        var next = word[i];
        if (quote == '"' && next is not ('$' or '`' or '"' or '\\' or '\n')) sb.Append('\\');
        if (next != '\n') sb.Append(next);
      }
      else if (ch == quote) quote = '\0';
      else if (quote == '\0' && (ch == '\'' || ch == '"')) quote = ch;
      else if (ch == '$' || ch == '`' || (quote == '\0' && (char.IsWhiteSpace(ch) || ";|&<>()".Contains(ch)))) return null;
      else sb.Append(ch);
    }
    return quote != '\0' ? null : sb.ToString();
  }

  public static string? RequestExclusionPattern(IReadOnlyList<string> args, IReadOnlyList<string> titles)
  {
    var excluded = new List<string>();
    var seen = new HashSet<string>(StringComparer.Ordinal);
    foreach (var t in titles)
    {
      if (t.Trim().Length > 0 && seen.Add(t)) excluded.Add(t);
    }
    if (excluded.Count == 0 || args.Contains("--")) return null;
    string? pattern = "";
    for (var i = 0; i < args.Count; i++)
    {
      var arg = args[i];
      if (arg == "--grep-invert" || arg == "-G")
        pattern = LiteralShellWord(i + 1 < args.Count ? args[++i] : "");
      else if (arg.StartsWith("--grep-invert=", StringComparison.Ordinal))
        pattern = LiteralShellWord(arg["--grep-invert=".Length..]);
      else if (arg.StartsWith("-G", StringComparison.Ordinal) && arg.Length > 2)
        pattern = LiteralShellWord(arg[2..]);
    }
    if (pattern is null) return null;
    if (pattern.Length > 0)
    {
      try
      {
        var rx = new Regex(pattern);
        if (excluded.All(t => rx.IsMatch(t))) return null;
      }
      catch
      {
        return null;
      }
    }
    var literal = string.Join('|', excluded.Select(t => $"(?:{EscapeRegExp(t)})$"));
    return pattern.Length > 0 ? $"(?:{pattern})|(?:{literal})" : literal;
  }

  public static RequestScopedResult RequestScopedCommand(string command, IReadOnlyList<string> titles, Func<string, string> quote)
  {
    if (titles.Count == 0 || CommandRunsNoTests(command)) return new RequestScopedResult(command, null);
    var placements = new List<(int At, string Pattern)>();
    foreach (var located in LocatedCommandSegments(command))
    {
      if (located.Segment?.Program != "playwright" || located.Segment.Args.Count == 0 || located.Segment.Args[0] != "test")
        continue;
      if (located.Start is null || located.End is null) continue;
      var pattern = RequestExclusionPattern(located.Segment.Args, titles);
      var at = StatementArgumentEnd(command, located.Start, located.End);
      if (pattern is not null && at is not null) placements.Add((at.Value, pattern));
    }
    var outCmd = command;
    foreach (var (at, pattern) in placements.OrderByDescending(p => p.At))
      outCmd = $"{outCmd[..at]} --grep-invert {quote(pattern)}{outCmd[at..]}";
    return new RequestScopedResult(
      outCmd,
      placements.Count > 0 ? "Applied the test titles the request excludes before this walk starts; existing exclusions remain in effect." : null);
  }

  // ── Suite Overlap ───────────────────────────────────────────────────────────

  private static readonly Regex StripHeredocRx = new(@"<<-?\s*(['""]?)(\w+)\1[\s\S]*?\n\s*\2\b");
  public static string WithoutHeredocs(string command) => StripHeredocRx.Replace(command, " ");

  private static readonly Regex SuiteTargetNamedRx = new(@"(?:\b(?:HOST|BASE_URL|PLAYWRIGHT_BASE_URL|E2E_BASE_URL)|--variable\s+host)\s*=\s*['""]?([^\s'""|;&]+)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  private static readonly Regex SuiteTargetUrlRx = new(@"https?://[^\s'""|;&]+", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  private static readonly Regex LocalHostRx = new(@"^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|::1|\[::1\])$", RegexOptions.CultureInvariant);

  public static string SuiteCommandTarget(string command)
  {
    var text = WithoutHeredocs(LogicalCommandText(command));
    var namedMatch = SuiteTargetNamedRx.Match(text);
    string? named = namedMatch.Success ? namedMatch.Groups[1].Value : null;
    if (named is null)
    {
      var urlMatch = SuiteTargetUrlRx.Match(text);
      if (urlMatch.Success) named = urlMatch.Value;
    }
    if (string.IsNullOrEmpty(named)) return "local";
    var value = named.Trim();
    try
    {
      var withScheme = Regex.IsMatch(value, @"^[a-z][a-z0-9+.-]*://", RegexOptions.IgnoreCase) ? value : $"http://{value}";
      var uri = new Uri(withScheme);
      var host = uri.Host.ToLowerInvariant();
      if (!LocalHostRx.IsMatch(host))
        return uri.IsDefaultPort ? host : $"{host}:{uri.Port}";
    }
    catch
    {
      return value.ToLowerInvariant();
    }
    return "local";
  }

  public static string PlaywrightCommandTarget(string command, bool last = false)
  {
    var steps = LocatedCommandSegments(command);
    var runners = steps.Where(s => s.Segment?.Program == "playwright" && s.Segment.Args.Count > 0 && s.Segment.Args[0] == "test").ToList();
    if (runners.Count == 0) return SuiteCommandTarget(command);
    var runner = last ? runners[^1] : runners[0];
    var runnerIdx = steps.ToList().IndexOf(runner);
    var runnerScope = runner.ShellScope ?? [];
    var inherited = new List<LocatedCommandSegment>();
    for (var i = 0; i < runnerIdx; i++)
    {
      var step = steps[i];
      var stepScope = step.ShellScope ?? [];
      var scopeOk = stepScope.Count <= runnerScope.Count &&
        !stepScope.Where((sc, idx) => sc != runnerScope[idx]).Any();
      if (scopeOk && (step.Segment is null || step.Segment.Program == "export"))
        inherited.Add(step);
    }
    var prefix = runner.Start is not null && runner.ProgramOffset is not null
      ? command[runner.Start.Value..runner.ProgramOffset.Value]
      : string.Join(' ', runner.Assignments);
    inherited.Reverse();
    var parts = new List<string> { prefix };
    parts.AddRange(inherited.Select(s => s.Segment?.Text ?? string.Join(' ', s.Assignments)));
    return SuiteCommandTarget(string.Join("; ", parts));
  }

  private static readonly Regex NamesSuiteConfigRx = new(@"(?:^|\s)(?:-c|--config)(?:\s+|=)");
  public static bool NamesSuiteConfig(string command) => NamesSuiteConfigRx.IsMatch(command);

  private static readonly Regex PlaywrightRunRx = new(@"^(?:@playwright/test|playwright)(?:@\S+)?\s+test(?=\s|$)");

  private static (int Start, int End, int AfterRunner)? PlaywrightStatementOf(string command)
  {
    foreach (var located in LocatedCommandSegments(command))
    {
      var seg = located.Segment;
      if (seg is null || !PlaywrightRunRx.IsMatch(seg.Text)) continue;
      if (located.Start is null || located.End is null || located.ProgramOffset is null) return null;
      var matches = Regex.Matches(command[located.ProgramOffset.Value..], @"\S+");
      if (matches.Count < 2) return null;
      var sub = matches[1];
      return (located.Start.Value, located.End.Value, located.ProgramOffset.Value + sub.Index + sub.Length);
    }
    return null;
  }

  public static string WithSuiteConfig(string command, string? config)
  {
    if (string.IsNullOrEmpty(config)) return command;
    var run = PlaywrightStatementOf(command);
    if (run is null) return command;
    if (NamesSuiteConfig(command[run.Value.Start..run.Value.End])) return command;
    return $"{command[..run.Value.AfterRunner]} --config {ShellQuote(config)}{command[run.Value.AfterRunner..]}";
  }

  private static readonly Regex FileRedirectRx = new(@"(^|\s)(&>>?|1?>>?)(\s*)(?:'([^']+)'|""([^""]+)""|([^\s;&|]+))");
  private static readonly Regex DeviceTargetRx = new(@"^/dev/");
  private static readonly Regex ArgumentWordRx = new(@"""(?:\\.|[^""\\])*""|'[^']*'|\S+");
  private static readonly HashSet<string> FileReaders = ["cat", "head", "tail"];
  private static readonly HashSet<string> GrepReaders = ["egrep", "fgrep", "grep"];
  private static readonly HashSet<string> GrepPatternFlags = ["-e", "--regexp", "-f", "--file"];

  private static readonly HashSet<string> SuiteValueFlags =
  [
    "--add-reporter", "--browser", "-c", "--config", "--global-timeout", "-g", "--grep", "-G",
    "--grep-invert", "--last-failed-file", "--max-failures", "--output", "--repeat-each",
    "--reporter", "--retries", "--run-agents", "--shard", "--test-list", "--test-list-invert",
    "--timeout", "--trace", "--tsconfig", "--ui-host", "--ui-port", "--update-source-method",
    "-j", "--workers"
  ];
  private static readonly HashSet<string> SuiteOptionalValueFlags = ["--debug", "--only-changed", "-u", "--update-snapshots"];
  private static readonly HashSet<string> SuiteVariadicValueFlags = ["--project"];
  private static readonly Regex LocationLineRx = new(@"^(.*?)(:\d+(?::\d+)?)$");
  private static readonly Regex DotRelativeSelectionRx = new(@"^(?:\.\.?/)+[A-Za-z0-9_./+@-]*$");
  private static readonly Regex LiteralDirRx = new(@"^[A-Za-z0-9_./+-]+$");

  private static string RewritePositionalSelections(string args, Func<string, string?> rewrite)
  {
    var words = ArgumentWordRx.Matches(args).Select(m => (Text: m.Value, Start: m.Index)).ToList();
    var edits = new Dictionary<int, string?>();
    var at = 0;
    while (at < words.Count)
    {
      var word = words[at].Text;
      if (RedirectOperatorRx.IsMatch(word)) { at += 2; continue; }
      if (RedirectWordRx.IsMatch(word)) { at += 1; continue; }
      if (word.StartsWith('-') && word != "-")
      {
        if (word.Contains('=')) { at += 1; continue; }
        if (SuiteOptionalValueFlags.Contains(word))
        {
          var next = at + 1 < words.Count ? words[at + 1].Text : null;
          at += next is not null && !next.StartsWith('-') ? 2 : 1;
          continue;
        }
        if (SuiteVariadicValueFlags.Contains(word))
        {
          at += 1;
          while (at < words.Count && !words[at].Text.StartsWith('-')) at += 1;
          continue;
        }
        at += SuiteValueFlags.Contains(word) ? 2 : 1;
        continue;
      }
      edits[at] = rewrite(word);
      at += 1;
    }
    var outSb = new StringBuilder();
    var cursor = 0;
    for (var i = 0; i < words.Count; i++)
    {
      if (!edits.TryGetValue(i, out var replacement)) continue;
      var w = words[i];
      var start = w.Start;
      if (replacement is null)
        while (start > cursor && char.IsWhiteSpace(args[start - 1])) start -= 1;
      outSb.Append(args[cursor..start]);
      if (replacement is not null) outSb.Append(replacement);
      cursor = w.Start + w.Text.Length;
    }
    outSb.Append(args[cursor..]);
    return outSb.ToString();
  }

  private static string RedirectRunnerOutputsToFreshFiles(string command)
  {
    var located = LocatedCommandSegments(command);
    var at = located.ToList().FindIndex(e => e.Segment is not null && PlaywrightRunRx.IsMatch(e.Segment.Text));
    if (at < 0) return command;
    (int Start, int End, bool Tee)? Place(LocatedCommandSegment entry, bool tee)
    {
      if (entry.Start is null || entry.End is null) return null;
      var end = StatementBoundary(command, entry.Start, entry.End)?.TextEnd ?? entry.End.Value;
      return (entry.Start.Value, end, tee);
    }
    var first = Place(located[at], false);
    if (first is null) return command;
    var statements = new List<(int Start, int End, bool Tee)> { first.Value };
    for (var i = at + 1; i < located.Count; i++)
    {
      if (located[i].Separator != "|") break;
      var stage = Place(located[i], located[i].Segment?.Program == "tee");
      if (stage is not null) statements.Add(stage.Value);
    }
    var wordSpans = ArgumentWordRx.Matches(command).Select(m => (Start: m.Index, End: m.Index + m.Length)).ToList();
    bool InsideWord(int pos) => wordSpans.Any(w => pos > w.Start && pos < w.End);
    var edits = new List<(int Start, int End, string Text)>();
    var fresh = new Dictionary<string, string>(StringComparer.Ordinal);
    foreach (var stmt in statements)
    {
      var text = command[stmt.Start..stmt.End];
      foreach (Match m in FileRedirectRx.Matches(text))
      {
        var before = m.Groups[1].Value;
        var op = m.Groups[2].Value;
        var space = m.Groups[3].Value;
        var hasSingle = m.Groups[4].Success;
        var hasDouble = m.Groups[5].Success;
        var target = hasSingle ? m.Groups[4].Value : hasDouble ? m.Groups[5].Value : m.Groups[6].Value;
        if (InsideWord(stmt.Start + m.Index + before.Length)) continue;
        if (string.IsNullOrEmpty(target) || DeviceTargetRx.IsMatch(target)) continue;
        if (target.StartsWith('&') || target.StartsWith('(') || Regex.IsMatch(target, @"^\d+$")) continue;
        var quote = hasSingle || hasDouble ? 1 : 0;
        var startPos = stmt.Start + m.Index + before.Length + op.Length + space.Length + quote;
        var rewritten = $"{target}.rerun.log";
        fresh[target] = rewritten;
        edits.Add((startPos, startPos + target.Length, rewritten));
      }
      if (stmt.Tee)
      {
        var tWords = ArgumentWordRx.Matches(text).Select(m => (Text: m.Value, Start: stmt.Start + m.Index)).ToList();
        var progIdx = tWords.FindIndex(w => UnquotedEdge(w.Text).TrimEnd('/').Split('/')[^1] == "tee");
        if (progIdx >= 0)
        {
          for (var k = progIdx + 1; k < tWords.Count; k++)
          {
            var bare = UnquotedEdge(tWords[k].Text);
            if (string.IsNullOrEmpty(bare) || bare.StartsWith('-') || DeviceTargetRx.IsMatch(bare)) continue;
            var quote = tWords[k].Text[0] is '\'' or '"' ? 1 : 0;
            var rewritten = $"{bare}.rerun.log";
            fresh[bare] = rewritten;
            edits.Add((tWords[k].Start + quote, tWords[k].Start + tWords[k].Text.Length - quote, rewritten));
          }
        }
      }
    }
    if (fresh.Count > 0)
    {
      var after = statements.Max(s => s.End);
      foreach (var entry in located)
      {
        if (entry.Segment is null || entry.Start is null || entry.End is null || entry.ProgramOffset is null) continue;
        if (entry.Start.Value < after) continue;
        var allFiles = FileReaders.Contains(entry.Segment.Program);
        var grep = GrepReaders.Contains(entry.Segment.Program);
        if (!allFiles && !grep) continue;
        var text = command[entry.Start.Value..entry.End.Value];
        var words = ArgumentWordRx.Matches(text).Select(m => (Text: m.Value, Start: entry.Start.Value + m.Index)).ToList();
        var prog = words.FindIndex(w => w.Start == entry.ProgramOffset.Value);
        if (prog < 0) continue;
        var patternPending = grep;
        for (var i = prog + 1; i < words.Count; i++)
        {
          var w = words[i];
          if (RedirectOperatorRx.IsMatch(w.Text)) { i += 1; continue; }
          if (RedirectWordRx.IsMatch(w.Text)) continue;
          var flag = UnquotedEdge(w.Text);
          if (flag.StartsWith('-') && flag != "-")
          {
            if (grep)
            {
              if (GrepPatternFlags.Contains(flag)) { patternPending = false; i += 1; }
              else if (Regex.IsMatch(flag, @"^(?:--(?:regexp|file)=|-[ef].)")) patternPending = false;
            }
            continue;
          }
          if (patternPending) { patternPending = false; continue; }
          if (!fresh.TryGetValue(UnquotedEdge(w.Text), out var to)) continue;
          var quote = w.Text[0] is '\'' or '"' ? 1 : 0;
          edits.Add((w.Start + quote, w.Start + w.Text.Length - quote, to));
        }
      }
    }
    var outCmd = command;
    foreach (var e in edits.OrderByDescending(x => x.Start))
      outCmd = outCmd[..e.Start] + e.Text + outCmd[e.End..];
    return outCmd;
  }

  public static string? SuiteRunDirectory(string command, string? cwd = null)
  {
    var dirs = new Dictionary<string, string?>(StringComparer.Ordinal)
    {
      [""] = !string.IsNullOrEmpty(cwd) && cwd.StartsWith('/') ? PosixPath.Normalize(cwd) : null
    };
    foreach (var located in LocatedCommandSegments(command))
    {
      var scope = located.ShellScope ?? [];
      var key = string.Join('\0', scope);
      if (!dirs.ContainsKey(key))
      {
        var parent = scope.ToList();
        while (parent.Count > 0)
        {
          parent.RemoveAt(parent.Count - 1);
          var pk = string.Join('\0', parent);
          if (dirs.ContainsKey(pk)) { dirs[key] = dirs[pk]; break; }
        }
        if (!dirs.ContainsKey(key)) dirs[key] = dirs[""];
      }
      var seg = located.Segment;
      if (seg is null) continue;
      if (seg.Program == "cd")
      {
        var words = seg.Args.Select(UnquotedEdge).ToList();
        while (words.Count > 0 && words[0] is "--" or "-L" or "-P") words.RemoveAt(0);
        var target = words.Count > 0 ? words[0] : "";
        var dir = dirs[key];
        dirs[key] = string.IsNullOrEmpty(target) || target.StartsWith('-') || target.StartsWith('~') || !LiteralDirRx.IsMatch(target)
          ? null
          : target.StartsWith('/')
            ? PosixPath.Normalize(target)
            : dir is null ? null : PosixPath.Normalize(PosixPath.Join(dir, target));
      }
      if (seg.Program == "playwright" && seg.Args.Count > 0 && seg.Args[0] == "test")
        return dirs[key];
    }
    return null;
  }

  private static List<string> PlaywrightLocations(IReadOnlyList<string> locations, string command, string? cwd)
  {
    var baseDir = SuiteRunDirectory(command, cwd);
    return locations.Select(loc =>
    {
      var m = LocationLineRx.Match(loc);
      if (!m.Success) return loc;
      var file = m.Groups[1].Value;
      var suffix = m.Groups[2].Value;
      if (!file.StartsWith("./", StringComparison.Ordinal) && !file.StartsWith("../", StringComparison.Ordinal))
        return loc;
      var resolved = baseDir is null ? Regex.Replace(file, @"^(?:\.{1,2}/)+", "") : PosixPath.Resolve(baseDir, file);
      return $"{resolved}{suffix}";
    }).ToList();
  }

  public static string ScopedRerunCommand(
    string command,
    IReadOnlyList<string> locations,
    IReadOnlyList<string>? excluded = null,
    string? config = null,
    string? cwd = null,
    IReadOnlyList<RunEnvSetting>? env = null,
    bool suiteSettings = false)
  {
    var run = PlaywrightStatementOf(command);
    if (run is null) return command;
    var statement = command[run.Value.Start..run.Value.End];
    var tail = command[run.Value.End..];
    var args = command[run.Value.AfterRunner..run.Value.End];
    var invert = "";
    if (excluded is { Count: > 0 } && !Regex.IsMatch(command, @"--grep-invert\b"))
    {
      var pats = excluded
        .Select(t => Regex.Replace(t, @"\s+", " ").Trim())
        .Where(t => t.Length > 0)
        .Select(EscapeRegExp);
      invert = $" --grep-invert {ShellQuote(string.Join('|', pats))}";
    }
    var carry = !string.IsNullOrEmpty(config) && !NamesSuiteConfig(statement) ? $" --config {ShellQuote(config)}" : "";
    var narrowed = PlaywrightLocations(locations, command, cwd);
    var withoutPositional = narrowed.Count == 0 ? args : RewritePositionalSelections(args, _ => null);
    if (suiteSettings)
      withoutPositional = Regex.Replace(withoutPositional, @"\s*--trace=retain-on-failure(?![\w-])", "");
    var dropped = Regex.Replace(
      Regex.Replace(withoutPositional, @"\s*--last-failed(?!-)", ""),
      @"\s*--retries(?:[= ]\d+)?", "");
    var scoped =
      command[..run.Value.AfterRunner] +
      $" {string.Join(' ', narrowed)}{(suiteSettings ? "" : " --retries=0")}{carry}{invert}" +
      dropped;
    var rerunTail = SuiteRunStatements(tail).Count > 0 ? "" : tail;
    return WithRunEnv(RedirectRunnerOutputsToFreshFiles($"{scoped}{rerunTail}"), env ?? []);
  }

  private static readonly Regex EnvWordRx = new(@"(^|[\s;&|(])(?:export[ \t]+|env[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)=('[^']*'|""[^""]*""|[^\s;&|]+)");

  private static string? EnvValueOf(string command, string name)
  {
    foreach (Match m in EnvWordRx.Matches(command))
    {
      if (m.Groups[2].Value != name) continue;
      return UnquotedMatching(m.Groups[3].Value);
    }
    return null;
  }

  private static string WithoutEnvWord(string command, string name)
  {
    var m = Regex.Match(command, $@"(^|[\s;&|(])(?:export[ \t]+|env[ \t]+)?{EscapeRegExp(name)}=('[^']*'|""[^""]*""|[^\s;&|]+)");
    if (!m.Success) return command;
    var start = m.Index + m.Groups[1].Length;
    var end = m.Index + m.Length;
    var left = Regex.Match(command[..start], @"[ \t]*$").Value;
    var chain = Regex.Match(command[end..], @"^[ \t]*(?:&&|\|\||;)[ \t]*");
    if (chain.Success && left.Length > 0)
      return command[..start] + command[(end + chain.Length)..];
    if (left.Length > 0) return command[..(start - left.Length)] + command[end..];
    var right = Regex.Match(command[end..], @"^[ \t]*").Value;
    return command[..start] + command[(end + right.Length)..];
  }

  public static string WithRunEnv(string command, IReadOnlyList<RunEnvSetting> settings)
  {
    var added = new List<string>();
    var outCmd = command;
    foreach (var setting in settings)
    {
      if (EnvValueOf(outCmd, setting.Name) == setting.Value) continue;
      outCmd = WithoutEnvWord(outCmd, setting.Name);
      added.Add($"{setting.Name}={setting.Value}");
    }
    if (added.Count == 0) return command;
    var at = LocatedCommandSegments(outCmd)
      .FirstOrDefault(e => e.Segment is not null && PlaywrightRunRx.IsMatch(e.Segment.Text))?.AssignmentOffset;
    var words = string.Join(' ', added);
    return at is null ? $"export {words} && {outCmd}" : $"{outCmd[..at.Value]}{words} {outCmd[at.Value..]}";
  }

  public static string ResolvePlaywrightSelectionPaths(string command, string? cwd = null)
  {
    var run = PlaywrightStatementOf(command);
    if (run is null) return command;
    var baseDir = SuiteRunDirectory(command, cwd);
    if (baseDir is null) return command;
    var args = command[run.Value.AfterRunner..run.Value.End];
    var resolved = RewritePositionalSelections(args, word =>
    {
      var raw = UnquotedEdge(word);
      var m = LocationLineRx.Match(raw);
      var file = m.Success ? m.Groups[1].Value : raw;
      var suffix = m.Success ? m.Groups[2].Value : "";
      if (!DotRelativeSelectionRx.IsMatch(file)) return word;
      return ShellQuote($"{EscapeRegExp(PosixPath.Resolve(baseDir, file))}{suffix}");
    });
    return command[..run.Value.AfterRunner] + resolved + command[run.Value.End..];
  }

  public static T? SuiteRunInTheWay<T>(string candidateTarget, IReadOnlyList<T> inFlight) where T : SuiteRunInFlight =>
    inFlight.FirstOrDefault(r => r.RunsSuite && r.Target == candidateTarget && !r.StoppedByCommand);

  public const string PlatformProofSymbolKey = "@molecule/api-ai-tools/platform-proof";

  public static bool IsPlatformProofLaunch(JsonNode? input) =>
    false; // JSON inputs can never carry a JS Symbol key; host code passes DiagnosisRunContext.PlatformProof

  private static readonly Regex NamedSelectionRx = new(@"\.(?:spec|test)\.[cm]?[jt]sx?\b|\.[cm]?[jt]sx?:\d+");
  private static readonly Regex FilteredSelectionRx = new(@"(?:^|\s)(?:-g|--grep|--grep-invert|-G|--last-failed|--only-changed)\b");
  private static readonly Regex NarrowedRunRx = new(@"(?:\.(?:spec|test)\.[cm]?[jt]sx?\b|\.[cm]?[jt]sx?:\d+)|(?:(?:^|\s)(?:-g|--grep|--grep-invert|-G|--last-failed|--only-changed)\b)");
  private static readonly Regex GrepInvertValueRx = new(@"(?:^|[\s;&|(])(?:--grep-invert|-G)(?:=|\s+)(?:'([^']*)'|""([^""]*)""|([^\s;&|]+))");

  private static bool BoundsFailures(string command)
  {
    if (!Regex.IsMatch(command, @"(?:^|[\s;&|(])--max-failures(?![-\w])")) return false;
    var val = Regex.Match(command, @"(?:^|[\s;&|(])--max-failures(?:=|\s+)(['""]?)(\d[\d_]*)");
    if (!val.Success) return true;
    return double.Parse(val.Groups[2].Value.Replace("_", ""), CultureInfo.InvariantCulture) != 0;
  }

  public static bool IsDiagnosisRun(string command, DiagnosisRunContext? context = null)
  {
    if (BoundsFailures(command)) return true;
    var run = CommandSegments(WithoutHeredocs(command)).FirstOrDefault(s => PlaywrightRunRx.IsMatch(s.Text))?.Text;
    if (run is null) return false;
    if (CommandRunsNoTests(run)) return true;
    var invMatches = GrepInvertValueRx.Matches(run);
    string? inverted = null;
    if (invMatches.Count > 0)
    {
      var last = invMatches[^1];
      inverted = last.Groups[1].Success ? last.Groups[1].Value : last.Groups[2].Success ? last.Groups[2].Value : last.Groups[3].Value;
    }
    var selection = inverted is null ? run : GrepInvertValueRx.Replace(run, " ");
    if (NarrowedRunRx.IsMatch(selection))
    {
      if (context?.PlatformProof == true &&
        NamedSelectionRx.IsMatch(selection) && !FilteredSelectionRx.IsMatch(selection) &&
        SuiteCommandTarget(command) != "local")
        return false;
      return true;
    }
    if (inverted is null) return false;
    return MatchingExcludedTitles(inverted, context?.ApprovedExclusions ?? []).Count == 0;
  }

  // ── Playwright Attempt Timings ──────────────────────────────────────────────

  private static string? ToIsoOrNull(DateTimeOffset? dt, double? ms)
  {
    if (ms is not null)
    {
      if (!double.IsFinite(ms.Value)) return null;
      try { return DateTimeOffset.FromUnixTimeMilliseconds((long)ms.Value).ToString("yyyy-MM-ddTHH:mm:ss.fffZ", CultureInfo.InvariantCulture); }
      catch { return null; }
    }
    return dt?.ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss.fffZ", CultureInfo.InvariantCulture);
  }

  private static double GetTimeMs(DateTimeOffset? dt, double? ms) =>
    ms ?? (dt is not null ? dt.Value.ToUnixTimeMilliseconds() : double.NaN);

  public static PlaywrightAttemptTimingsResult PlaywrightAttemptTimings(
    DateTimeOffset? startTime,
    double duration,
    IReadOnlyList<PlaywrightTimingStep> steps,
    double? startTimeMs = null)
  {
    var afterHook = steps.FirstOrDefault(s => s.Category == "hook" && s.Title == "After Hooks");
    var cutoff = afterHook is not null
      ? GetTimeMs(afterHook.StartTime, afterHook.StartTimeMs)
      : GetTimeMs(startTime, startTimeMs) + duration;

    var outSteps = new List<PlaywrightAttemptStep>();
    var omitted = 0;
    var pending = new Stack<(PlaywrightTimingStep Step, int? Parent)>();
    for (var i = steps.Count - 1; i >= 0; i--) pending.Push((steps[i], null));

    while (pending.Count > 0)
    {
      var (step, parent) = pending.Pop();
      var index = outSteps.Count;
      if (index < 2_000)
      {
        var unfinished = step.Duration < 0;
        var elapsed = cutoff - GetTimeMs(step.StartTime, step.StartTimeMs);
        double? durationMs = unfinished
          ? (double.IsFinite(elapsed) && elapsed >= 0 ? elapsed : null)
          : step.Duration;
        outSteps.Add(new PlaywrightAttemptStep
        {
          Parent = parent,
          Category = step.Category,
          StartTime = ToIsoOrNull(step.StartTime, step.StartTimeMs),
          DurationMs = durationMs,
          Unfinished = unfinished,
          Location = step.Location is null ? null : new PlaywrightLocation(step.Location.File, step.Location.Line, step.Location.Column),
          Failed = step.Error is not null,
        });
      }
      else omitted++;

      for (var n = step.Steps.Count - 1; n >= 0; n--)
        pending.Push((step.Steps[n], index < 2_000 ? index : null));
    }

    return new PlaywrightAttemptTimingsResult
    {
      Version = 1,
      StartTime = ToIsoOrNull(startTime, startTimeMs),
      DurationMs = duration,
      Steps = outSteps,
      OmittedSteps = omitted,
    };
  }

  // ── Playwright Report & Artifact Retention ──────────────────────────────────

  public const string PlaywrightReportEnv = "PLAYWRIGHT_JSON_OUTPUT_FILE";
  public const string PlaywrightReportSuffix = ".playwright.json";
  public const int MaxReportParseChars = 8_000_000;
  public const int MaxReportedFailures = 12;
  public const int MaxReportedAttachments = 4;
  public const int MaxReportedErrorChars = 400;
  private const int MaxReportedPathChars = 300;
  private const int MaxReportedTitleChars = 300;
  private static readonly Regex AnsiSequenceRx = new(@"\x1B\[[0-9;?]*[A-Za-z]");

  public static bool ReportCarriesIdentities(string status) =>
    status is "complete" or "partial";

  public static IReadOnlyList<string> ReportTestAttachmentPaths(PlaywrightReportTest test) =>
    test.Attachments.Where(a => !string.IsNullOrEmpty(a.Path)).Select(a => a.Path).ToList();

  public static string? ReportTestArtifactDir(PlaywrightReportTest test)
  {
    var att = test.Attachments.FirstOrDefault(a => !string.IsNullOrEmpty(a.Path));
    return att is null ? null : PosixPath.Dirname(att.Path);
  }

  private static string BoundedPath(string v) => v.Length > MaxReportedPathChars ? v[..MaxReportedPathChars] + "\u2026" : v;
  private static string BoundedTitle(string v) => v.Length > MaxReportedTitleChars ? v[..MaxReportedTitleChars] + "\u2026" : v;
  private static string? AsNonEmptyString(JsonNode? n) => TryGetString(n, out var s) && s.Length > 0 ? s : null;

  private static void CollectReportSpecs(JsonObject suite, IReadOnlyList<string> prefix, List<(JsonObject Spec, List<string> TitlePath)> output, bool fileSuite)
  {
    var title = fileSuite ? null : AsNonEmptyString(suite["title"]);
    var titlePath = new List<string>(prefix);
    if (title is not null) titlePath.Add(title);
    if (suite["specs"] is JsonArray specs)
    {
      foreach (var entry in specs)
        if (entry is JsonObject specObj) output.Add((specObj, titlePath));
    }
    if (suite["suites"] is JsonArray children)
    {
      foreach (var entry in children)
        if (entry is JsonObject childObj) CollectReportSpecs(childObj, titlePath, output, false);
    }
  }

  public static PlaywrightRunReport SummarizePlaywrightReport(string text, string path, Func<string, string>? sanitize = null)
  {
    var clean = sanitize ?? (v => v);
    PlaywrightRunReport Unusable(string st, string reason) => new()
    {
      Status = st,
      Path = path,
      Reason = reason,
      Stats = null,
      Failures = [],
      OmittedFailures = 0
    };
    if (text.Trim().Length == 0) return Unusable("malformed", "the report file is empty");
    if (text.Length > MaxReportParseChars)
      return Unusable("partial", $"the report is larger than {MaxReportParseChars} characters and was not summarized");
    JsonNode? root;
    try { root = JsonNode.Parse(text); }
    catch { return Unusable("malformed", "the report file is not valid JSON (it may be truncated)"); }
    if (root is not JsonObject report) return Unusable("malformed", "the report is not a JSON object");

    PlaywrightReportStats? stats = null;
    if (report["stats"] is JsonObject rs &&
      TryGetInt(rs["expected"], out var exp) &&
      TryGetInt(rs["skipped"], out var skip) &&
      TryGetInt(rs["unexpected"], out var unexp) &&
      TryGetInt(rs["flaky"], out var flaky) &&
      TryGetDouble(rs["duration"], out var dur))
    {
      stats = new PlaywrightReportStats(exp, skip, unexp, flaky, dur);
    }

    if (report["suites"] is not JsonArray suites)
      return Unusable("partial", "the report carries no suite tree (the run was cut short)");
    var globalErrors = report["errors"] is JsonArray errs ? errs.Count : 0;

    var specs = new List<(JsonObject Spec, List<string> TitlePath)>();
    foreach (var entry in suites)
      if (entry is JsonObject suiteObj) CollectReportSpecs(suiteObj, [], specs, true);

    var failures = new List<PlaywrightReportTest>();
    foreach (var (spec, titlePath) in specs)
    {
      var specTitle = AsNonEmptyString(spec["title"]) ?? "";
      var file = AsNonEmptyString(spec["file"]) ?? "";
      var line = TryGetInt(spec["line"], out var l) ? l : 0;
      var col = TryGetInt(spec["column"], out var c) ? c : 0;
      var specId = AsNonEmptyString(spec["id"]);
      if (spec["tests"] is not JsonArray tests) continue;
      foreach (var entry in tests)
      {
        if (entry is not JsonObject test) continue;
        var testStatus = AsNonEmptyString(test["status"]) ?? "";
        var results = test["results"] as JsonArray ?? new JsonArray();
        var failing = testStatus is "unexpected" or "flaky" || results.Any(r =>
          r is JsonObject ro && AsNonEmptyString(ro["status"]) is "failed" or "timedOut" or "interrupted");
        if (!failing) continue;

        JsonObject? evidenceResult = null;
        var evidenceIdx = 0;
        for (var idx = 0; idx < results.Count; idx++)
        {
          if (results[idx] is not JsonObject ro) continue;
          var rsStatus = AsNonEmptyString(ro["status"]);
          if (rsStatus is null) continue;
          if (rsStatus != "passed" && rsStatus != "skipped") { evidenceResult = ro; evidenceIdx = idx; }
        }
        if (evidenceResult is null && results.Count > 0 && results[^1] is JsonObject lastObj)
        {
          evidenceResult = lastObj;
          evidenceIdx = results.Count - 1;
        }

        string? errorText = null;
        var attachments = new List<PlaywrightReportAttachment>();
        if (evidenceResult is not null)
        {
          string? TextOfError(JsonObject? eo) =>
            eo is null ? null : (AsNonEmptyString(eo["message"]) ?? AsNonEmptyString(eo["value"]) ?? AsNonEmptyString(eo["stack"]));
          var msgs = new List<string>();
          if (evidenceResult["errors"] is JsonArray eArr)
          {
            foreach (var eItem in eArr)
            {
              var t = TextOfError(eItem as JsonObject);
              if (t is not null) msgs.Add(t);
            }
          }
          var rawErr = msgs.Count > 0 ? string.Join("\n\n", msgs) : TextOfError(evidenceResult["error"] as JsonObject);
          if (rawErr is not null)
            errorText = BoundedFailureText(clean(AnsiSequenceRx.Replace(rawErr, "")), MaxReportedErrorChars);

          if (evidenceResult["attachments"] is JsonArray attArr)
          {
            foreach (var aItem in attArr)
            {
              if (aItem is not JsonObject ao) continue;
              var ap = AsNonEmptyString(ao["path"]);
              if (ap is null) continue;
              attachments.Add(new PlaywrightReportAttachment(
                AsNonEmptyString(ao["name"]) ?? "",
                AsNonEmptyString(ao["contentType"]),
                BoundedPath(ap)));
            }
            attachments = attachments
              .Select((a, i) => (Item: a, Index: i))
              .OrderByDescending(x => x.Item.Name == "trace" ? 1 : 0)
              .ThenBy(x => x.Index)
              .Take(MaxReportedAttachments)
              .Select(x => x.Item)
              .ToList();
          }
        }

        var titles = titlePath.Append(specTitle).Where(p => p.Length > 0).Select(BoundedTitle).ToList();
        failures.Add(new PlaywrightReportTest
        {
          Id = specId,
          Project = AsNonEmptyString(test["projectName"]),
          File = BoundedPath(file),
          Line = line,
          Column = col,
          TitlePath = titles,
          Title = BoundedTitle(specTitle),
          Status = testStatus,
          Attempts = results.Count,
          Retry = evidenceResult is not null && TryGetInt(evidenceResult["retry"], out var rIdx) ? rIdx : evidenceIdx,
          DurationMs = evidenceResult is not null && TryGetDouble(evidenceResult["duration"], out var dMs) ? dMs : 0,
          Error = errorText,
          Attachments = attachments,
        });
      }
    }

    var omittedFailures = Math.Max(0, failures.Count - MaxReportedFailures);
    int? namedFailures = stats is null ? null : stats.Unexpected + stats.Flaky;
    var treeShort = namedFailures is not null && failures.Count < namedFailures.Value;
    var finalStatus = stats is null || globalErrors > 0 || treeShort ? "partial" : "complete";
    string? finalReason = stats is null
      ? "the report carries no run stats"
      : globalErrors > 0
        ? $"the run reported {globalErrors} error(s) of its own"
        : treeShort
          ? $"the run\u2019s stats name {namedFailures} failing test(s) but its tree lists {failures.Count}"
          : null;
    IReadOnlyList<string>? omittedNames = omittedFailures == 0
      ? null
      : failures.Skip(MaxReportedFailures).Select(t =>
          $"{(!string.IsNullOrEmpty(t.Project) ? $"[{t.Project}] \u203A " : "")}{t.File}:{t.Line}:{t.Column} \u203A {string.Join(" \u203A ", t.TitlePath)}").ToList();

    return new PlaywrightRunReport
    {
      Status = finalStatus,
      Path = path,
      Reason = finalReason,
      Stats = stats,
      Failures = failures.Take(MaxReportedFailures).ToList(),
      OmittedFailures = omittedFailures,
      OmittedFailureNames = omittedNames,
    };
  }

  public static bool CommandWritesReportTo(string command, string expectedPath) =>
    Regex.IsMatch(command, $@"(?:^|[\s;]){PlaywrightReportEnv}=(['""]?){EscapeRegExp(expectedPath)}\1(?:[\s;]|$)");

  public static string PlaywrightReportPathFor(string taskId) => $"/tmp/{taskId}{PlaywrightReportSuffix}";

  public const long MaxRetainedAttachmentBytes = 32 * 1024 * 1024;
  public const long MaxRetainedRunBytes = 128 * 1024 * 1024;

  private const string RetainArtifactsCopyScript =
    "const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');\n" +
    "const input=JSON.parse(Buffer.from(process.argv[1],'base64').toString('utf8'));\n" +
    "const digest=crypto.createHash('sha256').update(JSON.stringify(input.report)).digest('hex');\n" +
    "const cache=input.report.path+'.attachments-'+digest+'.json';\n" +
    "function previous(){\n" +
    "  const value=JSON.parse(fs.readFileSync(cache,'utf8'));\n" +
    "  if(value.schema!==1||value.report.path!==input.report.path)throw Error('invalid artifact record');\n" +
    "  return value.report;\n" +
    "}\n" +
    "if(fs.existsSync(cache)){process.stdout.write(JSON.stringify(previous()));process.exit(0)}\n" +
    "const directory=fs.mkdtempSync(input.report.path+'.attachments-');\n" +
    "let bytes=0,omitted=0;\n" +
    "const report=input.report;\n" +
    "try{\n" +
    "  for(let i=0;i<report.failures.length;i++){\n" +
    "    const test=report.failures[i],kept=[];\n" +
    "    for(let j=0;j<test.attachments.length;j++){\n" +
    "      const attachment=test.attachments[j];\n" +
    "      let destination;\n" +
    "      try{\n" +
    "        if(!path.isAbsolute(attachment.path))throw Error('relative attachment');\n" +
    "        const before=fs.lstatSync(attachment.path);\n" +
    "        if(!before.isFile()||before.size>input.single||bytes+before.size>input.total)throw Error('artifact unavailable or over budget');\n" +
    "        const folder=path.join(directory,String(i));fs.mkdirSync(folder,{recursive:true,mode:0o700});\n" +
    "        let name=path.basename(attachment.path);\n" +
    "        if(name.length>100)name=crypto.createHash('sha256').update(name).digest('hex').slice(0,16)+path.extname(name).slice(0,12);\n" +
    "        destination=path.join(folder,name);\n" +
    "        if(fs.existsSync(destination))destination=path.join(folder,String(j)+'-'+name);\n" +
    "        fs.copyFileSync(attachment.path,destination,fs.constants.COPYFILE_EXCL);\n" +
    "        const after=fs.lstatSync(attachment.path);\n" +
    "        if(before.ino!==after.ino||before.size!==after.size||before.mtimeMs!==after.mtimeMs)throw Error('artifact changed while copying');\n" +
    "        fs.utimesSync(destination,before.atimeMs/1000,before.mtimeMs/1000);\n" +
    "        fs.chmodSync(destination,0o400);bytes+=before.size;\n" +
    "        kept.push({...attachment,path:destination});\n" +
    "      }catch(error){if(destination)fs.rmSync(destination,{force:true});omitted++}\n" +
    "    }\n" +
    "    test.attachments=kept;\n" +
    "  }\n" +
    "  report.artifactRetention={status:omitted?'partial':'retained',directory,omittedAttachments:omitted,bytes};\n" +
    "  const temporary=path.join(directory,'record.json');\n" +
    "  fs.writeFileSync(temporary,JSON.stringify({schema:1,report}),{mode:0o600,flag:'wx'});\n" +
    "  try{fs.linkSync(temporary,cache)}catch(error){\n" +
    "    if(error.code!=='EEXIST')throw error;\n" +
    "    const winner=previous();fs.rmSync(directory,{recursive:true,force:true});\n" +
    "    process.stdout.write(JSON.stringify(winner));process.exit(0);\n" +
    "  }\n" +
    "  fs.rmSync(temporary);process.stdout.write(JSON.stringify(report));\n" +
    "}catch(error){fs.rmSync(directory,{recursive:true,force:true});throw error}\n";

  internal static JsonObject ReportToJson(PlaywrightRunReport r)
  {
    var obj = new JsonObject();
    if (r.ArtifactRetention is not null)
    {
      var ar = new JsonObject
      {
        ["status"] = r.ArtifactRetention.Status,
        ["omittedAttachments"] = r.ArtifactRetention.OmittedAttachments,
        ["bytes"] = r.ArtifactRetention.Bytes,
      };
      if (r.ArtifactRetention.Directory is not null) ar["directory"] = r.ArtifactRetention.Directory;
      obj["artifactRetention"] = ar;
    }
    obj["status"] = r.Status;
    obj["path"] = r.Path;
    if (r.Reason is not null) obj["reason"] = r.Reason;
    obj["stats"] = r.Stats is null ? null : new JsonObject
    {
      ["expected"] = r.Stats.Expected,
      ["skipped"] = r.Stats.Skipped,
      ["unexpected"] = r.Stats.Unexpected,
      ["flaky"] = r.Stats.Flaky,
      ["durationMs"] = r.Stats.DurationMs,
    };
    var fails = new JsonArray();
    foreach (var f in r.Failures)
    {
      var tp = new JsonArray();
      foreach (var t in f.TitlePath) tp.Add(t);
      var atts = new JsonArray();
      foreach (var a in f.Attachments)
      {
        atts.Add(new JsonObject { ["name"] = a.Name, ["contentType"] = a.ContentType, ["path"] = a.Path });
      }
      fails.Add(new JsonObject
      {
        ["id"] = f.Id,
        ["project"] = f.Project,
        ["file"] = f.File,
        ["line"] = f.Line,
        ["column"] = f.Column,
        ["titlePath"] = tp,
        ["title"] = f.Title,
        ["status"] = f.Status,
        ["attempts"] = f.Attempts,
        ["retry"] = f.Retry,
        ["durationMs"] = f.DurationMs,
        ["error"] = f.Error,
        ["attachments"] = atts,
      });
    }
    obj["failures"] = fails;
    obj["omittedFailures"] = r.OmittedFailures;
    if (r.OmittedFailureNames is not null)
    {
      var on = new JsonArray();
      foreach (var n in r.OmittedFailureNames) on.Add(n);
      obj["omittedFailureNames"] = on;
    }
    return obj;
  }

  public static async Task<PlaywrightRunReport> RetainPlaywrightArtifactsAsync(IExecutionBackend backend, PlaywrightRunReport report)
  {
    if (!report.Failures.Any(t => t.Attachments.Count > 0)) return report;
    PlaywrightRunReport Unavailable() => new()
    {
      Status = report.Status,
      Path = report.Path,
      Reason = report.Reason,
      Stats = report.Stats,
      OmittedFailures = report.OmittedFailures,
      OmittedFailureNames = report.OmittedFailureNames,
      Failures = report.Failures.Select(t => new PlaywrightReportTest
      {
        Id = t.Id,
        Project = t.Project,
        File = t.File,
        Line = t.Line,
        Column = t.Column,
        TitlePath = t.TitlePath,
        Title = t.Title,
        Status = t.Status,
        Attempts = t.Attempts,
        Retry = t.Retry,
        DurationMs = t.DurationMs,
        Error = t.Error,
        Attachments = []
      }).ToList(),
      ArtifactRetention = new PlaywrightArtifactRetention("unavailable", report.Failures.Sum(t => t.Attachments.Count), 0),
    };

    try
    {
      var payload = new JsonObject
      {
        ["report"] = ReportToJson(report),
        ["single"] = MaxRetainedAttachmentBytes,
        ["total"] = MaxRetainedRunBytes,
      }.ToJsonString(RelaxedJson);
      var b64 = Convert.ToBase64String(Encoding.UTF8.GetBytes(payload));
      var result = await backend.RunAsync($"node -e {ShellQuote(RetainArtifactsCopyScript)} {ShellQuote(b64)}", new ExecRunOptions { Timeout = 10_000, BudgetMs = 10_000 });
      if (result.ExitCode != 0) return Unavailable();
      if (JsonNode.Parse(result.Stdout) is not JsonObject retainedObj) return Unavailable();
      if (!TryGetString(retainedObj["path"], out var rPath) || rPath != report.Path) return Unavailable();
      if (retainedObj["artifactRetention"] is not JsonObject arObj || !TryGetString(arObj["directory"], out var directory))
        return Unavailable();
      var prefix = report.Path + ".attachments-";
      if (!directory.StartsWith(prefix, StringComparison.Ordinal) || !Regex.IsMatch(directory[prefix.Length..], @"^[A-Za-z0-9]{6}$"))
        return Unavailable();
      if (retainedObj["failures"] is not JsonArray fArr || fArr.Count != report.Failures.Count) return Unavailable();
      var newFailures = new List<PlaywrightReportTest>(report.Failures.Count);
      for (var i = 0; i < fArr.Count; i++)
      {
        if (fArr[i] is not JsonObject fo || fo["attachments"] is not JsonArray attArr) return Unavailable();
        var kept = new List<PlaywrightReportAttachment>();
        foreach (var aNode in attArr)
        {
          if (aNode is not JsonObject ao || !TryGetString(ao["path"], out var ap)) return Unavailable();
          if (!ap.StartsWith(directory + "/", StringComparison.Ordinal) || ap.Split('/').Contains("..")) return Unavailable();
          kept.Add(new PlaywrightReportAttachment(
            TryGetString(ao["name"], out var an) ? an : "",
            AsNonEmptyString(ao["contentType"]),
            ap));
        }
        var orig = report.Failures[i];
        newFailures.Add(new PlaywrightReportTest
        {
          Id = orig.Id,
          Project = orig.Project,
          File = orig.File,
          Line = orig.Line,
          Column = orig.Column,
          TitlePath = orig.TitlePath,
          Title = orig.Title,
          Status = orig.Status,
          Attempts = orig.Attempts,
          Retry = orig.Retry,
          DurationMs = orig.DurationMs,
          Error = orig.Error,
          Attachments = kept
        });
      }
      var arStatus = TryGetString(arObj["status"], out var ars) ? ars : "retained";
      var arOmitted = TryGetInt(arObj["omittedAttachments"], out var aro) ? aro : 0;
      var arBytes = TryGetDouble(arObj["bytes"], out var arb) ? (long)arb : 0L;
      return new PlaywrightRunReport
      {
        Status = report.Status,
        Path = report.Path,
        Reason = report.Reason,
        Stats = report.Stats,
        OmittedFailures = report.OmittedFailures,
        OmittedFailureNames = report.OmittedFailureNames,
        Failures = newFailures,
        ArtifactRetention = new PlaywrightArtifactRetention(arStatus, arOmitted, arBytes, directory),
      };
    }
    catch
    {
      return Unavailable();
    }
  }

  // ── Playwright Feedback ─────────────────────────────────────────────────────

  private static readonly Regex FeedbackSourceRx = new(@"\.(?:[cm]?[jt]sx?|vue|svelte|html?|css|json|mdx?)$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

  public static bool IsPlaywrightFeedbackSource(string path) => FeedbackSourceRx.IsMatch(path);

  public static IReadOnlyList<(FeedbackSpec Spec, IReadOnlyList<string> SourceFiles)> SelectFeedbackSpecs(
    FeedbackProject project,
    IReadOnlyList<string> changed) =>
    project.Specs.Select(spec => (spec, (IReadOnlyList<string>)[.. changed])).ToList();

  public static IReadOnlyList<string> WithSerialGroups(IReadOnlyList<string> ids, IReadOnlyList<IReadOnlyList<string>> groups)
  {
    var seen = new HashSet<string>(StringComparer.Ordinal);
    var outList = new List<string>();
    foreach (var id in ids)
    {
      var group = groups.FirstOrDefault(g => g.Contains(id));
      foreach (var member in group ?? [id])
      {
        if (seen.Add(member)) outList.Add(member);
      }
    }
    return outList;
  }

  public static List<List<string>> JoinSerialGroups(IReadOnlyList<IReadOnlyList<string>> known, IReadOnlyList<IReadOnlyList<string>> seen)
  {
    var groups = known.Select(g => g.ToList()).ToList();
    foreach (var group in seen)
    {
      var overlapping = groups.Where(members => members.Any(id => group.Contains(id))).ToList();
      var joined = new List<string>();
      var set = new HashSet<string>(StringComparer.Ordinal);
      foreach (var ov in overlapping)
        foreach (var id in ov) if (set.Add(id)) joined.Add(id);
      foreach (var id in group) if (set.Add(id)) joined.Add(id);
      groups = groups.Where(m => !overlapping.Contains(m)).ToList();
      groups.Add(joined);
    }
    return groups.Where(g => g.Count > 1).ToList();
  }

  private static bool IsValidTestId(JsonNode? node, out string id)
  {
    if (TryGetString(node, out var s) && s.Length > 0 && s.Length <= 200)
    {
      id = s;
      return true;
    }
    id = "";
    return false;
  }

  public static string FeedbackReporterSource() =>
    "\nconst fs = require('node:fs');\n" +
    "module.exports = class FeedbackReporter {\n" +
    "  began = performance.now();\n" +
    "  starts = new Map();\n" +
    "  onTestBegin(test) { this.starts.set(test.id, performance.now() - this.began); }\n" +
    "  onBegin(config, suite) {\n" +
    "    if (!process.env.MOL_TEST_FEEDBACK_EVENTS) return;\n" +
    "    this.began = performance.now();\n" +
    "    const serial = [];\n" +
    "    const walk = (s) => { if (s._parallelMode === 'serial') { serial.push(s.allTests().map((t) => t.id)); return; } s.suites.forEach(walk); };\n" +
    "    walk(suite);\n" +
    "    fs.appendFileSync(process.env.MOL_TEST_FEEDBACK_EVENTS, JSON.stringify({selected: suite.allTests().map((t) => t.id), serial}) + '\\n');\n" +
    "  }\n" +
    "  onTestEnd(test, result) {\n" +
    "    if (!process.env.MOL_TEST_FEEDBACK_EVENTS) return;\n" +
    "    const timing = this.starts.has(test.id) ? {startedAfterMs: this.starts.get(test.id)} : {};\n" +
    "    if (result.status !== 'skipped' && result.status === test.expectedStatus) {\n" +
    "      fs.appendFileSync(process.env.MOL_TEST_FEEDBACK_EVENTS, JSON.stringify({id: test.id, passed: true, ...timing}) + '\\n');\n" +
    "      return;\n" +
    "    }\n" +
    "    if (result.status === 'skipped') {\n" +
    "      fs.appendFileSync(process.env.MOL_TEST_FEEDBACK_EVENTS, JSON.stringify({id: test.id, skipped: true, ...timing}) + '\\n');\n" +
    "      return;\n" +
    "    }\n" +
    "    if (result.status === test.expectedStatus || !['failed','timedOut'].includes(result.status)) return;\n" +
    "    const errors = result.errors || [];\n" +
    "    const error = errors.map(e => e.message || '').join('\\n');\n" +
    "    const location = [...errors].reverse().find(e => e.location)?.location || test.location;\n" +
    "    const attachment = result.attachments.find(a => a.name === 'error-context' && a.path);\n" +
    "    let rendered;\n" +
    "    if (attachment) try {\n" +
    "      const text = fs.readFileSync(attachment.path, 'utf8');\n" +
    "      const fence = String.fromCharCode(96).repeat(3);\n" +
    "      const yaml = text.split(fence + 'yaml\\n')[1];\n" +
    "      if (yaml) rendered = yaml.split(fence)[0].trim().slice(0, 2000);\n" +
    "      else {\n" +
    "        const section = text.split('# Page snapshot')[1];\n" +
    "        if (section) rendered = section.split(fence)[1]?.split('\\n').slice(1).join('\\n').trim().slice(0, 2000);\n" +
    "      }\n" +
    "    } catch {}\n" +
    "    fs.appendFileSync(process.env.MOL_TEST_FEEDBACK_EVENTS,\n" +
    "      JSON.stringify({id: test.id, ...timing, spec: location.file, line: location.line, error: error.slice(0, 6000), rendered}) + '\\n');\n" +
    "  }\n" +
    "};";

  public static NativeTestOutcomesResult NativeTestOutcomes(string text)
  {
    if (text.Length > 1_000_000) return new NativeTestOutcomesResult();
    var failed = new List<string>();
    var failedSet = new HashSet<string>(StringComparer.Ordinal);
    var passed = new List<string>();
    var passedSet = new HashSet<string>(StringComparer.Ordinal);
    var skipped = new List<string>();
    var skippedSet = new HashSet<string>(StringComparer.Ordinal);
    var tests = new List<NativeTimedOutcome>();
    List<string>? selected = null;
    var serial = new List<IReadOnlyList<string>>();

    var lines = text.Split('\n');
    for (var i = 0; i < lines.Length - 1; i++)
    {
      try
      {
        if (JsonNode.Parse(lines[i]) is not JsonObject ev) continue;
        if (ev["selected"] is JsonArray selArr)
        {
          selected = selArr.Where(x => IsValidTestId(x, out _)).Select(x => x!.GetValue<string>()).Take(1000).ToList();
          serial = [];
          if (ev["serial"] is JsonArray serArr)
          {
            foreach (var g in serArr)
            {
              if (g is not JsonArray gArr) continue;
              var items = gArr.Where(x => IsValidTestId(x, out _)).Select(x => x!.GetValue<string>()).Take(1000).ToList();
              if (items.Count > 1) serial.Add(items);
            }
          }
          continue;
        }
        if (!IsValidTestId(ev["id"], out var id)) continue;
        var isPassed = TryGetBool(ev["passed"], out var p) && p;
        var isSkipped = TryGetBool(ev["skipped"], out var sk) && sk;
        var hasErr = TryGetString(ev["error"], out _);
        if (isPassed) { if (passedSet.Add(id)) passed.Add(id); }
        else if (isSkipped) { if (skippedSet.Add(id)) skipped.Add(id); }
        else if (hasErr) { if (failedSet.Add(id)) failed.Add(id); }

        if (TryGetDouble(ev["startedAfterMs"], out var startedAfterMs) && startedAfterMs >= 0)
        {
          var status = isPassed ? "passed" : isSkipped ? "skipped" : hasErr ? "failed" : null;
          if (status is not null) tests.Add(new NativeTimedOutcome(id, status, startedAfterMs));
        }
      }
      catch { }
    }
    return new NativeTestOutcomesResult
    {
      Failed = failed,
      Passed = passed,
      Skipped = skipped,
      Selected = selected,
      Serial = serial,
      Tests = tests
    };
  }

  public static IReadOnlyList<PlaywrightFeedbackFailure> NativeFeedbackFailures(string text, IReadOnlyList<string> sourceFiles)
  {
    var outList = new List<PlaywrightFeedbackFailure>();
    if (text.Length > 1_000_000) return outList;
    var lines = text.Split('\n');
    for (var i = 0; i < lines.Length - 1; i++)
    {
      try
      {
        if (JsonNode.Parse(lines[i]) is not JsonObject ev) continue;
        if (!TryGetString(ev["spec"], out var spec) || !TryGetInt(ev["line"], out var line) || !TryGetString(ev["error"], out var rawErr))
          continue;
        var stripped = StripVtControlCharacters(rawErr);
        var error = RedactSecrets(stripped.Length > 6000 ? stripped[..6000] : stripped);
        string? locator = null;
        var m = Regex.Match(error, @"(?:Locator:\s*|waiting for )(locator\([^\n]+|getBy[^\n]+)");
        if (m.Success) locator = m.Groups[1].Value;
        else if ((m = Regex.Match(error, @"strict mode violation: ([^\n]+)")).Success) locator = m.Groups[1].Value;
        else if ((m = Regex.Match(error, @"(?:^|\n)((?:Error: )?expect\([^\n]+|AssertionError:[^\n]+)")).Success) locator = m.Groups[1].Value;
        else if ((m = Regex.Match(error, @"(?:^|\n)TimeoutError: ((?:page|locator)\.[\w.]+): Timeout \d+ms exceeded\.")).Success) locator = m.Groups[1].Value;
        else if (Regex.IsMatch(error, @"Test timeout of \d+ms exceeded\.") && (m = Regex.Match(error, @"(?:^|\n)Error: ((?:page|locator)\.[\w.]+):")).Success) locator = m.Groups[1].Value;

        var operation = locator ?? error.Split('\n').FirstOrDefault(l => l.Trim().Length > 0);
        if (string.IsNullOrEmpty(operation)) continue;
        string? rendered = null;
        if (TryGetString(ev["rendered"], out var rawRendered) && rawRendered.Length > 0)
          rendered = RedactSecrets(rawRendered.Length > 2000 ? rawRendered[..2000] : rawRendered);
        outList.Add(new PlaywrightFeedbackFailure
        {
          Spec = spec,
          Line = line,
          Error = error,
          Locator = operation,
          TestId = IsValidTestId(ev["id"], out var tid) ? tid : null,
          Rendered = rendered,
          SourceFiles = sourceFiles,
        });
      }
      catch { }
    }
    return outList;
  }

  private static List<string> RecordedTestIds(string text)
  {
    if (text.Length > 200_000) return [];
    try
    {
      if (JsonNode.Parse(text) is JsonObject obj && obj["failedTests"] is JsonArray arr)
      {
        return arr.Where(x => TryGetString(x, out var s) && s.Length <= 200).Select(x => x!.GetValue<string>()).ToList();
      }
    }
    catch { }
    return [];
  }

  private static string? FailedTestsRecord(IReadOnlyList<string> ids)
  {
    var distinct = new List<string>();
    var set = new HashSet<string>(StringComparer.Ordinal);
    foreach (var id in ids) if (set.Add(id)) distinct.Add(id);
    if (distinct.Count == 0) return null;
    var arr = new JsonArray();
    foreach (var id in distinct) arr.Add(id);
    return new JsonObject { ["status"] = "failed", ["failedTests"] = arr }.ToJsonString(RelaxedJson);
  }

  public static PlaywrightFeedbackController CreatePlaywrightFeedback(PlaywrightFeedbackOptions options)
  {
    var revision = 0;
    var stopped = false;
    string? root = null;
    List<string>? testRoots = null;
    var commands = new Dictionary<string, string>(StringComparer.Ordinal);
    var failing = new List<string>();
    var failingSet = new HashSet<string>(StringComparer.Ordinal);
    var outcomes = new Dictionary<string, PlaywrightFeedbackResult>(StringComparer.Ordinal);
    var failedRecords = new Dictionary<string, string>(StringComparer.Ordinal);
    var serialGroups = new Dictionary<string, List<List<string>>>(StringComparer.Ordinal);
    var revisionSources = new List<string>();
    var revisionSourcesSet = new HashSet<string>(StringComparer.Ordinal);
    Task<IReadOnlyList<PlaywrightFeedbackResult>>? checking = null;
    CancellationTokenSource? cancellation = null;

    void AddFailing(string p) { if (failingSet.Add(p)) failing.Add(p); }
    void RemoveFailing(string p) { if (failingSet.Remove(p)) failing.Remove(p); }
    bool SettledClean(PlaywrightFeedbackResult r) => r.Status is "passed" or "skipped";

    void LearnGroups(string path, PlaywrightFeedbackResult res)
    {
      if (res.SerialGroups is { Count: > 0 })
      {
        var existing = serialGroups.TryGetValue(path, out var g) ? (IReadOnlyList<IReadOnlyList<string>>)g : [];
        serialGroups[path] = JoinSerialGroups(existing, res.SerialGroups);
      }
    }

    string? Grouped(string path, IReadOnlyList<string> ids)
    {
      var groups = serialGroups.TryGetValue(path, out var g) ? (IReadOnlyList<IReadOnlyList<string>>)g : [];
      return FailedTestsRecord(WithSerialGroups(ids, groups));
    }

    void Remember(string path, PlaywrightFeedbackResult res)
    {
      var rec = res.LastRun is not null ? Grouped(path, RecordedTestIds(res.LastRun)) : null;
      if (rec is not null) failedRecords[path] = rec;
      else failedRecords.Remove(path);
    }

    void RememberSelection(string path, PlaywrightFeedbackResult res)
    {
      var failedNow = res.LastRun is not null ? RecordedTestIds(res.LastRun) : [];
      var passedNow = new HashSet<string>(res.PassedTests ?? [], StringComparer.Ordinal);
      if (failedNow.Count == 0 && passedNow.Count == 0) return;
      var hasKnown = failedRecords.TryGetValue(path, out var known);
      var combined = (hasKnown && known is not null ? RecordedTestIds(known).Where(id => !passedNow.Contains(id)) : [])
        .Concat(failedNow).ToList();
      var merged = Grouped(path, combined);
      if (merged is not null)
      {
        AddFailing(path);
        failedRecords[path] = merged;
      }
      else if (hasKnown)
      {
        RemoveFailing(path);
        failedRecords.Remove(path);
      }
    }

    void LearnProject(FeedbackProject project)
    {
      root = project.Root;
      testRoots = project.TestRoots?.Select(p => PosixPath.Resolve(p)).ToList();
      foreach (var spec in project.Specs)
      {
        var identity = new JsonArray(spec.Cwd, spec.Command).ToJsonString(RelaxedJson);
        if (commands.TryGetValue(spec.Path, out var prev) && prev != identity)
        {
          failedRecords.Remove(spec.Path);
          serialGroups.Remove(spec.Path);
          outcomes.Remove(spec.Path);
        }
        commands[spec.Path] = identity;
      }
    }

    Task<IReadOnlyList<PlaywrightFeedbackResult>> CheckAsync(PlaywrightFeedbackCheckOptions? checkOpts = null)
    {
      if (checking is not null) return checking;
      if (stopped) return Task.FromResult<IReadOnlyList<PlaywrightFeedbackResult>>([]);
      var failedOnly = checkOpts?.FailedOnly == true;
      if (failedOnly && failingSet.Count == 0) return Task.FromResult<IReadOnlyList<PlaywrightFeedbackResult>>([]);

      async Task<IReadOnlyList<PlaywrightFeedbackResult>> RunCheckAsync()
      {
        var version = revision;
        var cts = new CancellationTokenSource();
        cancellation = cts;
        var results = new List<PlaywrightFeedbackResult>();
        try
        {
          var project = await options.LoadAsync();
          if (stopped || cts.IsCancellationRequested || version != revision) return [];
          LearnProject(project);
          var paths = revisionSources.Select(p => !string.IsNullOrEmpty(project.Root) ? PosixPath.Resolve(project.Root, p) : p).ToList();
          var selected = SelectFeedbackSpecs(project, paths)
            .Where(x => !failedOnly || failingSet.Contains(x.Spec.Path))
            .Select((x, i) => (Item: x, Index: i))
            .OrderByDescending(x => failingSet.Contains(x.Item.Spec.Path) ? 1 : 0)
            .ThenBy(x => x.Index)
            .Select(x => x.Item)
            .ToList();

          foreach (var (spec, sourceFiles) in selected)
          {
            if (stopped || cts.IsCancellationRequested || version != revision) break;
            outcomes.TryGetValue(spec.Path, out var result);
            var stored = failedOnly && failedRecords.TryGetValue(spec.Path, out var st) ? st : null;
            var rec = stored is not null ? Grouped(spec.Path, RecordedTestIds(stored)) : null;
            var answered = false;
            if ((result is null || !SettledClean(result)) && rec is not null)
            {
              var known = await options.RunAsync(spec, sourceFiles, version, _ => { }, cts.Token, rec);
              LearnGroups(spec.Path, known);
              if (stopped || cts.IsCancellationRequested || version != revision) break;
              options.OnResult?.Invoke(known);
              if (known.Selection == "last-failed" && known.Status == "failed")
              {
                results.Add(known);
                AddFailing(spec.Path);
                Remember(spec.Path, known);
                continue;
              }
              if (known.Selection == "last-failed" && SettledClean(known))
              {
                results.Add(known);
                RemoveFailing(spec.Path);
                failedRecords.Remove(spec.Path);
                continue;
              }
              if (known.Selection == "last-failed")
              {
                failedRecords.Remove(spec.Path);
              }
              else
              {
                result = known;
                outcomes[spec.Path] = known;
                answered = true;
              }
            }
            if (result is null || (!answered && !SettledClean(result)))
            {
              result = await options.RunAsync(spec, sourceFiles, version, _ => { }, cts.Token, null);
              LearnGroups(spec.Path, result);
              if (stopped || cts.IsCancellationRequested || version != revision) break;
              options.OnResult?.Invoke(result);
              outcomes[spec.Path] = result;
            }
            results.Add(result);
            if (result.Status == "failed")
            {
              AddFailing(spec.Path);
              Remember(spec.Path, result);
              if (failedOnly) continue;
            }
            if (!SettledClean(result)) break;
            RemoveFailing(spec.Path);
            failedRecords.Remove(spec.Path);
          }
          if (stopped || cts.IsCancellationRequested || version != revision) return [];
          return results;
        }
        finally
        {
          if (ReferenceEquals(cancellation, cts)) cancellation = null;
          cts.Dispose();
        }
      }

      var active = new TaskCompletionSource<IReadOnlyList<PlaywrightFeedbackResult>>(TaskCreationOptions.RunContinuationsAsynchronously);
      checking = active.Task;
      _ = RunCheckAsync().ContinueWith(t =>
      {
        if (ReferenceEquals(checking, active.Task)) checking = null;
        if (t.IsFaulted) active.TrySetException(t.Exception!.InnerExceptions);
        else if (t.IsCanceled) active.TrySetCanceled();
        else active.TrySetResult(t.Result);
      }, TaskScheduler.Default);
      return active.Task;
    }

    return new PlaywrightFeedbackController
    {
      Changed = paths =>
      {
        if (stopped || paths.Count == 0) return;
        revision++;
        if (paths.Any(p =>
        {
          var abs = !string.IsNullOrEmpty(root) ? PosixPath.Resolve(root, p) : p;
          return commands.ContainsKey(abs) ||
            (testRoots?.Any(tr => tr == "/" || abs == tr || abs.StartsWith(tr + "/", StringComparison.Ordinal)) == true);
        }))
        {
          failedRecords.Clear();
          serialGroups.Clear();
        }
        foreach (var p in paths) if (revisionSourcesSet.Add(p)) revisionSources.Add(p);
        outcomes.Clear();
        if (checking is not null) cancellation?.Cancel();
      },
      CheckAsync = CheckAsync,
      FailingSpecs = () => [.. failing],
      Revision = () => revision,
      Record = (results, at) =>
      {
        if (stopped || at != revision) return;
        foreach (var res in results)
        {
          if (res.Status != "failed" && !SettledClean(res)) continue;
          LearnGroups(res.Spec, res);
          if (string.IsNullOrEmpty(res.Selection))
          {
            outcomes[res.Spec] = new PlaywrightFeedbackResult
            {
              Spec = res.Spec,
              Revision = revision,
              DurationMs = res.DurationMs,
              Status = res.Status,
              Failures = res.Failures,
              NativeStats = res.NativeStats,
              Reason = res.Reason,
              Tests = res.Tests,
              SelectedTests = res.SelectedTests,
              LastRun = res.LastRun,
              PassedTests = res.PassedTests,
              SerialGroups = res.SerialGroups,
              Selection = res.Selection
            };
          }
          else outcomes.Remove(res.Spec);

          if (!string.IsNullOrEmpty(res.Selection))
          {
            RememberSelection(res.Spec, res);
            if (res.Status == "failed" && string.IsNullOrEmpty(res.LastRun))
            {
              AddFailing(res.Spec);
              failedRecords.Remove(res.Spec);
            }
          }
          else if (res.Status == "failed")
          {
            AddFailing(res.Spec);
            Remember(res.Spec, res);
          }
          else
          {
            RemoveFailing(res.Spec);
            failedRecords.Remove(res.Spec);
          }
        }
      },
      CloseAsync = async () =>
      {
        stopped = true;
        cancellation?.Cancel();
        if (checking is not null) await checking;
      },
    };
  }

  public static async Task<IReadOnlyList<FeedbackSource>> ReadFeedbackSourcesAsync(
    IExecutionBackend backend,
    IReadOnlyList<string> sourceRoots,
    IReadOnlyList<string> suiteFiles)
  {
    if (sourceRoots.Count == 0 && suiteFiles.Count == 0) return [];
    var allPaths = new JsonArray();
    foreach (var p in sourceRoots) allPaths.Add(p);
    foreach (var p in suiteFiles) allPaths.Add(p);
    var program =
      "const fs=require('node:fs'),p=require('node:path');const seen=new Set(),out=[];let bytes=0;\n" +
      "const read=f=>{if(seen.has(f)||out.length>=1000||bytes>=4000000)return;seen.add(f);try{const s=fs.lstatSync(f);if(s.isSymbolicLink())return;if(s.isDirectory()){for(const n of fs.readdirSync(f))if(!['node_modules','.git','dist','build'].includes(n))read(p.join(f,n));}else if(/\\.[cm]?[jt]sx?$/.test(f)&&s.size<=250000){const content=fs.readFileSync(f,'utf8');bytes+=content.length;out.push({path:f,content});}}catch{}};\n" +
      $"for(const f of {allPaths.ToJsonString(RelaxedJson)})read(f);process.stdout.write(JSON.stringify(out));";
    var result = await backend.RunAsync($"node -e {ShellQuote(program)}", new ExecRunOptions { Timeout = 10_000 });
    if (result.ExitCode != 0) return [];
    try
    {
      if (JsonNode.Parse(result.Stdout) is not JsonArray arr) return [];
      var outList = new List<FeedbackSource>();
      foreach (var item in arr)
      {
        if (item is JsonObject fo && TryGetString(fo["path"], out var fp) && TryGetString(fo["content"], out var fc))
          outList.Add(new FeedbackSource(fp, fc));
      }
      return outList;
    }
    catch { return []; }
  }

  public static async Task<PlaywrightFeedbackResult> RunPlaywrightFeedbackAsync(
    IExecutionBackend backend,
    FeedbackSpec spec,
    IReadOnlyList<string> sourceFiles,
    int revision,
    RunPlaywrightFeedbackOptions options)
  {
    var sw = Stopwatch.StartNew();
    var rootDir = options.ScratchRoot ?? PosixPath.Join(backend.HostFs ? Path.GetTempPath().TrimEnd('/') : "/tmp", "molecule-playwright-feedback");
    var dir = PosixPath.Join(rootDir, Guid.NewGuid().ToString("D"));
    var reportPath = PosixPath.Join(dir, "report.json");
    var reporterPath = PosixPath.Join(dir, "feedback-reporter.cjs");
    var eventsPath = PosixPath.Join(dir, "failures.jsonl");
    var lastRunPath = PosixPath.Join(dir, "last-run.json");
    var known = options.LastFailed is null ? null : FailedTestsRecord(RecordedTestIds(options.LastFailed));
    var timeout = options.TimeoutMs ?? 120_000;
    var selection = known is not null ? "last-failed" : null;

    PlaywrightFeedbackResult Unavailable(string reason, PlaywrightReportStats? st = null) => new()
    {
      Spec = spec.Path,
      Revision = revision,
      DurationMs = sw.ElapsedMilliseconds,
      Status = "unavailable",
      Failures = [],
      Selection = selection,
      Reason = reason,
      NativeStats = st
    };

    var flags = new List<string>
    {
      $"--reporter={ShellQuote(reporterPath + ",json")}",
      "--workers=1",
      "--retries=0",
      $"--global-timeout={timeout}",
      $"--output={ShellQuote(PosixPath.Join(dir, "results"))}",
    };
    if (options.Foreground && known is null) flags.Add("--max-failures=1");
    if (known is not null) flags.Add("--last-failed");
    var nativeCmd = options.Command(flags);
    var cmd = $"export MOL_TEST_INTERNAL=1 PLAYWRIGHT_JSON_OUTPUT_FILE={ShellQuote(reportPath)} PLAYWRIGHT_LAST_RUN_OUTPUT_FILE={ShellQuote(lastRunPath)} MOL_TEST_FEEDBACK_EVENTS={ShellQuote(eventsPath)}; {nativeCmd}";

    try
    {
      if (options.CancellationToken.IsCancellationRequested)
      {
        return new PlaywrightFeedbackResult
        {
          Spec = spec.Path,
          Revision = revision,
          DurationMs = sw.ElapsedMilliseconds,
          Status = "cancelled",
          Failures = [],
          Selection = selection,
          Reason = "cancelled by host"
        };
      }
      await backend.RunAsync($"node -e {ShellQuote($"require('node:fs').mkdirSync({JsonSerializer.Serialize(dir, RelaxedJson)},{{recursive:true,mode:0o700}})")}", new ExecRunOptions { Timeout = 5_000 });
      await backend.WriteFileAsync(reporterPath, FeedbackReporterSource());
      if (known is not null) await backend.WriteFileAsync(lastRunPath, known);

      var dispatchedAt = sw.Elapsed.TotalMilliseconds;
      var result = await backend.RunAsync(cmd, new ExecRunOptions { Cwd = spec.Cwd, Timeout = timeout + 10_000, BudgetMs = timeout + 5_000 });

      var nativeFailures = new List<PlaywrightFeedbackFailure>();
      var failedIds = new List<string>();
      var passedIds = new List<string>();
      IReadOnlyList<string>? selectedIds = null;
      IReadOnlyList<IReadOnlyList<string>> serial = [];
      var testOutcomes = new List<FeedbackTestOutcome>();

      try
      {
        var evText = await backend.ReadFileAsync(eventsPath);
        var ended = NativeTestOutcomes(evText);
        foreach (var t in ended.Tests)
          testOutcomes.Add(new FeedbackTestOutcome(t.Id, t.Status, dispatchedAt + t.StartedAfterMs));
        failedIds.AddRange(ended.Failed);
        passedIds.AddRange(ended.Passed);
        if (ended.Selected is not null) { selectedIds = ended.Selected; serial = ended.Serial; }
        nativeFailures.AddRange(NativeFeedbackFailures(evText, sourceFiles));
      }
      catch { }

      string? lastRun = null;
      try { lastRun = FailedTestsRecord(WithSerialGroups(RecordedTestIds(await backend.ReadFileAsync(lastRunPath)), serial)); }
      catch { }

      string reportText;
      try { reportText = await backend.ReadFileAsync(reportPath); }
      catch
      {
        if (nativeFailures.Count > 0)
        {
          return new PlaywrightFeedbackResult
          {
            Spec = spec.Path,
            Revision = revision,
            DurationMs = sw.ElapsedMilliseconds,
            Status = "failed",
            Failures = nativeFailures,
            Selection = selection,
            LastRun = lastRun,
            PassedTests = known is not null && passedIds.Count > 0 ? passedIds : null,
            SerialGroups = serial.Count > 0 ? serial : null,
            Tests = testOutcomes,
            SelectedTests = selectedIds
          };
        }
        var rawOut = (!string.IsNullOrEmpty(result.Stderr) ? result.Stderr : result.Stdout).Trim();
        return Unavailable($"the native runner produced no JSON report: {RedactSecrets(JsSlice(rawOut, 0, 2000))}");
      }

      var report = SummarizePlaywrightReport(reportText, reportPath, RedactSecrets);
      if (nativeFailures.Count > 0)
      {
        return new PlaywrightFeedbackResult
        {
          Spec = spec.Path,
          Revision = revision,
          DurationMs = sw.ElapsedMilliseconds,
          Status = "failed",
          Failures = nativeFailures,
          NativeStats = report.Stats,
          Selection = selection,
          LastRun = lastRun,
          PassedTests = known is not null && passedIds.Count > 0 ? passedIds : null,
          SerialGroups = serial.Count > 0 ? serial : null,
          Tests = testOutcomes,
          SelectedTests = selectedIds
        };
      }

      var stats = report.Stats;
      if (report.Status == "complete" && stats is not null && result.ExitCode == 0 &&
        stats.Expected + stats.Unexpected + stats.Flaky == 0 && stats.Skipped > 0)
      {
        return new PlaywrightFeedbackResult
        {
          Spec = spec.Path,
          Revision = revision,
          DurationMs = sw.ElapsedMilliseconds,
          Status = "skipped",
          Failures = [],
          NativeStats = stats,
          Selection = selection,
          LastRun = lastRun,
          PassedTests = known is not null && passedIds.Count > 0 ? passedIds : null,
          SerialGroups = serial.Count > 0 ? serial : null,
          Tests = testOutcomes,
          SelectedTests = selectedIds,
          Reason = $"every selected test skipped itself ({stats.Skipped} skipped)"
        };
      }
      if (report.Status != "complete" || stats is null || stats.Expected + stats.Unexpected + stats.Flaky == 0)
      {
        var stderrLines = string.Join('\n', result.Stderr.Split('\n').Where(l => l.Trim().Length > 0 && !Regex.IsMatch(l.Trim(), @"^npm (?:warn|notice)\b", RegexOptions.IgnoreCase))).Trim();
        var detail = report.Reason ?? (stderrLines.Length > 0 ? stderrLines : stats is not null ? $"the runner executed no test ({stats.Skipped} skipped, exit code {result.ExitCode})" : "zero executed tests");
        return Unavailable($"the native runner did not complete every selected test: {RedactSecrets(JsSlice(detail, 0, 2000))}", stats);
      }
      if (result.ExitCode != 0 || stats.Unexpected > 0 || stats.Flaky > 0)
        return Unavailable("the native run failed outside a locator assertion");

      return new PlaywrightFeedbackResult
      {
        Spec = spec.Path,
        Revision = revision,
        DurationMs = sw.ElapsedMilliseconds,
        Status = "passed",
        Failures = [],
        NativeStats = stats,
        Selection = selection,
        LastRun = lastRun,
        PassedTests = known is not null && passedIds.Count > 0 ? passedIds : null,
        SerialGroups = serial.Count > 0 ? serial : null,
        Tests = testOutcomes,
        SelectedTests = selectedIds
      };
    }
    finally
    {
      try
      {
        await backend.RunAsync($"node -e {ShellQuote($"require('node:fs').rmSync({JsonSerializer.Serialize(dir, RelaxedJson)},{{recursive:true,force:true}})")}", new ExecRunOptions { Timeout = 5_000 });
      }
      catch { }
    }
  }

  // ── Trace Artifacts ─────────────────────────────────────────────────────────

  public const int MaxTraceArtifacts = 12;
  public const int MaxTracedRequests = 6;
  public const int MaxTracedConsole = 4;
  public const int MaxTracedActions = 40;
  public const int MaxTracedBodyChars = 300;
  private const int MaxTracedWebsocketChars = 600;
  public const int MaxTraceNoteTests = 5;
  private const int MaxCountMatches = 6;
  private const int MaxCountTextChars = 90;
  private const int MaxCountPathDepth = 4;
  public const int MaxTraceNoteRequests = 4;
  public const int TraceNoteLoopRepeats = 20;
  public const int TraceNoteUrlChars = 96;
  public const int TraceNoteSentChars = 160;
  public const int TraceNoteGotChars = 120;
  public const int TraceNoteLeadGotChars = 200;
  private const int TraceNoteFailureChars = 120;
  public const string DiagnosisTraceFlag = "--trace=retain-on-failure";

  public static string TraceArtifactsScript() =>
    $"\nconst fs = require('node:fs')\n" +
    "const path = require('node:path')\n" +
    "const zlib = require('node:zlib')\n\n" +
    "const ROOT = process.argv[2] || '/workspace'\n" +
    $"const MAX_TRACES = {MaxTraceArtifacts}\n" +
    $"const MAX_REQUESTS = {MaxTracedRequests}\n" +
    $"const MAX_NOTE = {MaxTraceNoteRequests}\n" +
    $"const MAX_CONSOLE = {MaxTracedConsole}\n" +
    $"const MAX_ACTIONS = {MaxTracedActions}\n" +
    $"const MAX_BODY = {MaxTracedBodyChars}\n" +
    $"const MAX_WS = {MaxTracedWebsocketChars}\n" +
    $"const LOOP_REPEATS = {TraceNoteLoopRepeats}\n" +
    $"const MAX_COUNT_MATCHES = {MaxCountMatches}\n" +
    $"const MAX_COUNT_TEXT = {MaxCountTextChars}\n" +
    $"const MAX_COUNT_PATH_DEPTH = {MaxCountPathDepth}\n" +
    TraceArtifactsScriptBody;

  private static TraceRequest? ParseTraceRequest(JsonNode? node)
  {
    if (node is not JsonObject r) return null;
    var status = TryGetInt(r["status"], out var st) ? st : 0;
    return new TraceRequest
    {
      Method = TryGetString(r["method"], out var m) ? m : "",
      Path = TryGetString(r["path"], out var p) ? p : "",
      Status = status,
      Failure = AsNonEmptyString(r["failure"]),
      Sent = AsNonEmptyString(r["sent"]),
      Got = AsNonEmptyString(r["got"]),
      Type = AsNonEmptyString(r["type"]),
      StartedAt = TryGetDouble(r["startedAt"], out var sa) ? sa : null,
      SentAuthorization = TryGetBool(r["sentAuthorization"], out var saz) && saz ? true : null,
      Authorization = AsNonEmptyString(r["authorization"]),
      SentCookie = TryGetBool(r["sentCookie"], out var sc) && sc ? true : null,
      Context = AsNonEmptyString(r["context"]),
      PageId = AsNonEmptyString(r["pageId"]),
    };
  }

  private static TraceTimeoutTiming? ParseTimeoutTiming(JsonNode? node)
  {
    if (node is not JsonObject r) return null;
    if (!TryGetDouble(r["budgetMs"], out var budgetMs) || budgetMs <= 0) return null;
    if (!TryGetDouble(r["responseWaitMs"], out var waitMs) || waitMs < budgetMs * 0.5 || waitMs > budgetMs) return null;
    if (r["slowest"] is not JsonArray arr || arr.Count == 0 || arr.Count > 3) return null;
    var slowest = new List<TraceTimeoutSlowest>();
    var anyOverSec = false;
    foreach (var item in arr)
    {
      if (item is not JsonObject s) return null;
      if (!TryGetString(s["method"], out var method) || !TryGetString(s["path"], out var path)) return null;
      if (!TryGetInt(s["status"], out var status) || status < 200 || status >= 400) return null;
      if (!TryGetDouble(s["waitMs"], out var w) || w < 0) return null;
      if (!TryGetDouble(s["totalMs"], out var t) || t < w || t > budgetMs + 1) return null;
      if (w >= 1000) anyOverSec = true;
      slowest.Add(new TraceTimeoutSlowest { Method = method, Path = path, Status = status, WaitMs = w, TotalMs = t });
    }
    if (!anyOverSec) return null;
    return new TraceTimeoutTiming { BudgetMs = budgetMs, ResponseWaitMs = waitMs, Slowest = slowest };
  }

  private static TraceMissingText? ParseMissingText(JsonNode? node)
  {
    if (node is not JsonObject r) return null;
    var text = AsNonEmptyString(r["text"]);
    var method = AsNonEmptyString(r["method"]);
    var path = AsNonEmptyString(r["path"]);
    if (text is null || method is null || path is null) return null;
    return new TraceMissingText { Text = text, Method = method, Path = path, Dropped = TryGetBool(r["dropped"], out var d) && d ? true : null };
  }

  private static TraceReadContradiction? ParseReadContradiction(JsonNode? node)
  {
    if (node is not JsonObject r) return null;
    var field = AsNonEmptyString(r["field"]);
    if (field is null || !TryGetBool(r["writeValue"], out var wv) || !TryGetBool(r["readValue"], out var rv)) return null;
    var write = ParseTraceRequest(r["write"]);
    var read = ParseTraceRequest(r["read"]);
    if (write is null || read is null) return null;
    return new TraceReadContradiction { Field = field, WriteValue = wv, ReadValue = rv, Write = write, Read = read };
  }

  private static TraceHiddenBox? ParseHiddenBox(JsonNode? node)
  {
    if (node is not JsonObject r) return null;
    var locator = AsNonEmptyString(r["locator"]);
    var tag = AsNonEmptyString(r["tag"]);
    if (locator is null || tag is null) return null;
    TraceHiddenBoxImage? image = null;
    if (r["image"] is JsonObject imgObj)
    {
      image = new TraceHiddenBoxImage
      {
        Src = AsNonEmptyString(imgObj["src"]),
        Width = AsNonEmptyString(imgObj["width"]),
        Height = AsNonEmptyString(imgObj["height"]),
        Style = AsNonEmptyString(imgObj["style"]),
        ClassName = AsNonEmptyString(imgObj["className"]),
        Alt = AsNonEmptyString(imgObj["alt"]),
      };
    }
    return new TraceHiddenBox
    {
      Locator = locator,
      Tag = tag,
      Style = AsNonEmptyString(r["style"]),
      Image = image,
      Empty = TryGetBool(r["empty"], out var e) && e ? true : null,
    };
  }

  private static TraceCountMismatch? ParseCountMismatch(JsonNode? node)
  {
    if (node is not JsonObject r) return null;
    var locator = AsNonEmptyString(r["locator"]);
    if (locator is null || !TryGetDouble(r["expected"], out var exp) || !TryGetDouble(r["received"], out var rec)) return null;
    if (!TryGetString(r["source"], out var src) || (src != "assertion" && src != "locator-count")) return null;
    List<TraceCountMatch>? matched = null;
    if (r["matched"] is JsonArray arr)
    {
      var list = new List<TraceCountMatch>();
      foreach (var item in arr)
      {
        if (item is not JsonObject mo) continue;
        var tag = AsNonEmptyString(mo["tag"]);
        if (tag is null) continue;
        list.Add(new TraceCountMatch
        {
          Tag = tag,
          Classes = AsNonEmptyString(mo["classes"]),
          Text = AsNonEmptyString(mo["text"]),
          Path = AsNonEmptyString(mo["path"]),
          InForm = TryGetBool(mo["inForm"], out var inf) && inf ? true : null,
        });
      }
      if (list.Count > 0) matched = list;
    }
    var unreadable = TryGetString(r["unreadable"], out var un) &&
      un is "unsupported-selector" or "no-snapshot" or "count-mismatch" or "browser-unavailable" ? un : null;
    var matchedFrom = TryGetString(r["matchedFrom"], out var mf) &&
      mf is "snapshot-targets" or "selector-replay" ? mf : null;
    return new TraceCountMismatch
    {
      Locator = locator,
      Selector = AsNonEmptyString(r["selector"]),
      Expected = exp,
      Received = rec,
      Source = src,
      Matched = matched,
      MatchedTotal = TryGetDouble(r["matchedTotal"], out var mt) ? mt : null,
      MatchedFrom = matchedFrom,
      Unreadable = unreadable,
    };
  }

  private static TraceLastAction? ParseLastAction(JsonNode? node)
  {
    if (node is not JsonObject r) return null;
    if (!TryGetString(r["api"], out var api) || !TryGetDouble(r["start"], out var start)) return null;
    double? end = TryGetDouble(r["end"], out var e) ? e : null;
    var reqs = new List<TraceRequest>();
    if (r["requests"] is JsonArray arr)
    {
      foreach (var item in arr)
      {
        var req = ParseTraceRequest(item);
        if (req is not null) reqs.Add(req);
      }
    }
    return new TraceLastAction
    {
      Api = api,
      Start = start,
      End = end,
      Requests = reqs,
      PageBefore = TryGetString(r["pageBefore"], out var pb) ? pb : null,
      PageAfter = TryGetString(r["pageAfter"], out var pa) ? pa : null,
    };
  }

  private static List<TraceRequestRepeat> ParseRepeated(JsonNode? node)
  {
    var outList = new List<TraceRequestRepeat>();
    if (node is not JsonArray arr) return outList;
    foreach (var item in arr)
    {
      if (item is not JsonObject r) continue;
      if (!TryGetString(r["method"], out var method) || !TryGetString(r["path"], out var path)) continue;
      if (!TryGetInt(r["count"], out var count) || count < 2) continue;
      outList.Add(new TraceRequestRepeat
      {
        Method = method,
        Path = path,
        Count = count,
        Status = TryGetInt(r["status"], out var st) && st > 0 ? st : null,
        Type = AsNonEmptyString(r["type"]),
        Ms = TryGetDouble(r["ms"], out var ms) && ms >= 0 ? ms : null,
      });
    }
    return outList;
  }

  public static IReadOnlyList<TraceArtifact> ParseTraceArtifacts(string stdout)
  {
    var outList = new List<TraceArtifact>();
    foreach (var line in stdout.Split('\n'))
    {
      if (!line.StartsWith("TRACE ", StringComparison.Ordinal)) continue;
      try
      {
        if (JsonNode.Parse(line["TRACE ".Length..]) is not JsonObject raw) continue;
        var reqs = new List<TraceRequest>();
        if (raw["requests"] is JsonArray rArr)
        {
          foreach (var x in rArr) { var pr = ParseTraceRequest(x); if (pr is not null) reqs.Add(pr); }
        }
        var consoleList = new List<string>();
        if (raw["console"] is JsonArray cArr)
        {
          foreach (var x in cArr) consoleList.Add(TryGetString(x, out var cs) ? cs : (x?.ToJsonString(RelaxedJson) ?? ""));
        }
        var actions = new List<TraceActionEntry>();
        if (raw["actions"] is JsonArray aArr)
        {
          foreach (var x in aArr)
          {
            if (x is not JsonObject ao || !TryGetString(ao["api"], out var api) || !TryGetDouble(ao["start"], out var st)) continue;
            actions.Add(new TraceActionEntry
            {
              Api = api,
              Start = st,
              End = TryGetDouble(ao["end"], out var en) ? en : null,
              Context = TryGetString(ao["context"], out var ctx) ? ctx : null,
              PageId = TryGetString(ao["pageId"], out var pid) ? pid : null,
              FrameId = TryGetString(ao["frameId"], out var fid) ? fid : null,
              Selector = AsNonEmptyString(ao["selector"]),
              Value = TryGetString(ao["value"], out var val) ? val : null,
            });
          }
        }
        List<TraceOtherContext>? otherContexts = null;
        if (raw["otherContexts"] is JsonArray ocArr)
        {
          var list = new List<TraceOtherContext>();
          foreach (var x in ocArr)
          {
            if (x is not JsonObject co || !TryGetString(co["context"], out var cname)) continue;
            var creqs = new List<TraceRequest>();
            if (co["requests"] is JsonArray crArr)
              foreach (var cr in crArr) { var pr = ParseTraceRequest(cr); if (pr is not null) creqs.Add(pr); }
            list.Add(new TraceOtherContext { Context = cname, Requests = creqs });
          }
          if (list.Count > 0) otherContexts = list;
        }
        var rep = ParseRepeated(raw["repeated"]);
        outList.Add(new TraceArtifact
        {
          Spec = TryGetString(raw["spec"], out var sp) ? sp : null,
          Line = TryGetInt(raw["line"], out var ln) ? ln : 0,
          Dir = AsNonEmptyString(raw["dir"]),
          Requests = reqs,
          Lead = ParseTraceRequest(raw["lead"]),
          LastAction = ParseLastAction(raw["lastAction"]),
          Console = consoleList,
          Actions = actions,
          OtherContexts = otherContexts,
          Unattributed = TryGetBool(raw["unattributed"], out var ua) && ua ? true : null,
          MissingText = ParseMissingText(raw["missingText"]),
          ReadContradiction = ParseReadContradiction(raw["readContradiction"]),
          HiddenBox = ParseHiddenBox(raw["hiddenBox"]),
          CountMismatch = ParseCountMismatch(raw["countMismatch"]),
          Repeated = rep.Count > 0 ? rep : null,
          TimeoutTiming = ParseTimeoutTiming(raw["timeoutTiming"]),
        });
      }
      catch { continue; }
    }
    return outList;
  }

  private static string TraceWhereOf(TraceArtifact item) =>
    string.IsNullOrEmpty(item.Spec) ? "a failing test" : (item.Line > 0 ? $"{item.Spec}:{item.Line}" : item.Spec);

  private static string TraceBodyLine(string text, int max)
  {
    var oneLine = Regex.Replace(text, @"\s+", " ").Trim();
    return oneLine.Length > max ? oneLine[..max] + "\u2026" : oneLine;
  }

  private static string TraceRequestLabel(TraceRequest request)
  {
    var url = request.Path.Length > TraceNoteUrlChars ? request.Path[..TraceNoteUrlChars] + "\u2026" : request.Path;
    return $"{request.Method} {url}";
  }

  private static string TraceRequestWithBody(TraceRequest request, int gotChars)
  {
    var status = request.Status > 0
      ? request.Status.ToString(CultureInfo.InvariantCulture)
      : !string.IsNullOrEmpty(request.Failure)
        ? $"no response ({TraceBodyLine(RedactSecrets(request.Failure), TraceNoteFailureChars)})"
        : "no response";
    var sent = !string.IsNullOrEmpty(request.Sent) ? $" sent {TraceBodyLine(RedactSecrets(request.Sent), TraceNoteSentChars)}" : "";
    var got = !string.IsNullOrEmpty(request.Got) ? $" got {TraceBodyLine(RedactSecrets(request.Got), gotChars)}" : "";
    return $"{TraceRequestLabel(request)} \u2192 {status}{sent}{got}";
  }

  private static string TraceRequestLine(TraceRequest request) => TraceRequestWithBody(request, TraceNoteGotChars);

  private static bool SameTracePath(string a, string b)
  {
    var aParts = a.Split('/', StringSplitOptions.RemoveEmptyEntries);
    var bParts = b.Split('/', StringSplitOptions.RemoveEmptyEntries);
    if (aParts.Length != bParts.Length) return false;
    for (var i = 0; i < aParts.Length; i++)
    {
      if (aParts[i] != bParts[i] && !aParts[i].StartsWith(':') && !bParts[i].StartsWith(':')) return false;
    }
    return true;
  }

  private sealed class NoteRequestEntry
  {
    public required TraceRequest Request { get; init; }
    public int Count { get; set; }
    public double? Ms { get; init; }
  }

  private static List<NoteRequestEntry> CollapseTraceRequests(IReadOnlyList<TraceRequest> requests, IReadOnlyList<TraceRequestRepeat>? repeated)
  {
    var counts = new Dictionary<string, (int Count, double? Ms)>(StringComparer.Ordinal);
    if (repeated is not null)
    {
      foreach (var g in repeated) counts[$"{g.Method} {g.Path}"] = (g.Count, g.Ms);
    }
    var outList = new List<NoteRequestEntry>();
    var seen = new Dictionary<string, NoteRequestEntry>(StringComparer.Ordinal);
    foreach (var req in requests)
    {
      var key = $"{req.Method} {req.Path}";
      if (seen.TryGetValue(key, out var existing))
      {
        if (!counts.ContainsKey(key)) existing.Count += 1;
        continue;
      }
      var hasTraced = counts.TryGetValue(key, out var traced);
      var entry = new NoteRequestEntry
      {
        Request = req,
        Count = Math.Max(hasTraced ? traced.Count : 1, 1),
        Ms = hasTraced ? traced.Ms : null,
      };
      seen[key] = entry;
      outList.Add(entry);
    }
    return outList;
  }

  private static string ShownTraceRequest(NoteRequestEntry shown, int? gotChars = null)
  {
    var line = gotChars is null ? TraceRequestLine(shown.Request) : TraceRequestWithBody(shown.Request, gotChars.Value);
    if (shown.Count <= 1) return line;
    var span = shown.Ms is null ? "" : $" (in {(shown.Ms.Value / 1000.0).ToString("F1", CultureInfo.InvariantCulture)} s)";
    return $"{line} \u00D7{shown.Count}{span}";
  }

  private static string RequestLoopSentence(TraceRequestRepeat group, string? file) =>
    $"`{group.Method} {group.Path}` was sent {group.Count.ToString("N0", CultureInfo.GetCultureInfo("en-US"))} times " +
    "in this test \u2014 a render loop: an effect whose dependency changes on every render (an " +
    "object/array/function created in render, or state the effect itself sets) re-fetches " +
    $"forever; read {(file is null ? "the component that fetches it." : $"`{file}`.")}";

  private static string? TraceCallSiteOf(TraceRequestRepeat group, IReadOnlyList<TraceCallSite>? callSites)
  {
    if (callSites is null) return null;
    var exact = callSites.FirstOrDefault(s => s.Method == group.Method && s.Path == group.Path);
    if (exact is not null) return exact.File;
    return callSites.FirstOrDefault(s => s.Method == group.Method && SameTracePath(s.Path, group.Path))?.File;
  }

  private static string TraceRequestKey(TraceRequest r) => $"{r.Method} {r.Path} {r.Status}";

  private static string ActionClock(TraceArtifact item, double start)
  {
    if (item.Actions.Count == 0 || !double.IsFinite(item.Actions[0].Start) || start < item.Actions[0].Start)
      return $"{Math.Round(start, MidpointRounding.AwayFromZero).ToString("F0", CultureInfo.InvariantCulture)} ms";
    return $"+{((start - item.Actions[0].Start) / 1000.0).ToString("F1", CultureInfo.InvariantCulture)} s";
  }

  private static bool WrappedInData(string text)
  {
    try
    {
      if (JsonNode.Parse(text) is JsonObject obj)
        return obj.Count == 1 && obj.ContainsKey("data");
      return false;
    }
    catch
    {
      return Regex.IsMatch(text.Trim(), @"^\{\s*""data""\s*:");
    }
  }

  private static readonly Regex StaticAssetPathRx = new(@"^/(?:sw|service-worker)\.js(?:[?#]|$)|/manifest\.webmanifest(?:[?#]|$)|/favicon[^/]*(?:[?#]|$)|/fonts?/", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  private static readonly Regex ShellFilePathRx = new(@"^/workbox-[^/]*\.js(?:[?#]|$)|^/icons/|^/(?:apple-touch-icon|og-image|splash)[^/]*(?:[?#]|$)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  private static readonly Regex StaticAssetDirRx = new(@"^/(?:assets|@vite|__mol)/", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  private static readonly HashSet<string> StaticAssetTypes = ["font", "image", "stylesheet", "script", "manifest"];
  private static readonly Regex RequestCancelledRx = new(@"\b(?:net::ERR_ABORTED|NS_BINDING_ABORTED|AbortError)\b|^(?:aborted|cancelled|canceled)$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

  private static string TraceRequestPath(TraceRequest request)
  {
    var url = request.Path ?? "";
    try
    {
      var uri = Uri.TryCreate(url, UriKind.Absolute, out var abs) ? abs : new Uri(new Uri("http://trace.local"), url);
      return uri.AbsolutePath;
    }
    catch
    {
      var idx = url.IndexOfAny(['?', '#']);
      return idx >= 0 ? url[..idx] : url;
    }
  }

  public static bool IsStaticAssetRequest(TraceRequest request)
  {
    if (request.Type == "document") return false;
    if (request.Type is not null && StaticAssetTypes.Contains(request.Type)) return true;
    var path = TraceRequestPath(request);
    return StaticAssetPathRx.IsMatch(path) || StaticAssetDirRx.IsMatch(path) || ShellFilePathRx.IsMatch(path);
  }

  private static bool RecordedRequestFailure(TraceRequest request)
  {
    var f = request.Failure?.Trim();
    return !string.IsNullOrEmpty(f) && !RequestCancelledRx.IsMatch(f);
  }

  public static bool FailedRequest(TraceRequest request)
  {
    if (IsStaticAssetRequest(request) && request.Status == 404) return false;
    return request.Status >= 400 || (request.Status <= 0 && RecordedRequestFailure(request));
  }

  public static bool UnansweredRequest(TraceRequest request)
  {
    if (IsStaticAssetRequest(request)) return false;
    return request.Status <= 0 && !RecordedRequestFailure(request);
  }

  public static bool StalledDocumentSubresource(TraceRequest request)
  {
    if (request.Status > 0 || request.Failure is not null) return false;
    if (request.Type is "document" or "font" or "manifest") return false;
    if (StaticAssetPathRx.IsMatch(TraceRequestPath(request))) return false;
    return IsStaticAssetRequest(request);
  }

  private const int RecurrenceLineWindow = 40;

  private static (string File, int Line) SplitTraceLocation(string location)
  {
    var trimmed = Regex.Replace(location.Trim(), @"^\./", "");
    var m = Regex.Match(trimmed, @"^(.*):(\d+)$");
    return m.Success ? (m.Groups[1].Value, int.Parse(m.Groups[2].Value, CultureInfo.InvariantCulture)) : (trimmed, 0);
  }

  private static bool SameLocationFile(string left, string right) =>
    left == right || left.EndsWith("/" + right, StringComparison.Ordinal) || right.EndsWith("/" + left, StringComparison.Ordinal);

  private static bool RepeatsEarlierFailure(TraceArtifact item, IReadOnlyList<string> earlier)
  {
    if (item.Spec is null) return false;
    foreach (var loc in earlier)
    {
      var (file, line) = SplitTraceLocation(loc);
      if (!SameLocationFile(item.Spec, file)) continue;
      if (item.Line == 0 || line == 0) return true;
      if (line <= item.Line && item.Line - line <= RecurrenceLineWindow) return true;
    }
    return false;
  }

  private static readonly HashSet<string> NavigationOperations = ["goto", "waitForURL", "waitForLoadState", "reload"];

  private static string? NavigationMethodOf(string? operation)
  {
    if (operation is null) return null;
    var method = operation[(operation.LastIndexOf('.') + 1)..];
    return NavigationOperations.Contains(method) ? method : null;
  }

  private static TraceRunFailure? RunFailureOf(TraceArtifact item, IReadOnlyList<TraceRunFailure> failures)
  {
    if (item.Spec is null) return null;
    foreach (var f in failures)
    {
      if (!SameLocationFile(item.Spec, f.Spec)) continue;
      if (item.Line < f.Line) continue;
      if (item.Line - f.Line <= RecurrenceLineWindow) return f;
    }
    return null;
  }

  private static string FailureWhereOf(TraceArtifact item, IReadOnlyList<TraceRunFailure> failures)
  {
    if (item.Spec is null) return TraceWhereOf(item);
    var reported = RunFailureOf(item, failures);
    if (reported is null)
    {
      var sameFile = failures.Where(f => SameLocationFile(item.Spec, f.Spec)).ToList();
      if (sameFile.Count == 1) reported = sameFile[0];
    }
    if (reported is null) return TraceWhereOf(item);
    return reported.Line > 0 ? $"{reported.Spec}:{reported.Line}" : reported.Spec;
  }

  private sealed record StalledNavInfo(string Reported, TraceActionEntry Wait, List<TraceRequest> Assets, double? BudgetMs);

  private static StalledNavInfo? StalledNavigationOf(TraceArtifact item, TraceRunReport report)
  {
    var failure = RunFailureOf(item, report.Failures ?? []);
    if (failure is null) return null;
    var method = NavigationMethodOf(failure.Operation);
    if (method is null) return null;
    TraceActionEntry? wait = null;
    foreach (var action in item.Actions)
    {
      if (!action.Api.EndsWith("." + method, StringComparison.Ordinal)) continue;
      if (wait is null || action.Start > wait.Start) wait = action;
    }
    if (wait is null || wait.End is not null) return null;
    var assets = item.Requests.Where(r => StalledDocumentSubresource(r) && r.StartedAt is not null && r.StartedAt.Value >= wait.Start - 1).ToList();
    if (assets.Count == 0) return null;
    return new StalledNavInfo(failure.Operation ?? wait.Api, wait, assets, failure.BudgetMs);
  }

  private static bool TraceRowEvidence(TraceArtifact item, TraceRunReport report) =>
    item.HiddenBox is not null ||
    item.CountMismatch is not null ||
    item.Console.Count > 0 ||
    item.Requests.Any(r => !IsStaticAssetRequest(r) && !UnansweredRequest(r)) ||
    StalledNavigationOf(item, report) is not null;

  private static int TraceRowTier(TraceArtifact item, IReadOnlyList<string> earlier, TraceRunReport report)
  {
    if (item.Requests.Any(FailedRequest)) return 0;
    if (StalledNavigationOf(item, report) is not null) return 0;
    if (RepeatsEarlierFailure(item, earlier)) return 1;
    return 2;
  }

  private static readonly Regex NetworkErrorRx = new(@"\bnet::ERR_[A-Z0-9_]+\b");

  private static bool NavigationNeverFinished(TraceArtifact item) =>
    item.Actions.Any(a => Regex.IsMatch(a.Api, @"\.goto$") && a.End is null);

  private static (string Error, string Where)? TransportFailureOf(IReadOnlyList<TraceArtifact> items)
  {
    foreach (var item in items)
    {
      var doc = item.Requests.FirstOrDefault(r => r.Type == "document");
      var failed = item.Requests.FirstOrDefault(r => RecordedRequestFailure(r) && r.Failure is not null && NetworkErrorRx.IsMatch(r.Failure));
      if (failed is not null)
      {
        var m = NetworkErrorRx.Match(failed.Failure!);
        return (m.Success ? m.Value : failed.Failure!, failed.Path);
      }
      foreach (var line in item.Console)
      {
        var m = NetworkErrorRx.Match(line);
        if (m.Success && !RequestCancelledRx.IsMatch(m.Value))
          return (m.Value, doc?.Path ?? (item.Requests.Count > 0 ? item.Requests[0].Path : "the page"));
      }
    }
    return null;
  }

  private static string? SameOriginPath(TraceRequest request)
  {
    var p = request.Path ?? "";
    var idx = p.IndexOfAny(['?', '#']);
    var raw = idx >= 0 ? p[..idx] : p;
    if (!raw.StartsWith('/') || raw == "/") return null;
    return raw.TrimEnd('/');
  }

  private static bool IsApiPath(string path, IReadOnlyList<string> prefixes)
  {
    var list = prefixes.Count == 0 ? (IReadOnlyList<string>)["/api"] : prefixes;
    return list.Any(prefix =>
    {
      var b = prefix.EndsWith('/') ? prefix[..^1] : prefix;
      return path == b || path.StartsWith(b + "/", StringComparison.Ordinal);
    });
  }

  private static readonly Regex CredentialExchangePathRx = new(@"(?:^|/)(?:login|log-in|signin|sign-in|register|signup|sign-up|token)(?:/|$)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  private static readonly Regex CredentialFieldRx = new(@"""(?:password|credentials|grant_type|refresh_token)""\s*:", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  private static readonly Regex CredentialIdentityRx = new(@"""(?:email|username)""\s*:", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

  public static bool IsCredentialExchangePath(string path, IReadOnlyList<string>? authEndpoints = null)
  {
    var idx = path.IndexOfAny(['?', '#']);
    var clean = (idx >= 0 ? path[..idx] : path).TrimEnd('/');
    if (clean.Length == 0) return false;
    if (authEndpoints is not null)
    {
      foreach (var endpoint in authEndpoints)
      {
        var named = "/" + endpoint.Trim('/');
        if (named.Length > 1 && (clean == named || clean.EndsWith(named, StringComparison.Ordinal)))
          return true;
      }
    }
    return CredentialExchangePathRx.IsMatch(clean);
  }

  private static bool IsCredentialExchange(TraceRequest request, IReadOnlyList<string> authEndpoints)
  {
    if (request.Method != "POST") return false;
    var path = SameOriginPath(request);
    if (path is null) return false;
    if (IsCredentialExchangePath(path, authEndpoints)) return true;
    if (string.IsNullOrEmpty(request.Sent)) return false;
    var text = JsSlice(request.Sent, 0, MaxTracedBodyChars);
    if (!CredentialFieldRx.IsMatch(text)) return false;
    return CredentialIdentityRx.IsMatch(text) || Regex.IsMatch(text, @"""(?:credentials|grant_type|refresh_token)""\s*:", RegexOptions.IgnoreCase);
  }

  private static bool IsLogoutRequest(TraceRequest request) =>
    request.Method == "POST" && Regex.IsMatch(TraceRequestPath(request), @"/(?:users/)?logout$", RegexOptions.IgnoreCase);

  private static string LogoutIgnoredSentence(TraceRequest request, string? pageUrl)
  {
    var where = pageUrl is null ? "The page" : $"`{pageUrl}`";
    return
      $"The {request.Status} on `{TraceRequestLabel(request)}` is ignored by the auth client \u2014 " +
      "`logout()` catches that call and clears the session in `finally` (`@molecule/app-auth`), so " +
      "the request is not what broke the test and the API is not the fix; do not add or change a " +
      $"logout route. {where} stayed on the same URL: the page has to navigate itself after " +
      "`logout()` (call `navigate('/')`, or the route the suite waits for) in the handler that signs out.";
  }

  private static List<string> KnownApiPrefixes(IReadOnlyList<TraceArtifact> items, IReadOnlyList<string> apiPrefixes)
  {
    var paths = items.SelectMany(i => i.Requests.Select(SameOriginPath).Where(p => p is not null).Select(p => p!)).ToList();
    var traced = new HashSet<string>(StringComparer.Ordinal);
    foreach (var longer in paths)
    {
      foreach (var shorter in paths)
      {
        if (longer == shorter || shorter.Length < 2 || !longer.EndsWith(shorter, StringComparison.Ordinal)) continue;
        var prefix = longer[..(longer.Length - shorter.Length)];
        if (Regex.IsMatch(prefix, @"^/[^/]+$")) traced.Add(prefix);
      }
    }
    var sortedTraced = traced.OrderBy(p => p, StringComparer.Ordinal).ToList();
    var combined = new List<string>();
    var seen = new HashSet<string>(StringComparer.Ordinal);
    foreach (var p in apiPrefixes.Concat(sortedTraced))
    {
      var norm = "/" + p.Trim('/');
      if (norm != "/" && seen.Add(norm)) combined.Add(norm);
    }
    return combined;
  }

  private static readonly Regex AbsoluteUrlRx = new(@"^[a-z][a-z0-9+.-]*://", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

  private static string? AppOriginOfTarget(string target)
  {
    var text = target.Trim();
    try
    {
      if (AbsoluteUrlRx.IsMatch(text))
      {
        var u = new Uri(text);
        return u.GetLeftPart(UriPartial.Authority);
      }
      if (Regex.IsMatch(text, @"^[a-z0-9.-]+(?::\d+)?$", RegexOptions.IgnoreCase))
      {
        var u = new Uri($"https://{text}");
        return u.GetLeftPart(UriPartial.Authority);
      }
    }
    catch { }
    return null;
  }

  private static string MissingTextSentence(TraceMissingText missing) =>
    missing.Dropped != true
      ? $"The response {missing.Method} {missing.Path} contained \"{missing.Text}\"."
      : $"The API returned \"{missing.Text}\" (in {missing.Method} {missing.Path}), but the page did " +
        "not render it \u2014 the page drops it before rendering (a slice/filter/limit in the component " +
        "that renders that list); find where that response is mapped.";

  private static string? FieldNameOfSelector(string selector)
  {
    var quoted = Regex.Match(selector, @"\[\s*name\s*=\s*([""'])((?:(?!\1).)*)\1\s*\]");
    if (quoted.Success) return quoted.Groups[2].Value.Length == 0 ? null : quoted.Groups[2].Value;
    var bare = Regex.Match(selector, @"\[\s*name\s*=\s*([^\s\]]+)\s*\]");
    return bare.Success ? bare.Groups[1].Value : null;
  }

  private static bool BodyCarriesEmptyField(string sent, string key)
  {
    JsonNode? parsed;
    try { parsed = JsonNode.Parse(sent); }
    catch { return false; }
    bool? Read(JsonNode? value, int level)
    {
      if (level > 4 || value is null) return null;
      if (value is JsonArray arr)
      {
        foreach (var item in arr) { var f = Read(item, level + 1); if (f is not null) return f; }
        return null;
      }
      if (value is JsonObject obj)
      {
        if (obj.ContainsKey(key))
          return obj[key] is null || (TryGetString(obj[key], out var s) && s == "");
        foreach (var kv in obj) { var f = Read(kv.Value, level + 1); if (f is not null) return f; }
      }
      return null;
    }
    return Read(parsed, 0) == true;
  }

  private sealed record FormResetEvidence(string Value, string Selector, string Field, TraceRequest Request);

  private static FormResetEvidence? FormResetOf(TraceArtifact item)
  {
    var requests = (item.LastAction?.Requests ?? []).Concat(item.Requests).ToList();
    foreach (var action in item.Actions)
    {
      if (string.IsNullOrEmpty(action.Selector) || string.IsNullOrEmpty(action.Value)) continue;
      var field = FieldNameOfSelector(action.Selector);
      if (field is null) continue;
      TraceRequest? next = null;
      foreach (var req in requests)
      {
        if (req.Method is not ("POST" or "PUT" or "PATCH") || req.Sent is null) continue;
        if (req.StartedAt is not null && req.StartedAt.Value < action.Start) continue;
        if (action.PageId is not null && req.PageId is not null && action.PageId != req.PageId) continue;
        if (!BodyCarriesEmptyField(req.Sent, field)) continue;
        var earlier = next is null || (req.StartedAt is not null && (next.StartedAt is null || req.StartedAt.Value < next.StartedAt.Value));
        if (earlier) next = req;
      }
      if (next is not null) return new FormResetEvidence(action.Value, action.Selector, field, next);
    }
    return null;
  }

  private static string FormResetSentence(FormResetEvidence reset) =>
    $"The test typed \"{reset.Value}\" into {reset.Selector}, but " +
    $"{TraceRequestLabel(reset.Request)} sent \"{reset.Field}\": \"\" \u2014 the form's state was reset after " +
    "typing (an effect re-seeding the form from data that changed identity ran again after the " +
    "test typed). Seed the form once, not every time that data changes.";

  private static string ReadContradictionSentence(TraceReadContradiction c) =>
    $"The server answered `{c.Field}`: {(c.WriteValue ? "true" : "false")} to " +
    $"{TraceRequestLabel(c.Write)} and `{c.Field}`: " +
    $"{(c.ReadValue ? "true" : "false")} to {TraceRequestLabel(c.Read)} \u2014 the read route does not " +
    "see the viewer (a missing auth/optional-auth middleware on that route, or a different user); " +
    "check the route's middleware, not the page.";

  private static readonly Regex FontDecodeFailureRx = new(@"Failed to decode downloaded font:\s*(\S+)\s*\|\s*OTS parsing error:\s*(.+?)\s*$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

  private static string TraceConsoleLine(string text)
  {
    var normalized = Regex.Replace(text, @"\s+", " ").Trim();
    var m = FontDecodeFailureRx.Match(normalized);
    if (!m.Success) return normalized;
    var url = m.Groups[1].Value;
    var reason = m.Groups[2].Value;
    var raw = Regex.Match(reason, @"invalid sfntVersion:\s*(\d+)", RegexOptions.IgnoreCase);
    if (!raw.Success || !long.TryParse(raw.Groups[1].Value, out var val) || val < 0 || val > 0xffffffffL)
      return normalized;
    var firstByte = (char)((val >> 24) & 0xff);
    if (firstByte != '<') return normalized;
    return $"{url} answered the app's index.html, not a font \u2014 the file is missing from `app/public/` (or the asset import); copy/import it";
  }

  private static readonly Regex ImageSizeRuleRx = new(@"(?:^|;)\s*(?:width|height|max-width|max-height)\s*:");
  private static readonly Regex HidingRuleRx = new(@"(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)");

  public static string? HiddenBoxNote(IReadOnlyList<TraceArtifact> items)
  {
    var box = items.FirstOrDefault(i => i.HiddenBox is not null)?.HiddenBox;
    if (box is null) return null;
    var element = $"`{box.Locator}`";
    if (box.Style is not null && HidingRuleRx.IsMatch(box.Style))
    {
      return $"{element} resolved but Playwright calls it hidden: its own inline style sets `{box.Style}`. Remove that declaration (or the rule that sets it) so the element has a box.";
    }
    if (box.Image is not null)
    {
      var img = box.Image;
      var attrs = new List<string>();
      if (img.Src is not null) attrs.Add($"src=\"{img.Src}\"");
      if (img.Alt is not null) attrs.Add($"alt=\"{img.Alt}\"");
      if (img.Width is not null) attrs.Add($"width=\"{img.Width}\"");
      if (img.Height is not null) attrs.Add($"height=\"{img.Height}\"");
      if (img.ClassName is not null) attrs.Add($"class=\"{img.ClassName}\"");
      if (img.Style is not null) attrs.Add($"style=\"{img.Style}\"");
      var shown = $"<img{(attrs.Count > 0 ? " " + string.Join(' ', attrs) : "")}>";
      var sized = img.ClassName is not null || (img.Style is not null && ImageSizeRuleRx.IsMatch(img.Style));
      if (sized)
      {
        var rule = img.ClassName is null ? "its inline size" : $"`{img.ClassName}`";
        return
          $"{element} resolved but Playwright calls it hidden: its box has no size, and its only " +
          $"content is {shown}. That image declares a size ({rule}), so the rule is not applying " +
          "on this page \u2014 check that the stylesheet defining it is actually loaded (a supplied " +
          "theme has to be linked in index.html, not only imported) and that the class name is " +
          "spelled the way the theme defines it.";
      }
      return
        $"{element} resolved but Playwright calls it hidden: the element's box is empty, and its " +
        $"only content is {shown} \u2014 an image with no CSS size. An <img> takes its size from CSS or " +
        "from the file; an SVG that declares only a viewBox has no intrinsic size, and a " +
        "width/height ATTRIBUTE loses to any stylesheet rule (Tailwind's preflight, which the " +
        "scaffold's index.css imports, sets img { max-width: 100%; height: auto }). Give the image a " +
        "CSS width/height \u2014 a class the supplied theme already defines for it, or " +
        "style={{ height: \u2026 }} \u2014 rather than changing the SVG or rasterising it to PNG.";
    }
    if (box.Empty == true)
    {
      return $"{element} resolved but Playwright calls it hidden: the element has no text and no children, so its box has zero size. Give it content or an explicit width/height.";
    }
    return null;
  }

  private static string CountMatchSentence(TraceCountMatch match)
  {
    var classes = match.Classes is null ? "" : "." + string.Join('.', Regex.Split(match.Classes.Trim(), @"\s+"));
    var text = match.Text is null ? "" : $" \"{match.Text}\"";
    var whereParts = new List<string>();
    if (match.Path is not null) whereParts.Add($"in `{match.Path}`");
    if (match.InForm == true) whereParts.Add("inside a form");
    var where = string.Join(", ", whereParts);
    return $"`{match.Tag}{classes}`{text}{(where.Length == 0 ? "" : $" ({where})")}";
  }

  public static string CountMismatchSentence(TraceCountMismatch mismatch)
  {
    var counted =
      $"the failing assertion counted `{mismatch.Locator}`: {FormatJsDouble(mismatch.Received)} matched where " +
      $"{FormatJsDouble(mismatch.Expected)} {(mismatch.Expected == 1 ? "was" : "were")} expected";
    if (mismatch.Matched is not null && mismatch.MatchedTotal is not null)
    {
      var shown = (int)mismatch.MatchedTotal.Value - mismatch.Matched.Count;
      var how = mismatch.MatchedFrom == "snapshot-targets"
        ? $"the trace's failure snapshot marks the assertion's {FormatJsDouble(mismatch.MatchedTotal.Value)} {(mismatch.MatchedTotal.Value == 1 ? "match" : "matches")}"
        : $"the selector replayed against the trace's failure snapshot matched {FormatJsDouble(mismatch.MatchedTotal.Value)}";
      return $"{counted}; {how}: {string.Join("; ", mismatch.Matched.Select(CountMatchSentence))}{(shown > 0 ? $"; and {shown} more" : "")}";
    }
    if (mismatch.Unreadable == "unsupported-selector")
      return $"{counted}. The trace records the locator and the count but not the elements it selected (a browser's own CSS query cannot express that locator for the failure snapshot), so read that helper's selector against the page yourself";
    if (mismatch.Unreadable == "browser-unavailable")
      return $"{counted}. The failure snapshot could not be replayed because the project's Playwright module or the recorded browser's executable was not available, so the matched elements are not named \u2014 read that helper's selector against the page yourself";
    if (mismatch.Unreadable == "count-mismatch")
      return $"{counted}. The failure snapshot's DOM replayed to a different count, so it is not evidence for this assertion and the matched elements are not named";
    return $"{counted}. The trace recorded no readable DOM snapshot at the failure, so the matched elements are not named";
  }

  public static string? CountMismatchNote(IReadOnlyList<TraceArtifact> items)
  {
    if (items.Count == 0 || !items.All(i => i.CountMismatch is not null)) return null;
    return
      "No listed request failed \u2014 none got a 4xx/5xx or a network error. Every failure here is a " +
      "COUNT over a locator, and each row names the locator the trace recorded and the elements " +
      "its failure snapshot held. Read the extra element and the selector before changing the " +
      "request or the API: a match that sits inside another element (a form, a wrapper) is the " +
      "selector reaching it, not the list rendering it.";
  }

  private sealed record SignInEvidence(TraceRequest Request, string Kind, bool Prior);

  private static SignInEvidence? SignInEvidenceFor(TraceArtifact item, TraceRequest request, IReadOnlyList<string> authEndpoints)
  {
    var candidates = (item.LastAction?.Requests ?? []).Concat(item.Requests);
    foreach (var candidate in candidates)
    {
      if (candidate.Method == request.Method && candidate.Path == request.Path && candidate.Status == request.Status && candidate.StartedAt == request.StartedAt)
        continue;
      if (request.Context is not null && candidate.Context is not null && candidate.Context != request.Context) continue;
      if (candidate.StartedAt is not null && request.StartedAt is not null)
      {
        if (candidate.StartedAt.Value >= request.StartedAt.Value) continue;
        if (candidate.SentAuthorization == true) return new SignInEvidence(candidate, "authorization", true);
        if (candidate.Status is >= 200 and < 300 && IsCredentialExchange(candidate, authEndpoints))
          return new SignInEvidence(candidate, "exchange", true);
        continue;
      }
      if (candidate.SentAuthorization == true) return new SignInEvidence(candidate, "authorization", false);
      if (candidate.Status is >= 200 and < 300 && IsCredentialExchange(candidate, authEndpoints))
        return new SignInEvidence(candidate, "exchange", false);
    }
    return null;
  }

  private static string AuthRefusalAdvice(IReadOnlyList<TraceArtifact> items, IReadOnlyList<string> authEndpoints, IReadOnlyList<TraceRunFailure> failures)
  {
    var sentences = new List<string>();
    var seen = new HashSet<string>(StringComparer.Ordinal);
    var unbondedClient = items.Any(i => i.Console.Any(l => l.Contains("no client is bonded", StringComparison.Ordinal)));
    var unbonded = unbondedClient
      ? " The page logged `no client is bonded` \u2014 something called `getClient()` from " +
        "`@molecule/app-http` before `setupHttpDefault()` ran and kept that fallback client; " +
        "in `app/src/bonds/index.ts` call `setupHttpDefault()` before `setupAuthDefault()`, " +
        "and read the client per request instead of capturing it at setup."
      : "";

    foreach (var item in items)
    {
      foreach (var request in item.Requests)
      {
        if (request.Status != 401 && request.Status != 403) continue;
        if (SameOriginPath(request) is null) continue;
        if (IsLogoutRequest(request)) continue;
        var exchange = IsCredentialExchange(request, authEndpoints);
        var signIn = exchange || request.SentAuthorization == true ? null : SignInEvidenceFor(item, request, authEndpoints);
        var key = $"{request.Status} {(exchange ? "exchange" : request.SentAuthorization == true ? (request.Authorization ?? "header") : "none")} {(request.SentCookie == true ? "cookie" : "")} {(signIn is null ? "unverified" : $"signed-in:{signIn.Kind}")}";
        if (!seen.Add(key)) continue;

        var label = TraceRequestLabel(request);
        var whereStr = item.Spec is null ? null : FailureWhereOf(item, failures);
        var wherePrefix = whereStr is null ? "" : $"In `{whereStr}`, ";
        var carried = request.Authorization is not null ? $"with `Authorization: {request.Authorization} \u2026`" : "with an `Authorization` header";
        var routeGuard = "";
        if (item.LastAction?.PageAfter is not null && item.LastAction.Api is not null && Regex.IsMatch(item.LastAction.Api, @"\.(?:goto|reload|goBack|goForward)$"))
        {
          var rgWhere = whereStr is null ? " The test\u2019s last action" : $" In `{whereStr}` the last action";
          var moved = item.LastAction.PageBefore is not null && item.LastAction.PageBefore != item.LastAction.PageAfter
            ? $"moved from {item.LastAction.PageBefore} to {item.LastAction.PageAfter}"
            : $"stayed at {item.LastAction.PageAfter}";
          routeGuard =
            $"{rgWhere} was `{item.LastAction.Api}` and the page {moved}. If the assertion waits for a " +
            "redirect (a `toHaveURL` after visiting a protected route), the missing step is that route\u2019s " +
            "guard: read where the page or router redirects a visitor with no stored session for that " +
            "path, not the HTTP client.";
        }

        string SignInLine(SignInEvidence ev)
        {
          var st = ev.Request.Status > 0 ? $" \u2192 {ev.Request.Status}" : "";
          var when = ev.Prior ? " before this request" : "";
          return ev.Kind == "exchange"
            ? $"`{TraceRequestLabel(ev.Request)}{st}` is a sign-in this browser context completed{when}"
            : $"the client attached an `Authorization` header to `{TraceRequestLabel(ev.Request)}` in this browser context{when}";
        }

        string sentence;
        if (exchange)
        {
          var got = !string.IsNullOrEmpty(request.Got) ? $" got {TraceBodyLine(RedactSecrets(request.Got), TraceNoteGotChars)}" : "";
          sentence =
            $"The browser sent `{label}`{got} and the API answered {request.Status} \u2014 this is a " +
            "credential exchange (a login/registration/token endpoint), so the client is not expected " +
            "to attach a token: the credentials were rejected. Check that the account the test logs in " +
            "with was created on THIS app \u2014 the same database and origin this run drives; a user seeded " +
            "somewhere else is unknown here \u2014 and read the response body\u2019s `errors` (a login answers 401 " +
            "`{\"errors\":{\"credentials\":[\"invalid\"]}}` for a wrong email/password or a user that does not " +
            "exist here).";
        }
        else if (request.Status == 403)
        {
          sentence = request.SentAuthorization == true
            ? $"The browser sent `{label}` {carried} and the API answered 403 \u2014 the token was accepted but this user may not do it: read the route\u2019s role/permission check in your own source, and the account the session belongs to."
            : signIn is not null
              ? $"{wherePrefix}the browser sent `{label}` with no `Authorization` header and this context had already signed in \u2014 {SignInLine(signIn)} \u2014 so a token existed and this request did not carry it: check that the request goes through the app\u2019s HTTP client that the auth bond configures, and that the token is stored where the client reads it. If the request did carry one, the route refuses this user: read the route\u2019s role/permission check in your own source.{unbonded}"
              : $"{wherePrefix}the browser sent `{label}` and the API answered 403 \u2014 the request carried no `Authorization` header, so the route refused it without a viewer. If this test is signed out, that refusal is expected: inspect the page's redirect/guard instead. Diagnose token attachment only if this same page/context had completed sign-in or held a restored session before this request; otherwise read the route\u2019s role/permission check in your own source.{routeGuard}{unbonded}";
        }
        else if (request.SentAuthorization == true)
        {
          sentence =
            $"The browser sent `{label}` {carried} and the API refused it: the token was sent and " +
            "rejected \u2014 the scheme (the client\u2019s `authScheme`, e.g. `Token` vs `Bearer`) or the " +
            "token\u2019s issuer differs from what the server verifies; read the verify middleware this route reaches.";
        }
        else if (signIn is not null)
        {
          var cookieNote = request.SentCookie == true
            ? " The request did carry a `Cookie` header, so if this app signs in with a session cookie that is the credential the server did not accept. "
            : "";
          sentence =
            $"{wherePrefix}the browser sent `{label}` with no `Authorization` header, and this context " +
            $"had already signed in \u2014 {SignInLine(signIn)} \u2014 so the token exists and this " +
            "request did not carry it. In the HTTP bond, register " +
            "`setAuthTokenSource(() => <your existing synchronous in-memory token getter>)` before " +
            "requests run, and update that same source on sign-in, session restore and sign-out. Do " +
            "not initialize a second auth client to obtain another token: the getter must return the " +
            "real token synchronously (`null` when signed out), with the stored session restored before " +
            $"protected requests.{cookieNote}{unbonded}";
        }
        else
        {
          var cookieNote = request.SentCookie == true
            ? " The request did carry a `Cookie` header, so if this app signs in with a session cookie that is the credential the server did not accept. "
            : "";
          sentence =
            $"This request carried no `Authorization` header and the API answered {request.Status}. " +
            "If this test is signed out, that refusal is expected: inspect the page's redirect/guard " +
            "instead. Diagnose token attachment only if this same page/context had completed sign-in or " +
            $"held a restored session before this request.{routeGuard}{cookieNote}{unbonded}";
        }

        sentences.Add(sentence);
        if (sentences.Count == 2) return " " + string.Join(' ', sentences);
      }
    }
    return sentences.Count == 0 ? "" : " " + string.Join(' ', sentences);
  }

  public static string? FailureTraceNote(
    IReadOnlyList<TraceArtifact> items,
    string target,
    IReadOnlyList<string>? earlierFailures = null,
    IReadOnlyList<string>? apiPrefixes = null,
    TraceRunReport? report = null)
  {
    earlierFailures ??= [];
    apiPrefixes ??= [];
    report ??= new TraceRunReport();
    var failures = report.Failures ?? [];

    var timed = items.Where(i => i.TimeoutTiming is not null).ToList();
    if (timed.Count > 0)
    {
      string Secs(double ms) => (ms / 1000.0).ToString("F2", CultureInfo.InvariantCulture);
      var timingNote = string.Join('\n', timed.Take(MaxTraceNoteTests).Select(item =>
      {
        var timing = item.TimeoutTiming!;
        var slowest = string.Join("; ", timing.Slowest.Select(r =>
          $"`{RedactSecrets($"{r.Method} {(r.Path.Length > TraceNoteUrlChars ? r.Path[..TraceNoteUrlChars] + "\u2026" : r.Path)}")}` \u2192 {r.Status}: {Secs(r.WaitMs)} s waiting for the response ({Secs(r.TotalMs)} s total)"));
        return
          $"`{FailureWhereOf(item, failures)}` hit its whole-test timeout. Its browser record shows " +
          $"{Secs(timing.ResponseWaitMs)} s of its {Secs(timing.BudgetMs)} s budget waiting for server responses " +
          $"(overlapping waits counted once). Slowest requests: {slowest}. " +
          "Re-run only the timed-out tests against the same build and URL with the suite\u2019s normal settings before changing the app. " +
          "Do not remove a session hold or service worker to fix this server wait. " +
          "These response clocks include network and server queueing; they do not identify server CPU time or prove the app is correct.";
      }));
      var other = FailureTraceNote(items.Where(i => i.TimeoutTiming is null).ToList(), target, earlierFailures, apiPrefixes, report);
      return other is null ? timingNote : $"{timingNote}\n\n{other}";
    }

    var candidates = items.Where(i => TraceRowEvidence(i, report)).ToList();
    if (candidates.Count == 0) return null;

    var ranked = candidates
      .Select((item, index) => (Item: item, Index: index, Tier: TraceRowTier(item, earlierFailures, report)))
      .OrderBy(x => x.Tier).ThenBy(x => x.Index)
      .ToList();

    var traced = new List<TraceArtifact>();
    var seenWhere = new HashSet<string>(StringComparer.Ordinal);
    foreach (var (item, index, _) in ranked)
    {
      var where = item.Spec is null ? $"#{index}" : FailureWhereOf(item, failures);
      if (!seenWhere.Add(where)) continue;
      traced.Add(item);
      if (traced.Count == MaxTraceNoteTests) break;
    }

    var wrapped = traced.Any(i => i.Requests.Any(r => r.Sent is not null && WrappedInData(r.Sent)));
    var anyFailed = traced.Any(i => i.Requests.Any(FailedRequest));
    var hiddenBox = HiddenBoxNote(traced);
    var everyCountMismatch = CountMismatchNote(traced);

    var knownPrefixes = KnownApiPrefixes(traced, apiPrefixes);
    var missingPrefix = new List<(string Method, string Path, string Prefix)>();
    if (knownPrefixes.Count > 0)
    {
      var seenMp = new HashSet<string>(StringComparer.Ordinal);
      foreach (var item in traced)
      {
        foreach (var req in item.Requests)
        {
          if (req.Status != 404 || req.Type == "document" || !FailedRequest(req)) continue;
          var p = SameOriginPath(req);
          if (p is null || knownPrefixes.Any(pr => p == pr || p.StartsWith(pr + "/", StringComparison.Ordinal))) continue;
          var k = $"{req.Method} {p}";
          if (seenMp.Add(k)) missingPrefix.Add((req.Method, p, knownPrefixes[0]));
        }
      }
    }

    var failedRequests = traced.SelectMany(i => i.Requests.Where(FailedRequest)).ToList();
    var missingKeys = new HashSet<string>(missingPrefix.Select(r => $"{r.Method} {r.Path}"), StringComparer.Ordinal);
    var everyFailureLacksPrefix = failedRequests.Count > 0 && failedRequests.All(r =>
    {
      var p = SameOriginPath(r);
      return p is not null && missingKeys.Contains($"{r.Method} {p}");
    });
    var prefixAdvice = missingPrefix.Count > 0
      ? " " + string.Join(' ', missingPrefix.Take(2).Select(r =>
          $"`{r.Method} {r.Path}` \u2192 404: this request went to `{r.Path}` without the `{r.Prefix}` prefix \u2014 the HTTP client's base URL is not set: is `setupProviders()` (which runs the HTTP bond setup) called in `main.tsx`?"))
      : "";

    var authRefusals = failedRequests.Where(r => SameOriginPath(r) is not null && (r.Status == 401 || r.Status == 403) && !IsLogoutRequest(r)).ToList();
    var everyFailureAuth = failedRequests.Count > 0 && authRefusals.Count == failedRequests.Count;
    var onlyLogoutFailures = failedRequests.Count > 0 && failedRequests.All(IsLogoutRequest);
    var authAdvice = AuthRefusalAdvice(traced, report.AuthEndpoints ?? [], failures);

    // Foreign origins
    var setupOriginLead = "";
    if (knownPrefixes.Count > 0)
    {
      foreach (var item in traced)
      {
        var found = false;
        foreach (var req in item.Requests)
        {
          if (!AbsoluteUrlRx.IsMatch(req.Path ?? "")) continue;
          if (!Uri.TryCreate(req.Path, UriKind.Absolute, out var uri)) continue;
          var prefix = knownPrefixes.FirstOrDefault(pr => uri.AbsolutePath == pr || uri.AbsolutePath.StartsWith(pr + "/", StringComparison.Ordinal));
          if (prefix is null) continue;
          var origin = uri.GetLeftPart(UriPartial.Authority);
          var appOrigin = AppOriginOfTarget(target);
          var where = appOrigin ?? "this app\u2019s origin";
          var apiBase = $"{appOrigin ?? "<this app\u2019s origin>"}{prefix}";
          setupOriginLead =
            $"The suite\u2019s setup ran against {origin}, not this app " +
            $"(`{TraceRequestLabel(req)}`) \u2014 its set-up/API traffic went to another origin while " +
            $"this app serves its own API at `{prefix}` on {where}. Set " +
            $"`API_BASE={apiBase}` on the run \u2014 the supplied suite reads it (verify the variable name " +
            "in the suite\u2019s own helpers before writing it) \u2014 so the rows it creates are in the database " +
            "this app reads.\n\n";
          found = true;
          break;
        }
        if (found) break;
      }
    }

    var stalls = traced.Select(i => StalledNavigationOf(i, report)).ToList();
    var everyTracedStalls = stalls.All(s => s is not null);
    var stalledAssets = everyTracedStalls
      ? stalls.SelectMany(s => s!.Assets.Select(TraceRequestLabel)).Distinct(StringComparer.Ordinal).ToList()
      : [];
    var stalledWaits = stalls.Where(s => s is not null).Select(s => s!.Reported).Distinct(StringComparer.Ordinal).ToList();
    var anyStalled = stalls.Any(s => s is not null);

    // Silent API requests
    var silentGroups = new Dictionary<string, (string Method, string Path, int Count)>(StringComparer.Ordinal);
    var silentOrder = new List<string>();
    foreach (var item in traced)
    {
      var seenS = new HashSet<string>(StringComparer.Ordinal);
      foreach (var req in item.Requests.Concat(item.LastAction?.Requests ?? []))
      {
        if (req.Status > 0 || !FailedRequest(req)) continue;
        var p = SameOriginPath(req);
        if (p is null || !IsApiPath(p, apiPrefixes)) continue;
        var k = $"{req.Method} {p}";
        if (!seenS.Add(k)) continue;
        if (silentGroups.TryGetValue(k, out var existing))
          silentGroups[k] = (existing.Method, existing.Path, existing.Count + 1);
        else
        {
          silentGroups[k] = (req.Method, p, 1);
          silentOrder.Add(k);
        }
      }
    }
    var silentApiRequests = silentOrder.Select(k => silentGroups[k]).ToList();
    var hasPendingRequests = traced.Any(i => i.Requests.Concat(i.LastAction?.Requests ?? []).Any(UnansweredRequest));
    var silentNavigations = traced.Count(i => { var f = RunFailureOf(i, failures); return f is not null && NavigationMethodOf(f.Operation) is not null; });
    var serverSilent = silentApiRequests.Count >= 2 || silentNavigations > 0;

    string ServerSilentReading(bool capital)
    {
      var shown = silentApiRequests.Take(3).Select(r => $"{r.Method} {r.Path}{(r.Count > 1 ? $" \u00D7{r.Count}" : "")}").ToList();
      var moreS = silentApiRequests.Count > shown.Count ? $" and {silentApiRequests.Count - shown.Count} more" : "";
      var asked = silentApiRequests.Count == 0
        ? ""
        : $"{silentApiRequests.Count} API {(silentApiRequests.Count == 1 ? "request" : "requests")} failed without a response" +
          (shown.Count == 0 ? "" : $" ({string.Join(", ", shown)}{moreS})");
      var loads = silentNavigations == 0 ? "" : $"{silentNavigations} page {(silentNavigations == 1 ? "load" : "loads")} never finished";
      var what = string.Join(" and ", new[] { asked, loads }.Where(x => x.Length > 0));
      return $"{(capital ? "The" : "the")} trace recorded incomplete requests or page loads: {what}. This does not identify whether the cause is in the server, network, or browser.";
    }

    var serverSilentLead = silentApiRequests.Count < 2 ? "" : $"{ServerSilentReading(true)}\n\n";

    var rows = new List<string>();
    var staleRouteRows = 0;
    for (var idx = 0; idx < traced.Count; idx++)
    {
      var item = traced[idx];
      var lead = item.Lead;
      var step = item.LastAction;
      var stall = stalls[idx];
      var stalledNav = stall is not null;
      var stalled = stall?.Assets ?? [];
      var stalledKeys = new HashSet<string>(stalled.Select(TraceRequestKey), StringComparer.Ordinal);
      var pendingAssets = item.Requests.Where(r => StalledDocumentSubresource(r) && !stalledKeys.Contains(TraceRequestKey(r))).ToList();
      var pendingKeys = new HashSet<string>(pendingAssets.Select(TraceRequestKey), StringComparer.Ordinal);
      var stepRequests = step is not null && !stalledNav
        ? step.Requests.Where(r => !pendingKeys.Contains(TraceRequestKey(r))).ToList()
        : [];
      var stepKeys = new HashSet<string>(stepRequests.Select(TraceRequestKey), StringComparer.Ordinal);
      var leadKey = lead is null ? null : TraceRequestKey(lead);
      var requests = item.Requests.Where(r =>
        !IsStaticAssetRequest(r) &&
        (leadKey is null || TraceRequestKey(r) != leadKey) &&
        !stepKeys.Contains(TraceRequestKey(r))).ToList();
      var failed = requests.Where(FailedRequest).ToList();
      var unanswered = requests.Where(UnansweredRequest).ToList();
      var answered = requests.Where(r => !FailedRequest(r) && !UnansweredRequest(r)).ToList();
      var budget = stall?.BudgetMs;
      var room = MaxTraceNoteRequests;
      var parts = new List<string>();

      if (item.CountMismatch is not null) parts.Add(CountMismatchSentence(item.CountMismatch));
      if (step is not null && !stalledNav)
      {
        var head = $"the test's last action was {step.Api} at {ActionClock(item, step.Start)}";
        var staleRoute = stepRequests.Count == 0 && step.PageBefore is not null && step.PageAfter is not null && step.PageBefore != step.PageAfter;
        if (staleRoute)
        {
          staleRouteRows += 1;
          parts.Add(
            $"{head}, and it sent no request \u2014 the page moved from {step.PageBefore} to {step.PageAfter}. " +
            "The page changed route but fetched nothing new, so it is still showing the previous " +
            "route's data: check how the page reads the route (a param the route does not define " +
            "is always undefined; a missing effect dependency on the route means the fetch never " +
            "re-runs), not the markup or the CSS");
        }
        else if (stepRequests.Count == 0)
        {
          parts.Add($"{head}, and it sent no request");
        }
        else
        {
          var shown = CollapseTraceRequests(stepRequests, item.Repeated).Take(room).ToList();
          room -= shown.Count;
          parts.Add($"{head}, and it sent {string.Join("; ", shown.Select(e => ShownTraceRequest(e, TraceNoteLeadGotChars)))}");
        }
        if (!staleRoute && step.PageAfter is not null)
        {
          parts.Add(step.PageBefore is not null && step.PageBefore != step.PageAfter
            ? $"the page then navigated to {step.PageAfter}"
            : $"the page stayed at {step.PageAfter}");
        }
        var stepLast = stepRequests.Count > 0 ? stepRequests[^1] : null;
        if (stepLast is not null && stepLast.Status is >= 400 and < 500 && IsLogoutRequest(stepLast) &&
          step.PageBefore is not null && step.PageAfter is not null && step.PageBefore == step.PageAfter)
        {
          parts.Add(LogoutIgnoredSentence(stepLast, step.PageAfter));
        }
      }
      else if (lead is not null)
      {
        var collapsed = CollapseTraceRequests([lead], item.Repeated);
        parts.Add(collapsed.Count == 0
          ? $"the failing step sent {TraceRequestWithBody(lead, TraceNoteLeadGotChars)}"
          : $"the failing step sent {ShownTraceRequest(collapsed[0], TraceNoteLeadGotChars)}");
        room -= 1;
      }

      if (failed.Count > 0)
      {
        var shown = CollapseTraceRequests(failed, item.Repeated).Take(room).ToList();
        room -= shown.Count;
        parts.Add($"failed: {string.Join("; ", shown.Select(e => ShownTraceRequest(e)))}");
      }
      if (stalled.Count > 0 && room > 0)
      {
        var shown = stalled.Take(room).ToList();
        room -= shown.Count;
        parts.Add(
          $"never finished: {string.Join("; ", shown.Select(TraceRequestLabel))} \u2014 a document subresource with no " +
          $"response, still in flight when the {stall?.Reported ?? "navigation"} wait ran out" +
          (budget is null ? "" : $" of the suite's {Math.Round(budget.Value / 1000.0, MidpointRounding.AwayFromZero).ToString("F0", CultureInfo.InvariantCulture)} s per-test budget"));
      }
      if (pendingAssets.Count > 0 && room > 0)
      {
        var shown = pendingAssets.Take(room).ToList();
        room -= shown.Count;
        parts.Add($"had no recorded response when the test ended; that alone does not establish the cause: {string.Join("; ", shown.Select(TraceRequestLabel))}");
      }
      if (unanswered.Count > 0 && room > 0)
      {
        var shown = unanswered.Take(room).ToList();
        room -= shown.Count;
        parts.Add($"no response recorded \u2014 possibly still in flight when the test ended or cancelled; that alone does not establish the cause: {string.Join("; ", shown.Select(TraceRequestLabel))}");
      }
      if (answered.Count > 0 && room > 0)
      {
        var label = step is not null && !stalledNav && stepRequests.Count == 0 ? "also answered (started before the action)" : "answered";
        var shown = CollapseTraceRequests(answered, item.Repeated).Take(room).ToList();
        parts.Add($"{label}: {string.Join("; ", shown.Select(e => ShownTraceRequest(e)))}");
      }
      if (item.Console.Count > 0)
      {
        parts.Add($"console: {string.Join(" | ", item.Console.Take(2).Select(t => JsSlice(TraceConsoleLine(t), 0, 160)))}");
      }
      var others = (item.OtherContexts ?? []).Where(c => c.Requests.Count > 0).Take(2).ToList();
      for (var oi = 0; oi < others.Count; oi++)
      {
        var lbl = oi == 0
          ? "a second browser context, opened by the test for set-up and not the page the assertion ran on"
          : "another browser context the test opened";
        parts.Add($"{lbl}: {string.Join("; ", others[oi].Requests.Take(2).Select(TraceRequestLine))}");
      }
      if (parts.Count == 0 && item.HiddenBox is not null)
        parts.Add("the failing assertion resolved its locator and Playwright calls the element hidden");
      rows.Add($"  {idx + 1}. {FailureWhereOf(item, failures)} \u2014 {string.Join(" \u2014 ", parts)}");
    }

    var distinct = new HashSet<string>(candidates.Select((item, index) => item.Spec is null ? $"#{index}" : FailureWhereOf(item, failures)), StringComparer.Ordinal);
    var more = distinct.Count > traced.Count ? $"\n  \u2026 and {distinct.Count - traced.Count} more traced failures" : "";
    var allUnattributed = traced.All(i => i.Unattributed == true);
    var transport = candidates.Count > 0 && candidates.All(NavigationNeverFinished) ? TransportFailureOf(candidates) : null;
    var transportLead = transport is null
      ? ""
      : $"Every failure this run traced is the same browser TRANSPORT failure: `page.goto` timed out " +
        $"because the document at {transport.Value.Where} ended `{transport.Value.Error}` \u2014 the page never " +
        "loaded, so none of these failures is the app's code or a selector. " +
        (transport.Value.Error == "net::ERR_CONTENT_DECODING_FAILED"
          ? "A body whose gzip `content-encoding` no longer matches its bytes does this; a `vite preview` over a build must be started with `MOL_E2E_PREVIEW_PLUGIN=0 npx vite preview --host 127.0.0.1 --port 4173 --strictPort`. "
          : "") +
        "Fix the server before the app.\n\n";

    var stalledLead = transport is not null || stalledAssets.Count == 0
      ? ""
      : $"Every failure this run traced is a navigation the runner reported failing " +
        $"({string.Join(", ", stalledWaits)}), and the document's own " +
        $"{(stalledAssets.Count == 1 ? "subresource" : "subresources")} {string.Join(", ", stalledAssets)} " +
        $"never got a response \u2014 the navigation was waiting on {(stalledAssets.Count == 1 ? "it" : "them")} " +
        "when the test's budget ran out. That is the host or the network serving the asset, not the " +
        "app's state or a selector: " +
        (report.ProductionBuildAdvised
          ? "the run's own test note already names the next measurement \u2014 the same suite against a production build, because the dev server's page load is not the built app's \u2014 take that one step first, and come back to the app only if the same navigation times out there too with a stalled asset in the trace.\n\n"
          : $"re-run the same tests once, unchanged, against {target} before editing anything, and if the stall repeats measure that exact fetch (`curl -o /dev/null -w '%{{time_starttransfer}} %{{time_total}}' <url>`) before treating it as the app's.\n\n");

    var everyStaleRoute = staleRouteRows > 0 && staleRouteRows == traced.Count && !anyFailed && !anyStalled && !allUnattributed && transport is null;
    var staleRouteLead = everyStaleRoute
      ? "Every failure this run traced is the same shape: the failing action asked the API for nothing and the page changed route, so the page is still showing the data it fetched for the route before. Read how each page derives its query from the route \u2014 a param the route does not define is always undefined, and a missing effect dependency on the route means the fetch never re-runs \u2014 before touching the markup or the CSS.\n\n"
      : "";

    var missingByResp = new Dictionary<string, TraceMissingText>(StringComparer.Ordinal);
    var missingOrder = new List<string>();
    foreach (var item in traced)
    {
      if (item.MissingText is null) continue;
      var mt = item.MissingText;
      var k = $"{mt.Method} {mt.Path}\0{mt.Text}";
      if (!missingByResp.TryGetValue(k, out var prev)) { missingByResp[k] = mt; missingOrder.Add(k); }
      else if (prev.Dropped != true && mt.Dropped == true) missingByResp[k] = mt;
    }
    var missingTextLead = missingOrder.Count == 0
      ? ""
      : $"{string.Join(' ', missingOrder.Take(2).Select(k => MissingTextSentence(missingByResp[k])))}\n\n";

    var rcByKey = new Dictionary<string, TraceReadContradiction>(StringComparer.Ordinal);
    var rcOrder = new List<string>();
    foreach (var item in traced)
    {
      if (item.ReadContradiction is null) continue;
      var rc = item.ReadContradiction;
      var k = $"{rc.Field}\0{rc.Write.Method} {rc.Write.Path}";
      if (!rcByKey.ContainsKey(k)) { rcByKey[k] = rc; rcOrder.Add(k); }
      else rcByKey[k] = rc;
    }
    var readContradictionLead = rcOrder.Count == 0
      ? ""
      : $"{string.Join(' ', rcOrder.Take(2).Select(k => ReadContradictionSentence(rcByKey[k])))}\n\n";

    var frByKey = new Dictionary<string, FormResetEvidence>(StringComparer.Ordinal);
    var frOrder = new List<string>();
    foreach (var item in traced)
    {
      var fr = FormResetOf(item);
      if (fr is null) continue;
      var k = $"{fr.Request.Method} {fr.Request.Path}\0{fr.Field}";
      if (!frByKey.ContainsKey(k)) { frByKey[k] = fr; frOrder.Add(k); }
      else frByKey[k] = fr;
    }
    var formResetLead = frOrder.Count == 0
      ? ""
      : $"{string.Join(' ', frOrder.Take(2).Select(k => FormResetSentence(frByKey[k])))}\n\n";

    var loopGroup = traced
      .SelectMany(i => i.Repeated ?? [])
      .Where(g => g.Count >= TraceNoteLoopRepeats)
      .OrderByDescending(g => g.Count)
      .FirstOrDefault();
    var loopLead = loopGroup is null ? "" : $"{RequestLoopSentence(loopGroup, TraceCallSiteOf(loopGroup, report.CallSites))}\n\n";

    string closing;
    if (anyFailed)
    {
      closing = everyFailureLacksPrefix || onlyLogoutFailures
        ? ""
        : everyFailureAuth
          ? authAdvice
          : "A click that changed nothing is usually one of these requests failing, not the selector: " +
            "read the handler this route reaches in your own source, and stop `catch`-ing the request of a " +
            "user action silently \u2014 log it." + authAdvice;
    }
    else if (anyStalled)
    {
      closing = report.ProductionBuildAdvised
        ? "No listed request failed \u2014 none got a 4xx/5xx or a network error \u2014 but a navigation " +
          "the runner reported failing was still waiting on a document subresource that never " +
          "answered. Do not read this as a page-state bug, and do not re-run the same tests " +
          "unchanged: the run\u2019s own test note names the production build as the next " +
          "measurement \u2014 take that one step first, and change the app only if the same " +
          "navigation times out there with no stalled asset in the trace."
        : "No listed request failed \u2014 none got a 4xx/5xx or a network error \u2014 but the document did " +
          "not finish loading because its own subresource never answered. Do not read this as a " +
          "page-state bug: re-run these tests against the same URL first, and change the app only " +
          "if the same navigation times out again with no stalled asset in the trace.";
    }
    else if (allUnattributed)
    {
      closing =
        "No listed request failed \u2014 none got a 4xx/5xx or a network error. The trace held more " +
        "than one browser context and nothing ties a page to the failing assertion, so no " +
        "action or URL is attributed here: read the requests above together with the runner\u2019s " +
        "own failure text to tell which page the test asserted on, and read that page\u2019s state, " +
        "not the selector.";
    }
    else if (everyStaleRoute)
    {
      closing =
        "No listed request failed \u2014 none got a 4xx/5xx or a network error \u2014 and the failing " +
        "action sent no request at all, so there is no response to read. The page changed " +
        "route and fetched nothing, which is why it still shows the previous route\u2019s data: " +
        "fix how the page reads the route, not the selector.";
    }
    else if (hiddenBox is not null) closing = hiddenBox;
    else if (serverSilent)
    {
      closing =
        "No listed request failed \u2014 none got a 4xx/5xx or a network error \u2014 but " +
        $"{ServerSilentReading(false)} " +
        $"Re-run only these tests against {target} (`--last-failed`) or inspect the app's " +
        "runtime log for the same window to distinguish the cause.";
    }
    else if (everyCountMismatch is not null) closing = everyCountMismatch;
    else if (hasPendingRequests)
    {
      closing =
        "No listed request failed with a 4xx/5xx or a network error, but some requests have no " +
        "recorded response. This does not establish whether the server stalled or the browser cancelled " +
        "the request. Read the pending paths alongside the failed action and its timeout.";
    }
    else
    {
      closing =
        "No listed request failed with a 4xx/5xx or a network error. That does not establish " +
        "that its response body or the page state was correct. Read what the test's last action sent (the first line of each " +
        "row) and what the page did next: a request that answered (2xx included) while the page " +
        "still did not show the state the assertion waited on is the fact to read \u2014 its status " +
        "and response body, not the selector. If the request is not the one the test meant \u2014 an " +
        "unfollow sent where the test clicked follow \u2014 the state the action read was stale " +
        "before it.";
    }

    var wrappedAdvice = wrapped
      ? " The API received a body wrapped in `data`: app-http\u2019s `post(url, data, config)` / " +
        "`put(url, data, config)` / `patch(url, data, config)` take the body as their SECOND " +
        "argument \u2014 `post('/users', { user })`, not `post('/users', { data: { user } })`."
      : "";

    return
      serverSilentLead +
      loopLead +
      readContradictionLead +
      formResetLead +
      missingTextLead +
      transportLead +
      setupOriginLead +
      stalledLead +
      staleRouteLead +
      $"The platform read the failing tests' own Playwright traces from the run against {target} " +
      (allUnattributed
        ? "(what each page sent and got \u2014 the requests their contexts recorded, with no claim about which action caused them, then the ones that failed, the ones that got no response, and the last answered ones):\n"
        : "(what each page sent and got \u2014 first what the test's last action sent and where the page went next, then the requests that failed, the ones that got no response, and its last answered ones):\n") +
      $"{string.Join('\n', rows)}{more}\n" +
      closing +
      prefixAdvice +
      wrappedAdvice;
  }

  private static readonly HashSet<string> RecordingTraceModes = ["on", "retain-on-failure"];
  private static readonly HashSet<string> RetryTraceModes = ["on-first-retry", "on-all-retries"];
  private static readonly Regex TraceSettingRx = new(@"trace:\s*(?:\{[^{}]*?mode:\s*)?['""]?(on-first-retry|on-all-retries|retain-on-failure|on|off)(?![\w-])");

  private static List<Match> TraceSettingsOf(string text)
  {
    var code = CodeWithModuleSpecifiers(text);
    return TraceSettingRx.Matches(text)
      .Where(m => m.Index + 6 <= code.Length && code.Substring(m.Index, 6) == "trace:")
      .ToList();
  }

  public static bool SuiteRecordsTraces(string configText)
  {
    var settings = TraceSettingsOf(configText);
    return settings.Count > 0 && settings.All(m => RecordingTraceModes.Contains(m.Groups[1].Value));
  }

  private static string? SuiteTracesOnRetry(string configText)
  {
    foreach (var m in TraceSettingsOf(configText))
    {
      var mode = m.Groups[1].Value;
      if (RetryTraceModes.Contains(mode)) return mode;
    }
    return null;
  }

  private static readonly Regex PwOptionTakesValueRx = new(@"^(?:--config|-c|--grep|-g|--grep-invert|-G|--reporter|--project|--output|--timeout|--repeat-each|--browser|--trace|--retries|--workers|--global-timeout|--max-failures|--update-source-method)$");

  private static string? PlaywrightOption(string command, string name)
  {
    var args = LocatedCommandSegments(command)
      .FirstOrDefault(l => l.Segment?.Program == "playwright" && l.Segment.Args.Count > 0 && l.Segment.Args[0] == "test")
      ?.Segment?.Args ?? [];
    string? value = null;
    for (var i = 1; i < args.Count; i++)
    {
      var word = UnquotedMatching(args[i]);
      if (word == "--") break;
      if (word == name) value = i + 1 < args.Count ? UnquotedMatching(args[++i]) : "";
      else if (word.StartsWith(name + "=", StringComparison.Ordinal)) value = UnquotedMatching(word[(name.Length + 1)..]);
      else if (PwOptionTakesValueRx.IsMatch(word)) i++;
    }
    return value;
  }

  public static bool NamesNoRetries(string command) =>
    PlaywrightOption(LogicalCommandText(command), "--retries") == "0";

  private static int? PlaywrightOptionOffset(string command)
  {
    foreach (var located in LocatedCommandSegments(command))
    {
      var seg = located.Segment;
      if (seg is null || located.ProgramOffset is null) continue;
      if (!Regex.IsMatch(seg.Text, @"^playwright\s+test\b")) continue;
      return StatementArgumentEnd(command, located.Start, located.End);
    }
    return null;
  }

  private static readonly string[] PlaywrightConfigNames =
    ["playwright.config.ts", "playwright.config.js", "playwright.config.mts", "playwright.config.mjs", "playwright.config.cts", "playwright.config.cjs"];

  private static List<string> RelativeImportsOf(string text)
  {
    var code = CodeWithModuleSpecifiers(text);
    var outList = new List<string>();
    var rx = new Regex(@"\b(?:import|export)\s+(?!type\b)[^;'""`]*?\bfrom\s*['""](\.\.?/[^'""\n]+)['""]|\b(?:require|import)\s*\(\s*['""](\.\.?/[^'""\n]+)['""]\s*\)|\bimport\s*['""](\.\.?/[^'""\n]+)['""]");
    foreach (Match m in rx.Matches(code))
    {
      var spec = m.Groups[1].Success ? m.Groups[1].Value : m.Groups[2].Success ? m.Groups[2].Value : m.Groups[3].Value;
      if (!string.IsNullOrEmpty(spec) && !outList.Contains(spec)) outList.Add(spec);
    }
    return outList;
  }

  private static bool UsesImportedSettings(string text, string specifier)
  {
    var code = CodeWithModuleSpecifiers(text);
    var bindings = new List<string>();
    foreach (Match m in Regex.Matches(code, @"\b(import|export)\s+(?!type\b)([^;'""`]*?)\s+from\s*(['""])([^'""\n]+)\3"))
    {
      if (m.Groups[4].Value != specifier) continue;
      if (m.Groups[1].Value == "export") return true;
      foreach (Match bm in Regex.Matches(m.Groups[2].Value, @"[\w$]+")) bindings.Add(bm.Value);
    }
    foreach (Match m in Regex.Matches(code, @"\b(?:const|let|var)\s+([\w$]+)\s*=\s*\(?\s*(?:await\s+)?(?:require|import)\s*\(\s*(['""])([^'""\n]+)\2"))
    {
      if (m.Groups[3].Value == specifier) bindings.Add(m.Groups[1].Value);
    }
    return bindings.Any(name => Regex.IsMatch(code, $@"(?:\.\.\.\s*|export\s+default\s+(?:defineConfig\s*\(\s*)?|module\.exports\s*=\s*){name.Replace("$", "\\$")}\b"));
  }

  private static List<string> ModuleCandidateNames(string target)
  {
    var extMatch = Regex.Match(target, @"\.[cm]?[jt]sx?$");
    var ext = extMatch.Success ? extMatch.Value : "";
    string[] suffixes = ext switch
    {
      ".js" => [".jsx", ".ts", ".tsx"],
      ".jsx" => [".tsx"],
      ".cjs" => [".cts"],
      ".mjs" => [".mts"],
      "" => [".js", ".ts", ".jsx", ".tsx", ".cjs", ".mjs", ".cts", ".mts"],
      _ => []
    };
    var stem = ext.Length > 0 ? target[..^ext.Length] : target;
    var outList = new List<string> { target };
    foreach (var s in suffixes) outList.Add(stem + s);
    return outList;
  }

  private static string ClampedNormPath(string path)
  {
    var parts = new List<string>();
    foreach (var part in path.Split('/'))
    {
      if (part.Length == 0 || part == ".") continue;
      if (part == "..") { if (parts.Count > 0) parts.RemoveAt(parts.Count - 1); }
      else parts.Add(part);
    }
    return "/" + string.Join('/', parts);
  }

  private static string DirOfAbs(string path)
  {
    var at = path.LastIndexOf('/');
    return at <= 0 ? "/" : path[..at];
  }

  private static string UnderBase(string baseDir, string path) =>
    ClampedNormPath(path.StartsWith('/') ? path : $"{baseDir}/{path}");

  private static async Task<string> ReadRunConfigAsync(
    string command,
    string cwd,
    Func<string, Task<string>> readFile,
    Func<string, Task<IReadOnlyList<DirectoryEntry>>>? readDir)
  {
    var baseDir = SuiteRunDirectory(command, cwd);
    if (baseDir is null) return "";
    var args = LocatedCommandSegments(command)
      .FirstOrDefault(l => l.Segment?.Program == "playwright" && l.Segment.Args.Count > 0 && l.Segment.Args[0] == "test")
      ?.Segment?.Args ?? [];
    string? explicitCfg = null;
    for (var i = 1; i < args.Count; i++)
    {
      var arg = UnquotedMatching(args[i]);
      if (arg == "--") break;
      if (arg == "--config" || arg == "-c") explicitCfg = i + 1 < args.Count ? UnquotedMatching(args[++i]) : "";
      else if (arg.StartsWith("--config=", StringComparison.Ordinal)) explicitCfg = UnquotedMatching(arg["--config=".Length..]);
      else if (arg.StartsWith("-c", StringComparison.Ordinal) && arg.Length > 2) explicitCfg = UnquotedMatching(arg[2..]);
    }
    var directories = new Dictionary<string, IReadOnlyList<DirectoryEntry>?>(StringComparer.Ordinal);
    async Task<IReadOnlyList<DirectoryEntry>?> ListDirAsync(string path)
    {
      if (!directories.ContainsKey(path))
      {
        if (directories.Count >= 6) return null;
        try { directories[path] = readDir is not null ? await readDir(path) : null; }
        catch { directories[path] = null; }
      }
      return directories[path];
    }

    var seen = new HashSet<string>(StringComparer.Ordinal);
    var configReads = 0;
    var importReads = 0;
    async Task<(string Path, string Text)?> ReadCachedAsync(string path, bool imported)
    {
      path = ClampedNormPath(path);
      if (seen.Contains(path) || (imported ? importReads >= 6 : configReads >= 6)) return null;
      seen.Add(path);
      if (imported) importReads++; else configReads++;
      try
      {
        var text = await readFile(path);
        return !string.IsNullOrEmpty(text) ? (path, text) : null;
      }
      catch { return null; }
    }

    async Task<List<string>> ExistingAsync(List<string> names)
    {
      var entries = await ListDirAsync(DirOfAbs(names[0]));
      if (entries is null) return names;
      return names.Where(name =>
      {
        var baseName = name[(name.LastIndexOf('/') + 1)..];
        return entries.Any(e => e.Type == "file" && e.Name == baseName);
      }).ToList();
    }

    var configPath = !string.IsNullOrEmpty(explicitCfg) ? UnderBase(baseDir, explicitCfg) : baseDir;
    var isConfigDir = string.IsNullOrEmpty(explicitCfg) || configPath == "/";
    if (!isConfigDir)
    {
      var parentEntries = await ListDirAsync(DirOfAbs(configPath));
      var baseName = configPath[(configPath.LastIndexOf('/') + 1)..];
      isConfigDir = parentEntries?.Any(e => e.Type == "directory" && e.Name == baseName) == true;
    }

    var candidates = isConfigDir
      ? PlaywrightConfigNames.Select(n => UnderBase(configPath, n)).ToList()
      : [configPath];
    (string Path, string Text)? found = null;
    foreach (var candidate in isConfigDir ? await ExistingAsync(candidates) : candidates)
    {
      found = await ReadCachedAsync(candidate, false);
      if (found is not null) break;
    }
    if (found is null) return "";

    async Task<(string Path, string Text)?> ResolveImportAsync(string target, int depth)
    {
      foreach (var name in await ExistingAsync(ModuleCandidateNames(target)))
      {
        var file = await ReadCachedAsync(name, true);
        if (file is not null) return file;
      }
      var entries = readDir is not null ? await ListDirAsync(target) : null;
      if (entries is null || depth > 1) return null;
      if (entries.Any(e => e.Name == "package.json" && e.Type == "file"))
      {
        var meta = await ReadCachedAsync(UnderBase(target, "package.json"), true);
        string? mainField = null;
        try
        {
          if (meta is not null && JsonNode.Parse(meta.Value.Text) is JsonObject pj && TryGetString(pj["main"], out var mf))
            mainField = mf;
        }
        catch { return null; }
        if (!string.IsNullOrEmpty(mainField) && UnderBase(target, mainField) != target)
        {
          var file = await ResolveImportAsync(UnderBase(target, mainField), depth + 1);
          if (file is not null) return file;
        }
      }
      foreach (var name in await ExistingAsync(ModuleCandidateNames(UnderBase(target, "index"))))
      {
        var file = await ReadCachedAsync(name, true);
        if (file is not null) return file;
      }
      return null;
    }

    var imports = new Dictionary<string, List<(string Path, string Text)>>(StringComparer.Ordinal);
    var level = new List<(string Path, string Text)> { found.Value };
    for (var depth = 0; depth < 2 && level.Count > 0; depth++)
    {
      var next = new List<(string Path, string Text)>();
      foreach (var file in level)
      {
        foreach (var spec in RelativeImportsOf(file.Text))
        {
          var imported = await ResolveImportAsync(UnderBase(DirOfAbs(file.Path), spec), 0);
          if (imported is null) continue;
          if (UsesImportedSettings(file.Text, spec))
          {
            if (!imports.TryGetValue(file.Path, out var list)) { list = []; imports[file.Path] = list; }
            list.Add(imported.Value);
          }
          next.Add(imported.Value);
        }
      }
      level = next;
    }

    string Effective((string Path, string Text) file)
    {
      if (TraceSettingsOf(file.Text).Count > 0) return file.Text;
      var childTexts = imports.TryGetValue(file.Path, out var children) ? children.Select(Effective) : [];
      return string.Join('\n', new[] { file.Text }.Concat(childTexts));
    }

    return Effective(found.Value);
  }

  public static async Task<DiagnosisTraceRewrite> DiagnosisTraceCommandAsync(
    string command,
    string cwd,
    Func<string, Task<string>> readFile,
    Func<string, Task<IReadOnlyList<DirectoryEntry>>>? readDir = null,
    IReadOnlyList<string>? approvedExclusions = null)
  {
    var unchanged = new DiagnosisTraceRewrite(command, null);
    if (PlaywrightOption(command, "--trace") is not null) return unchanged;
    if (!IsPlaywrightRunCommand(command)) return unchanged;
    var target = PlaywrightCommandTarget(command);
    if (target != "local" && !NamesNoRetries(command)) return unchanged;
    if (target == "local" && !IsDiagnosisRun(command, new DiagnosisRunContext { ApprovedExclusions = approvedExclusions ?? [] }))
      return unchanged;
    var config = await ReadRunConfigAsync(command, cwd, readFile, readDir);
    if (SuiteRecordsTraces(config)) return unchanged;
    var retryTrace = SuiteTracesOnRetry(config);
    var at = PlaywrightOptionOffset(command);
    if (at is null) return unchanged;
    return new DiagnosisTraceRewrite(
      $"{command[..at.Value]} {DiagnosisTraceFlag}{command[at.Value..]}",
      $"Added `{DiagnosisTraceFlag}`: " +
      (retryTrace is null
        ? $"the suite's config records no trace for a failure{(Regex.IsMatch(config, @"trace:") ? "" : " (it sets none)")}"
        : $"the suite records traces only on a retry (`{retryTrace}`), and this run allows none") +
      ", and a failing test's own network log is what the platform reads the cause from. It keeps " +
      "a trace only for a test that fails; the recording still runs for every action of every test " +
      "and slows each one, so measure a timing budget once with `--trace=off` before changing the app.");
  }
}
