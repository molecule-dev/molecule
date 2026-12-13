using System.Globalization;
using System.Runtime.CompilerServices;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Core;

public sealed record SuiteFilterStrip(string Command, string Dropped);

public sealed record SuiteRunPipelinePlacement(bool Piped, bool Unplaced);

public sealed record StreamingBackgroundResult(
  string Command,
  IReadOnlyList<string> Changes,
  string? ReportPath = null,
  string? Error = null);

public sealed record PlaywrightRunReportRewrite(string Command, string? ReportPath);

public sealed record SuiteBudgetRewrite(
  string Command,
  IReadOnlyList<string> Placed,
  IReadOnlyList<string> Unplaced);

public sealed record SuiteConfigRewrite(string Command, bool Placed);

public sealed record SliceLinesResult(
  string Text,
  int Offset,
  int Lines,
  int TotalLines,
  bool Truncated);

public sealed record RunningLogRead(string Text, long? Bytes);

public sealed record FailedTest(string Where, string Title, double? Seconds);

public sealed record RepeatingFailure(
  int Count,
  string? Message,
  double? Seconds,
  IReadOnlyList<FailedTest> Tests);

public sealed class UniversalCause
{
  public int Count { get; init; }
  public IReadOnlyList<string> Files { get; init; } = [];
  public bool PageRendersNothing { get; init; }
  public string? PageError { get; init; }
  public IReadOnlyList<FailedTest>? Tests { get; init; }
}

public sealed record PrecedingClickInfo(string Call, string? Where = null);

public sealed class FailureCause
{
  public string? Message { get; init; }
  public double? Seconds { get; init; }
  public IReadOnlyList<FailedTest> Tests { get; init; } = [];
  public IReadOnlyList<string> Evidence { get; init; } = [];
  public double? BudgetMs { get; init; }
  public required string Kind { get; init; }
  public IReadOnlyList<string>? PageShowed { get; init; }
  public PrecedingClickInfo? PrecedingClick { get; init; }
}

public sealed class CausePageErrors
{
  public required string Where { get; init; }
  public IReadOnlyList<string> Items { get; init; } = [];
  public IReadOnlyList<string>? Landmarks { get; init; }
  public bool? Populated { get; init; }
}

public sealed class FailureRunContext
{
  public required string Command { get; init; }
  public string? Cwd { get; init; }
  public string? Log { get; init; }
  public string? Config { get; init; }
  public IReadOnlyList<RunEnvSetting>? Env { get; init; }
}

public sealed class LogInlineFailureOptions
{
  public bool FinalOnly { get; init; }
  public bool NoRetries { get; init; }
  public bool ExcludeTestBudget { get; init; }
  public Action<string>? OnCause { get; init; }
}

public sealed class RepeatingFailureNoteOptions
{
  public required string TaskId { get; init; }
  public required string Log { get; init; }
  public required string Stop { get; init; }
  public UniversalCause? Universal { get; init; }
  public FailureRunContext? Run { get; init; }
  public bool EditsInvalidateRun { get; init; }
}

public sealed record FusedLineInfo(int Line, string Text);

public sealed record InstalledPackageFacts(bool Symlink, bool Installed);

public static partial class AiTools
{
  private static double JsRound(double value) => Math.Floor(value + 0.5);

  private static bool TryAsJsNumber(object? value, out double number)
  {
    number = 0;
    if (value is null) return true;
    switch (value)
    {
      case double d:
        number = d;
        return double.IsFinite(d);
      case float f:
        number = f;
        return double.IsFinite(f);
      case int i:
        number = i;
        return true;
      case long l:
        number = l;
        return true;
      case decimal m:
        number = (double)m;
        return true;
      case bool b:
        number = b ? 1 : 0;
        return true;
      case string s:
        var trimmed = s.Trim();
        if (trimmed.Length == 0) { number = 0; return true; }
        return double.TryParse(trimmed, NumberStyles.Float, CultureInfo.InvariantCulture, out number) && double.IsFinite(number);
      case JsonValue jv:
        if (jv.TryGetValue<double>(out var jd)) { number = jd; return double.IsFinite(jd); }
        if (jv.TryGetValue<long>(out var jl)) { number = jl; return true; }
        if (jv.TryGetValue<int>(out var ji)) { number = ji; return true; }
        if (jv.TryGetValue<bool>(out var jb)) { number = jb ? 1 : 0; return true; }
        if (jv.TryGetValue<string>(out var js)) return TryAsJsNumber(js, out number);
        return false;
      default:
        return false;
    }
  }

  private static string ToBase36(long value)
  {
    const string digits = "0123456789abcdefghijklmnopqrstuvwxyz";
    if (value <= 0) return "0";
    var chars = new Stack<char>();
    var n = value;
    while (n > 0)
    {
      chars.Push(digits[(int)(n % 36)]);
      n /= 36;
    }
    return new string(chars.ToArray());
  }

  private static bool TryParseBase36(string text, out long value)
  {
    value = 0;
    if (string.IsNullOrEmpty(text)) return false;
    long acc = 0;
    foreach (var ch in text)
    {
      int d;
      if (ch is >= '0' and <= '9') d = ch - '0';
      else if (ch is >= 'a' and <= 'z') d = ch - 'a' + 10;
      else if (ch is >= 'A' and <= 'Z') d = ch - 'A' + 10;
      else return false;
      if (acc > (long.MaxValue - d) / 36) return false;
      acc = acc * 36 + d;
    }
    value = acc;
    return true;
  }

  // ── Shell quoting, control chars, secret redaction (utilities.ts) ──────────

  public static string ShellQuote(string s)
  {
    if (s is null)
      throw new ArgumentException("shellQuote expected a string, received undefined", nameof(s));
    return "'" + s.Replace("'", "'\\''") + "'";
  }

  private static readonly Regex ControlCharsRx = new(@"[\x00-\x08\x0B\x0C\x0E-\x1F]", RegexOptions.CultureInvariant);

  public static string StripControlChars(string s) => ControlCharsRx.Replace(s, "");

  private const string SecretKeywords =
    "SECRET|PASSWORD|PASSWD|PWD|TOKEN|API_KEY|APIKEY|PRIVATE_KEY|DATABASE_URL|REDIS_URL|AUTH(?!OR(?!IZ))|CREDENTIAL|ACCESS_KEY|SIGNING_KEY|ENCRYPTION_KEY|CONNECTION_STRING|SERVICE_ACCOUNT|DSN|SMTP_PASS|_KEY";

  private static readonly Regex SecretKeyPatternRx = new(
    $@"^(.*(?:{SecretKeywords})[A-Za-z0-9_]*)=(?![{{<])(.+)$",
    RegexOptions.IgnoreCase | RegexOptions.Multiline | RegexOptions.CultureInvariant);

  private static readonly Regex SecretEnvAssignmentRx = new(
    $@"^((?:export[ \t]+)?[A-Za-z0-9_]*(?:{SecretKeywords})[A-Za-z0-9_]*)=(?![{{<])(.+)$",
    RegexOptions.IgnoreCase | RegexOptions.Multiline | RegexOptions.CultureInvariant);

  private static readonly Regex SecretJsonDqRx = new(
    $@"((?<![\w@/.-])['""]?(?:\w*(?:{SecretKeywords})\w*)['""]?\s*[:=]\s*)""(?:[^""\\\n]|\\.)*(?:""|(?=\n)|$)",
    RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

  private static readonly Regex SecretJsonSqRx = new(
    $@"((?<![\w@/.-])['""]?(?:\w*(?:{SecretKeywords})\w*)['""]?\s*[:=]\s*)'(?:[^'\\\n]|\\.)*(?:'|(?=\n)|$)",
    RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

  private static readonly HashSet<string> NonSecretValues = new(StringComparer.Ordinal)
  {
    "current-password",
    "new-password",
    "one-time-code",
    "webauthn",
    "password",
    "username",
  };

  private static readonly Regex UnionTailRx = new(@"^\s*\|", RegexOptions.CultureInvariant);
  private static readonly Regex TypeDeclPrefixRx = new(@"\btype\s+$", RegexOptions.CultureInvariant);
  private static readonly Regex SemverInnerRx = new(@"^[\^~]?\d+\.\d+\.\d+(?:[-+][\w.-]+)?$", RegexOptions.CultureInvariant);

  private static string ReplaceJsonSecret(string whole, Match match, char quote)
  {
    var prefix = match.Groups[1].Value;
    var val = match.Value[prefix.Length..];
    var inner = JsSlice(val, 1, -1);
    var offset = match.Index;
    if (UnionTailRx.IsMatch(whole[(offset + match.Length)..])) return match.Value;
    var preStart = Math.Max(0, offset - 16);
    if (TypeDeclPrefixRx.IsMatch(whole[preStart..offset])) return match.Value;
    if (SemverInnerRx.IsMatch(inner)) return match.Value;
    if (inner.Length == 0 || NonSecretValues.Contains(inner.ToLowerInvariant())) return match.Value;
    return $"{prefix}{quote}[REDACTED]{quote}";
  }

  public static string RedactSecrets(string s)
  {
    var step1 = SecretKeyPatternRx.Replace(s, m => $"{m.Groups[1].Value}=[REDACTED]");
    var step2 = SecretJsonDqRx.Replace(step1, m => ReplaceJsonSecret(step1, m, '"'));
    return SecretJsonSqRx.Replace(step2, m => ReplaceJsonSecret(step2, m, '\''));
  }

  public static string RedactSecretsInCode(string s) =>
    SecretEnvAssignmentRx.Replace(s, m => $"{m.Groups[1].Value}=[REDACTED]");

  private static readonly Regex RedactionMaskRx = new(@"'\[REDACTED\]'|""\[REDACTED\]""|=[ \t]*\[REDACTED\]", RegexOptions.CultureInvariant);

  public static string? AddedRedactionMask(string next, string previous)
  {
    var before = RedactionMaskRx.Matches(previous).Count;
    var after = RedactionMaskRx.Matches(next);
    if (after.Count <= before) return null;
    return before < after.Count ? after[before].Value : (after.Count > 0 ? after[0].Value : "[REDACTED]");
  }

  private static readonly Regex SourceFileRx = new(@"\.(?:[cm]?[jt]sx?|css|scss|html|vue|svelte|md|sql|hurl)$", RegexOptions.CultureInvariant);
  private static readonly HashSet<string> InspectionPrograms = new(StringComparer.Ordinal) { "find", "ls", "wc" };
  private static readonly Regex FindNotInspectionRx = new(@"^-(?:exec|execdir|ok|okdir|delete|fls|fprint|fprint0|fprintf)", RegexOptions.CultureInvariant);

  private static string? SourceReadLiteral(string word)
  {
    if (word.Contains('$') || word.Contains('`')) return null;
    if (Regex.IsMatch(word, @"^'[^']*'$")) return word[1..^1];
    if (Regex.IsMatch(word, @"^""(?:[^""\\]|\\.)*""$"))
      return Regex.Replace(word[1..^1], @"\\([""\\])", "$1");
    return Regex.IsMatch(word, @"^[a-zA-Z0-9_./:@%+,=-]+$") ? word : null;
  }

  private static readonly Dictionary<string, (Regex Flags, string[] Values)> SourcePrintOptions = new(StringComparer.Ordinal)
  {
    ["cat"] = (new(@"^-[AbeEnstTv]+$", RegexOptions.CultureInvariant), []),
    ["head"] = (new(@"^(?:-\d+|-[qv]|-[nc]\d+|--(?:lines|bytes)=\d+)$", RegexOptions.CultureInvariant), ["-n", "-c"]),
    ["tail"] = (new(@"^(?:-\d+|-[qv]|-[nc]\+?\d+|--(?:lines|bytes)=\+?\d+)$", RegexOptions.CultureInvariant), ["-n", "-c"]),
    ["nl"] = (new(@"^-b[ant]$", RegexOptions.CultureInvariant), ["-b", "-d", "-f", "-h", "-i", "-l", "-n", "-s", "-v", "-w"]),
    ["grep"] = (new(@"^(?:-[nEHhivwxFobcsq]+|-[ABC]\d+)$", RegexOptions.CultureInvariant), ["-A", "-B", "-C"]),
    ["rg"] = (new(@"^(?:-[nHhivwxFocqs]+|-[ABC]\d+)$", RegexOptions.CultureInvariant), ["-A", "-B", "-C"]),
    ["sort"] = (new(@"^-[bdfgimnruVz]+$", RegexOptions.CultureInvariant), ["-k", "-t"]),
    ["uniq"] = (new(@"^-[cdui]+$", RegexOptions.CultureInvariant), ["-f", "-s", "-w"]),
    ["wc"] = (new(@"^-[clmwL]+$", RegexOptions.CultureInvariant), []),
    ["cut"] = (new(@"^-s$", RegexOptions.CultureInvariant), ["-b", "-c", "-d", "-f"]),
  };

  private static List<string>? SourcePrintFiles(string program, IReadOnlyList<string> args)
  {
    if (program == "sed")
    {
      return args.Count >= 2 && args[0] == "-n" && Regex.IsMatch(args[1], @"^\d+(?:,\d+)?p$")
        ? args.Skip(2).ToList()
        : null;
    }
    if (!SourcePrintOptions.TryGetValue(program, out var options)) return null;
    var search = program is "grep" or "rg";
    var files = new List<string>();
    var pattern = search && args.Contains("-e");
    var optionsEnded = false;
    for (var i = 0; i < args.Count; i++)
    {
      var arg = args[i];
      if (!optionsEnded && arg == "--")
      {
        optionsEnded = true;
      }
      else if (!optionsEnded && search && arg == "-e")
      {
        if (++i >= args.Count) return null;
        pattern = true;
      }
      else if (!optionsEnded && options.Values.Contains(arg))
      {
        if (++i >= args.Count) return null;
      }
      else if (!optionsEnded && arg.StartsWith('-'))
      {
        if (!options.Flags.IsMatch(arg)) return null;
      }
      else if (search && !pattern)
      {
        pattern = true;
      }
      else
      {
        files.Add(arg);
      }
    }
    return search && !pattern ? null : files;
  }

  public static bool PrintsOnlySource(string command) => PrintsOnly(command, false);

  public static bool IsReadOnlyInspection(string command) => PrintsOnly(command, true);

  private static bool PrintsOnly(string command, bool inspection)
  {
    if (Regex.IsMatch(command, @"\.env\b")) return false;
    var prints = false;
    var previousEnd = 0;
    foreach (var located in LocatedCommandSegments(command))
    {
      var segment = located.Segment;
      if (
        segment is null ||
        located.Start is null ||
        located.End is null ||
        located.ProgramOffset is null ||
        located.Assignments.Count > 0 ||
        !Regex.IsMatch(JsSlice(command, previousEnd, located.Start.Value), @"^[\s;&|]*$") ||
        JsSlice(command, located.Start.Value, located.ProgramOffset.Value).Trim().Length != 0 ||
        JsSlice(command, located.ProgramOffset.Value, located.ProgramOffset.Value + segment.Program.Length) != segment.Program ||
        located.Separator is not ("" or ";" or "&&" or "\n" or "|") ||
        located.Terminator == "&"
      )
      {
        return false;
      }
      previousEnd = located.End.Value;
      var program = segment.Program;
      var label = program is "echo" or "printf";
      var args = new List<string>();
      foreach (var word in segment.Args)
      {
        if (!label && word == "2>/dev/null") continue;
        var literal = SourceReadLiteral(word);
        if (literal is null) return false;
        args.Add(literal);
      }
      var piped = located.Separator == "|" || located.Terminator == "|";
      if (program == "cd")
      {
        if (piped || args.Count != 1 || args[0].StartsWith('-')) return false;
      }
      else if (label)
      {
        if (piped || args.Count == 0) return false;
        if (program == "printf" && (args[0].StartsWith('-') || Regex.Replace(args[0], @"%%|%s", "").Contains('%')))
          return false;
      }
      else if (inspection && InspectionPrograms.Contains(program) && located.Separator != "|")
      {
        if (program == "find" && args.Any(arg => FindNotInspectionRx.IsMatch(arg))) return false;
        prints = true;
      }
      else
      {
        var filter = located.Separator == "|";
        var allowedProg = filter
          ? Regex.IsMatch(program, @"^(?:head|tail|sort|uniq|wc|cut|nl|grep)$")
          : Regex.IsMatch(program, @"^(?:cat|head|tail|nl|sed|grep|rg)$");
        if (!allowedProg) return false;
        var files = SourcePrintFiles(program, args);
        if (files is null) return false;
        if (filter)
        {
          if (files.Count != 0) return false;
        }
        else
        {
          if (files.Count == 0 || !files.All(file => !file.StartsWith('-') && SourceFileRx.IsMatch(file)))
            return false;
          prints = true;
        }
      }
    }
    return prints && Regex.IsMatch(JsSlice(command, previousEnd), @"^[\s;]*$");
  }

  public static bool IsEnvFilePath(string path)
  {
    var lastSlash = path.LastIndexOf('/');
    var baseName = lastSlash >= 0 ? path[(lastSlash + 1)..] : path;
    return baseName == ".env" || baseName.StartsWith(".env.", StringComparison.Ordinal) || baseName.EndsWith(".env", StringComparison.Ordinal);
  }

  private static readonly Regex DeclaredTimeoutRx = new(
    @"(?:^|[;&|]\s*|\s)timeout\s+(?:-[a-zA-Z-]+\s+)*(\d+)(?![\d.])",
    RegexOptions.CultureInvariant);

  public static double DeclaredBudgetSeconds(string command, object? timeoutParam = null)
  {
    double declared = 0;
    foreach (Match m in DeclaredTimeoutRx.Matches(command))
    {
      if (double.TryParse(m.Groups[1].Value, NumberStyles.Float, CultureInfo.InvariantCulture, out var s))
        declared = Math.Max(declared, s);
    }
    if (TryAsJsNumber(timeoutParam, out var asMs) && double.IsFinite(asMs) && asMs > 0)
      declared = Math.Max(declared, JsRound(asMs / 1000.0));
    return declared;
  }

  public static bool OutputIsWithheldUntilExit(string command) =>
    Regex.IsMatch(command, @"\|\s*(?:tail|head|grep|egrep|fgrep|sort|uniq|wc|jq)\b");

  public static string? OutputRedirectTarget(string command)
  {
    string? last = null;
    foreach (var statement in LocatedCommandSegments(command))
    {
      if (statement.Terminator == "&") continue;
      if (statement.RedirectTarget is not null) last = statement.RedirectTarget;
    }
    return last;
  }

  private static readonly Regex TrailingTailRx = new(@"\s*\|\s*tail(?:\s+-n)?\s+[-+]?\d+\s*$", RegexOptions.CultureInvariant);
  private static readonly Regex ReporterFlagRx = new(@"--reporter(=|\s+)(?:""([^""]*)""|'([^']*)'|(\S+))", RegexOptions.CultureInvariant);

  private sealed record ReporterFlagInfo(int Start, int End, string Separator, List<string> Values);

  private static ReporterFlagInfo? LastReporterFlag(string step)
  {
    Match? last = null;
    foreach (Match m in ReporterFlagRx.Matches(step)) last = m;
    if (last is null) return null;
    var val = last.Groups[2].Success ? last.Groups[2].Value
      : last.Groups[3].Success ? last.Groups[3].Value
      : last.Groups[4].Success ? last.Groups[4].Value : "";
    var values = val.Split(',').Select(v => v.Trim()).Where(v => v.Length > 0).ToList();
    return new ReporterFlagInfo(last.Index, last.Index + last.Length, last.Groups[1].Success ? last.Groups[1].Value : "=", values);
  }

  private static readonly HashSet<string> PrintingReporters = new(StringComparer.Ordinal) { "list", "line", "dot", "basic", "spec" };

  public const string PlaywrightFailuresInlineEnv = "PLAYWRIGHT_LIST_PRINT_FAILURES_INLINE";

  private static readonly Regex StatusCaptureStepRx = new(@"^[A-Za-z_][A-Za-z0-9_]*=(?:\$\?|""\$\?""|\$\{\?\})$", RegexOptions.CultureInvariant);
  private static readonly Regex StatusExitArithmeticRx = new(@"^[A-Za-z0-9_|&+\-*/%^<>=!~() \t]*$", RegexOptions.CultureInvariant);

  private static bool IsStatusOnlyStep(string step)
  {
    var text = step.Trim();
    var withoutCloser = Regex.Replace(text, @"[\s)}]+$", "");
    if (Regex.IsMatch(withoutCloser, @"^(?:echo|printf)\b") || withoutCloser == "true") return true;
    if (Regex.IsMatch(withoutCloser, @"^exit(?:\s+\S+)?$")) return true;
    if (StatusCaptureStepRx.IsMatch(withoutCloser)) return true;
    var arithmetic = Regex.Match(text, @"^exit\s+\$\(\((.*)\)\)$");
    return arithmetic.Success && StatusExitArithmeticRx.IsMatch(arithmetic.Groups[1].Value);
  }

  public static StreamingBackgroundResult StreamingBackgroundCommand(
    string command,
    DiagnosisRunContext? context = null,
    string? reportPath = null)
  {
    if (CommandPlan(command) is not null) return new StreamingBackgroundResult(command, []);
    if (CommandRunsNoTests(command)) return new StreamingBackgroundResult(command, []);
    var changes = new List<string>();
    var outCmd = ResolvePlaywrightSelectionPaths(command);
    if (outCmd != command)
    {
      changes.Add(
        "Resolved dot-relative Playwright file selections to absolute paths against the runner\u2019s " +
        "working directory: Playwright matches positional selections against absolute test-file paths.");
    }
    var filtered = SuiteFilterDrops(outCmd);
    if (filtered.Drops.Count > 0)
    {
      outCmd = filtered.Command;
      foreach (var dropped in filtered.Drops)
      {
        var tailOnly = TrailingTailRx.Match(dropped);
        changes.Add(
          tailOnly.Success && tailOnly.Value.Trim() == dropped
            ? $"Dropped the trailing `{dropped}`: it holds all output back until the command ends, " +
              "and wait_for_task returns the end of the log anyway."
            : $"Dropped `{dropped}` from after the test runner: a filtered log cannot be " +
              "diagnosed \u2014 the failing test\u2019s own error is not in it \u2014 and wait_for_task returns the " +
              "end of the full log anyway.");
      }
    }
    var tail = TrailingTailRx.Match(outCmd);
    if (tail.Success)
    {
      outCmd = outCmd[..tail.Index];
      changes.Add(
        $"Dropped the trailing `{tail.Value.Trim()}`: it holds all output back until the command ends, " +
        "and wait_for_task returns the end of the log anyway.");
    }
    var head = Regex.Match(outCmd, @"\s*\|\s*head(?:\s+-n)?\s+-?\d+\s*$");
    if (head.Success && IsPlaywrightRunCommand(outCmd))
    {
      outCmd = outCmd[..head.Index];
      changes.Add(
        $"Dropped the trailing `{head.Value.Trim()}`: Playwright prints its pass/fail count last, and it would be cut.");
    }
    var parts = Regex.Split(outCmd, @"&&|\|\||;");
    var stepIndex = parts.Length - 1;
    while (
      stepIndex > 0 &&
      (Regex.IsMatch(parts[stepIndex], @"^[\s)}]*$") || IsStatusOnlyStep(parts[stepIndex]))
    )
      stepIndex -= 1;
    var rawLastStep = stepIndex >= 0 && stepIndex < parts.Length ? parts[stepIndex] : "";
    var lastStep = Regex.Replace(rawLastStep, @"[\s)}]+$", "");
    var stepStart = rawLastStep.Length == 0 ? outCmd.Length : Math.Max(0, outCmd.LastIndexOf(rawLastStep, StringComparison.Ordinal));
    var runRedirect = OutputRedirectTarget(lastStep);
    var finalPlaywrightRun =
      IsPlaywrightRunCommand(lastStep) &&
      (runRedirect is null
        ? !Regex.Replace(lastStep, @"\d?>&\d", "").Contains('>')
        : runRedirect == OutputRedirectTarget(outCmd));

    bool AddToRun(string flag)
    {
      var run = LastSuiteRun(outCmd);
      if (run is null) return false;
      var runner = run.Value.Located[run.Value.At];
      var at = StatementArgumentEnd(outCmd, runner.Start, runner.End);
      if (at is null) return false;
      outCmd = $"{outCmd[..at.Value]} {flag}{outCmd[at.Value..]}";
      return true;
    }

    var reporters = finalPlaywrightRun ? LastReporterFlag(lastStep) : null;
    var reportWanted =
      reportPath is not null &&
      finalPlaywrightRun &&
      !Regex.IsMatch(outCmd, @"(?:^|[\s;])PLAYWRIGHT_JSON_OUTPUT_FILE=") &&
      !(reporters?.Values.Contains("json") ?? false);
    string? report = null;
    if (reporters is not null)
    {
      var printing = reporters.Values.Where(v => PrintingReporters.Contains(v)).ToList();
      var printerRewrite = printing.Count > 0 && !(printing.Count == 1 && printing[0] == "list");
      var addReport = reportWanted && !reporters.Values.Contains("json");
      if (printerRewrite || addReport)
      {
        var placed = false;
        var kept = new List<string>();
        foreach (var v in reporters.Values)
        {
          if (!PrintingReporters.Contains(v)) { kept.Add(v); continue; }
          if (placed) continue;
          placed = true;
          kept.Add("list");
        }
        var printers = string.Join(',', kept);
        if (addReport) kept.Add("json");
        outCmd =
          outCmd[..stepStart] +
          lastStep[..reporters.Start] +
          $"--reporter{reporters.Separator}{string.Join(',', kept)}" +
          lastStep[reporters.End..] +
          rawLastStep[lastStep.Length..] +
          outCmd[(stepStart + rawLastStep.Length)..];
        if (printerRewrite)
        {
          changes.Add(
            printing.Contains("list")
              ? $"Dropped `{string.Join(',', printing.Where(v => v != "list"))}` from your `--reporter={string.Join(',', reporters.Values)}`: " +
                "two reporters that both print each failure write every test result into the log " +
                "twice \u2014 the whole log doubled for nothing (X1 flash-m83) \u2014 so this run keeps " +
                "`list` alone."
              : $"Switched the test reporters to `--reporter{reporters.Separator}{printers}`: " +
                "`list` writes each test result as it finishes and is the shape the platform reads " +
                "back from a background run, and it is the only printing reporter \u2014 two of them " +
                "write every result into the log twice (X1 flash-m83).");
        }
        if (addReport) report = reportPath;
      }
    }
    else if (finalPlaywrightRun && AddToRun(reportWanted ? "--reporter=list,json" : "--reporter=list"))
    {
      if (reportWanted) report = reportPath;
      changes.Add(
        "Added `--reporter=list` so each test result is written to the log as it finishes " +
        "(the config reporter may print nothing until the end).");
    }
    if (report is not null)
      outCmd = $"export {PlaywrightReportEnv}={ShellQuote(report)}; {outCmd}";
    outCmd = $"export {PlaywrightFailuresInlineEnv}=1; {outCmd}";
    var endsOnListReporter =
      finalPlaywrightRun &&
      (reporters is null || reporters.Values.Any(v => PrintingReporters.Contains(v)));
    if (endsOnListReporter)
    {
      changes.Add(
        "Each failure\u2019s own error is now written into the log as that test fails, not only in the " +
        "summary at the end \u2014 so a run that is still walking already says what its failures are, " +
        "and you need not wait for it to end to start on them.");
    }
    if (finalPlaywrightRun)
    {
      var scoped = RequestScopedCommand(outCmd, context?.ApprovedExclusions ?? [], ShellQuote);
      outCmd = scoped.Command;
      if (!string.IsNullOrEmpty(scoped.Note)) changes.Add(scoped.Note);
    }
    var earlier = EarlierPlaywrightReporters(outCmd);
    if (earlier.Changes.Count > 0)
    {
      outCmd = earlier.Command;
      changes.AddRange(earlier.Changes);
    }
    return new StreamingBackgroundResult(outCmd, changes, report);
  }

  private sealed record EarlierReporterRewrite(string Kind, string From);

  private static (string Command, List<string> Changes) EarlierPlaywrightReporters(string command)
  {
    var located = LocatedSegmentsInternal(command);
    var runs = new List<int>();
    for (var i = 0; i < located.Count; i++)
    {
      if (SuiteRunCommandsRx.Any(rx => rx.IsMatch(located[i].Segment.Text)))
        runs.Add(i);
    }
    var rewrites = new List<EarlierReporterRewrite>();
    var outCmd = command;
    for (var idx = runs.Count - 2; idx >= 0; idx--)
    {
      var at = runs[idx];
      var site = located[at];
      if (site.Start is null || site.End is null) continue;
      var raw = outCmd[site.Start.Value..site.End.Value];
      if (!IsPlaywrightRunCommand(raw)) continue;
      var reporters = LastReporterFlag(raw);
      if (reporters is null)
      {
        var insertAt = StatementArgumentEnd(outCmd, site.Start, site.End);
        if (insertAt is null) continue;
        outCmd = $"{outCmd[..insertAt.Value]} --reporter=list{outCmd[insertAt.Value..]}";
        rewrites.Add(new EarlierReporterRewrite("added", ""));
        continue;
      }
      var printing = reporters.Values.Where(v => PrintingReporters.Contains(v)).ToList();
      if (printing.Count == 0) continue;
      if (printing.Count == 1 && printing[0] == "list") continue;
      var placed = false;
      var kept = new List<string>();
      foreach (var value in reporters.Values)
      {
        if (!PrintingReporters.Contains(value)) { kept.Add(value); continue; }
        if (placed) continue;
        placed = true;
        kept.Add("list");
      }
      outCmd =
        outCmd[..(site.Start.Value + reporters.Start)] +
        $"--reporter{reporters.Separator}{string.Join(',', kept)}" +
        outCmd[(site.Start.Value + reporters.End)..];
      rewrites.Add(new EarlierReporterRewrite(
        printing.Contains("list") ? "dropped" : "switched",
        string.Join(',', reporters.Values)));
    }
    var changes = new List<string>();
    int CountKind(string kind) => rewrites.Count(r => r.Kind == kind);
    var addedCount = CountKind("added");
    if (addedCount > 0)
    {
      changes.Add(
        $"Added `--reporter=list` to {(addedCount == 1 ? "the earlier test run" : "each earlier test run")} " +
        "so each test result is written to the log as it finishes (a config reporter may print " +
        "nothing until the end).");
    }
    var switchedCount = CountKind("switched");
    if (switchedCount > 0)
    {
      changes.Add(
        $"Switched {(switchedCount == 1 ? "the earlier test run\u2019s" : "each earlier test run\u2019s")} " +
        "reporters to `--reporter=list`: `list` writes each test result as it finishes and is " +
        "the shape the platform reads back, and it is the only printing reporter \u2014 two of them " +
        "write every result into the log twice (X1 flash-m83).");
    }
    var dropped = rewrites.FirstOrDefault(r => r.Kind == "dropped");
    if (dropped is not null)
    {
      var droppedCount = CountKind("dropped");
      changes.Add(
        "Dropped a second printing reporter from " +
        $"{(droppedCount == 1 ? "the earlier test run\u2019s" : "each earlier test run\u2019s")} " +
        $"`--reporter={dropped.From}`: two reporters that both print each failure write every " +
        "test result into the log twice, so this run keeps `list` alone.");
    }
    return (outCmd, changes);
  }

  public static PlaywrightRunReportRewrite WithPlaywrightRunReport(string command, string reportPath)
  {
    var unchanged = new PlaywrightRunReportRewrite(command, null);
    if (reportPath.Length == 0) return unchanged;
    if (!IsPlaywrightRunCommand(command)) return unchanged;
    if (Regex.IsMatch(command, @"(?:^|[\s;])PLAYWRIGHT_JSON_OUTPUT_FILE=")) return unchanged;
    var run = LastSuiteRun(command);
    if (run is null) return unchanged;
    var runner = run.Value.Located[run.Value.At];
    if (runner.Start is null || runner.End is null) return unchanged;
    var at = StatementArgumentEnd(command, runner.Start, runner.End);
    if (at is null) return unchanged;
    var flag = LastReporterFlag(command[runner.Start.Value..at.Value]);
    if (flag is null || flag.Values.Contains("json")) return unchanged;
    var start = runner.Start.Value + flag.Start;
    var end = runner.Start.Value + flag.End;
    var rewritten =
      command[..start] +
      $"--reporter{flag.Separator}{string.Join(',', flag.Values.Concat(["json"]))}" +
      command[end..];
    return new PlaywrightRunReportRewrite(
      $"export {PlaywrightReportEnv}={ShellQuote(reportPath)}; {rewritten}",
      reportPath);
  }

  private static readonly Regex[] SuiteRunCommandsRx =
  [
    new(@"^playwright\s+test\b", RegexOptions.CultureInvariant),
    new(@"^vitest\b", RegexOptions.CultureInvariant),
    new(@"^hurl\s+[^|\n]*(?:--test|\.hurl)", RegexOptions.CultureInvariant),
    new(@"^run-(?:api-)?(?:hurl-)?tests?[\w-]*\.sh\b", RegexOptions.CultureInvariant),
  ];

  public static IReadOnlyList<string> SuiteRunStatements(string command)
  {
    command = LogicalCommandText(command);
    if (CommandRunsNoTests(command)) return [];
    return CommandSegments(command)
      .Where(segment => SuiteRunCommandsRx.Any(rx => rx.IsMatch(segment.Text)) && !CommandRunsNoTests(segment.Text))
      .Select(segment => segment.Text)
      .ToList();
  }

  public static bool IsSuiteRunCommand(string command) => SuiteRunStatements(command).Count > 0;

  public static string? RepeatedSuiteRunError(string command)
  {
    if (CommandRunsNoTests(command)) return null;
    var steps = LocatedCommandSegments(command);
    if (steps.Count <= 1) return null;
    var first = steps[0];
    var segment = first.Segment;
    if (segment is null) return null;
    var firstAssign = string.Join('\0', first.Assignments);
    if (steps.Any(step =>
      step.Segment is null ||
      step.Start is null ||
      step.End is null ||
      step.RedirectTarget is not null ||
      step.Separator == "|" ||
      step.Terminator == "|" ||
      step.Segment.Args.Any(arg => arg.Contains('<') || arg.Contains('>')) ||
      !SuiteRunCommandsRx.Any(rx => rx.IsMatch(step.Segment.Text)) ||
      step.Segment.Text != segment.Text ||
      string.Join('\0', step.Assignments) != firstAssign))
      return null;
    var last = steps[^1];
    var single = StreamingBackgroundCommand(command[last.Start!.Value..last.End!.Value]).Command;
    var listed = string.Join(", ", steps.Select((step, i) => $"step {i + 1}: `{step.Segment!.Text}`"));
    return
      $"This command runs the suite {(steps.Count == 2 ? "twice" : $"{steps.Count} times")} " +
      $"({listed}). One walk is the measurement; run exactly one: `{single}`";
  }

  private static readonly Regex BudgetFlagRx = new(@"^(--[A-Za-z][\w-]*)=(\S+)$", RegexOptions.CultureInvariant);

  private static (int Start, int End, int At)? SuiteRunnerArguments(string command)
  {
    var pipeline = LastSuiteRun(command);
    if (pipeline is null) return null;
    var runner = pipeline.Value.Located[pipeline.Value.At];
    if (runner.Start is null || runner.End is null) return null;
    var at = StatementArgumentEnd(command, runner.Start, runner.End);
    if (at is null) return null;
    return (runner.Start.Value, runner.End.Value, at.Value);
  }

  public static SuiteBudgetRewrite SuiteRunBudgetCommand(string command, IReadOnlyList<string> flags)
  {
    var placed = new List<string>();
    var unplaced = new List<string>();
    var outCmd = command;
    foreach (var flag in flags)
    {
      var parts = BudgetFlagRx.Match(flag);
      if (!parts.Success) { unplaced.Add(flag); continue; }
      var name = parts.Groups[1].Value;
      var value = parts.Groups[2].Value;
      var run = SuiteRunnerArguments(outCmd);
      if (run is null) { unplaced.Add(flag); continue; }
      var written = new Regex($@"(?:^|[\s;&|(]){EscapeRegExp(name)}(?:=|\s+)(['""]?)(\d[\d_]*)(?![\w%.])", RegexOptions.CultureInvariant);
      var text = outCmd[run.Value.Start..run.Value.At];
      Match? last = null;
      foreach (Match m in written.Matches(text)) last = m;
      if (last is not null)
      {
        var digits = last.Groups[2].Value;
        var at = run.Value.Start + last.Index + last.Length - digits.Length;
        outCmd = $"{outCmd[..at]}{value}{outCmd[(at + digits.Length)..]}";
        placed.Add($"{name}={value}");
        continue;
      }
      outCmd = $"{outCmd[..run.Value.At]} {flag}{outCmd[run.Value.At..]}";
      placed.Add(flag);
    }
    return new SuiteBudgetRewrite(outCmd, placed, unplaced);
  }

  private static readonly Regex ConfigArgumentRx = new(@"(?:^|[\s;&|(])(?:--config|-c)(?:=|\s+)", RegexOptions.CultureInvariant);

  public static SuiteConfigRewrite SuiteRunConfigCommand(string command, string config)
  {
    var run = SuiteRunnerArguments(command);
    if (run is null) return new SuiteConfigRewrite(command, false);
    var text = command[run.Value.Start..run.Value.At];
    (int Start, int End)? last = null;
    var searchFrom = 0;
    while (searchFrom <= text.Length)
    {
      var m = ConfigArgumentRx.Match(text, searchFrom);
      if (!m.Success) break;
      var start = m.Index + m.Length;
      if (start >= text.Length) break;
      var quote = text[start];
      if (quote is '"' or '\'')
      {
        var close = text.IndexOf(quote, start + 1);
        if (close == -1) { searchFrom = start; continue; }
        last = (start + 1, close);
        searchFrom = close + 1;
      }
      else
      {
        var valMatch = Regex.Match(text[start..], @"^[^\s;&|)]*");
        if (!valMatch.Success || valMatch.Value.Length == 0) { searchFrom = start; continue; }
        last = (start, start + valMatch.Value.Length);
        searchFrom = start + valMatch.Value.Length;
      }
    }
    if (last is null)
      return new SuiteConfigRewrite($"{command[..run.Value.At]} --config={config}{command[run.Value.At..]}", true);
    var from = run.Value.Start + last.Value.Start;
    var to = run.Value.Start + last.Value.End;
    return new SuiteConfigRewrite($"{command[..from]}{config}{command[to..]}", true);
  }

  public static (string Command, double? Seconds) WithoutSuiteTimeout(string command) =>
    WithoutTimeoutWrapper(command, segment => IsSuiteRunCommand(segment.Text));

  public static bool IsPlaywrightRunCommand(string command)
  {
    if (CommandRunsNoTests(command)) return false;
    return CommandSegments(command).Any(segment => Regex.IsMatch(segment.Text, @"^playwright\s+test\b"));
  }

  private sealed record LocatedSeg(CommandSegment Segment, int? Start, int? End, string Between);

  private static List<LocatedSeg> LocatedSegmentsInternal(string command)
  {
    var list = new List<LocatedSeg>();
    foreach (var located in LocatedCommandSegments(command))
    {
      if (located.Segment is null) continue;
      list.Add(new LocatedSeg(located.Segment, located.Start, located.End, located.Separator));
    }
    return list;
  }

  private static (List<LocatedSeg> Located, int At)? LastSuitePipeline(string command)
  {
    var run = LastSuiteRun(command);
    if (run is null) return null;
    for (var i = run.Value.At + 1; i < run.Value.Located.Count; i++)
    {
      if (run.Value.Located[i].Between.Trim() != "|") return null;
    }
    return run;
  }

  private static (List<LocatedSeg> Located, int At)? LastSuiteRun(string command)
  {
    var sites = SuiteRunSites(command);
    return sites.Count > 0 ? sites[^1] : null;
  }

  private static List<(List<LocatedSeg> Located, int At)> SuiteRunSites(string command)
  {
    if (CommandRunsNoTests(command)) return [];
    var located = LocatedSegmentsInternal(command);
    var sites = new List<(List<LocatedSeg>, int)>();
    for (var i = 0; i < located.Count; i++)
    {
      if (SuiteRunCommandsRx.Any(rx => rx.IsMatch(located[i].Segment.Text)))
        sites.Add((located, i));
    }
    return sites;
  }

  private sealed record SuiteFilterCutInfo(int Cut, int DropEnd, string Dropped);

  private static SuiteFilterCutInfo? SuiteFilterCut(string command, List<LocatedSeg> located, int at)
  {
    var end = at;
    for (var i = at + 1; i < located.Count; i++)
    {
      if (located[i].Between.Trim() != "|") break;
      end = i;
    }
    var first = end + 1;
    for (var i = end; i > at; i--)
    {
      if (!IsOutputOnlyFilter(located[i].Segment)) break;
      first = i;
    }
    if (first == end + 1) return null;
    var previous = located[first - 1];
    var stage = located[first];
    var lastDropped = located[end];
    if (previous.End is null || stage.Start is null || lastDropped.End is null) return null;
    var boundaries = new List<StatementBoundaryInfo>();
    for (var i = first; i <= end; i++)
    {
      var droppedStage = located[i];
      if (droppedStage.End is null) return null;
      var boundary = StatementBoundary(command, droppedStage.Start, droppedStage.End);
      if (boundary is null || boundary.LeavesGroupOpen) return null;
      if (i < end && boundary.TextEnd != droppedStage.End.Value) return null;
      boundaries.Add(boundary);
    }
    if (boundaries.Count == 0) return null;
    var dropEnd = boundaries[^1].TextEnd;
    var pipe = stage.Between.IndexOf('|');
    if (pipe < 0) return null;
    var cut = previous.End.Value + pipe;
    return new SuiteFilterCutInfo(cut, dropEnd, command[cut..dropEnd].Trim());
  }

  private static (string Command, List<string> Drops) SuiteFilterDrops(string command)
  {
    var cuts = new List<SuiteFilterCutInfo>();
    foreach (var site in SuiteRunSites(command))
    {
      var cut = SuiteFilterCut(command, site.Located, site.At);
      if (cut is not null) cuts.Add(cut);
    }
    if (cuts.Count == 0) return (command, []);
    var outCmd = command;
    foreach (var cut in cuts.OrderByDescending(c => c.Cut))
      outCmd = $"{outCmd[..cut.Cut].TrimEnd()}{outCmd[cut.DropEnd..]}";
    return (outCmd, cuts.Select(c => c.Dropped).ToList());
  }

  public static SuiteFilterStrip StripTrailingSuiteFilters(string command)
  {
    var (outCmd, drops) = SuiteFilterDrops(command);
    return new SuiteFilterStrip(outCmd, string.Join(' ', drops));
  }

  public static SuiteRunPipelinePlacement SuiteRunPipelinePlacement(string command)
  {
    var located = LocatedSegmentsInternal(command);
    var pipeline = LastSuitePipeline(command);
    if (pipeline is not null)
    {
      var stages = pipeline.Value.Located.Skip(pipeline.Value.At).ToList();
      var unplaced = stages.Any(stage => stage.Start is null);
      return new SuiteRunPipelinePlacement(pipeline.Value.Located.Count > pipeline.Value.At + 1, unplaced);
    }
    if (CommandRunsNoTests(command)) return new SuiteRunPipelinePlacement(false, false);
    var runner = located.FirstOrDefault(stage => SuiteRunCommandsRx.Any(rx => rx.IsMatch(stage.Segment.Text)));
    if (runner is null) return new SuiteRunPipelinePlacement(false, false);
    return new SuiteRunPipelinePlacement(false, runner.Start is null);
  }

  public static bool SuiteRunPipedAfterRunner(string command) =>
    SuiteRunPipelinePlacement(command).Piped;

  public static (string Launch, string Note) SuiteRunPriorityLaunch(string command, string launch)
  {
    if (!IsSuiteRunCommand(command)) return (launch, "");
    return (
      "p=''; nice -n 10 true >/dev/null 2>&1 && p='nice -n 10'; " +
      "ionice -c3 true >/dev/null 2>&1 && p=\"$p ionice -c3\"; " +
      $"$p {launch}",
      "Started at lower CPU and IO priority, so commands you run while it works stay " +
      "responsive (the suite itself may take a little longer).");
  }

  // ── Command blocking ────────────────────────────────────────────────────────

  private static string UnquoteShellWord(string word) =>
    Regex.Replace(word, @"^(['""])(.*)\1$", "$2");

  private static readonly Regex ProcEnvironRx = new(@"^/proc/(?:\d+|self)/environ(?:/|$)", RegexOptions.CultureInvariant);
  private static readonly Regex ProcPathRx = new(@"^/proc(?:/|$)", RegexOptions.CultureInvariant);
  private static readonly Regex MolSecretsRx = new(@"^/etc/mol(?:/|$)", RegexOptions.CultureInvariant);

  private static bool ReadsSecretFile(string program, IReadOnlyList<string> args)
  {
    var words = args.Select(UnquoteShellWord).ToList();
    var first = words.Count > 0 ? words[0] : "";
    return program switch
    {
      "cat" => words.Any(word =>
        Regex.IsMatch(word, @"^/etc/environment(?:/|\.|$)") ||
        word.StartsWith("/root/.bashrc", StringComparison.Ordinal) ||
        ProcEnvironRx.IsMatch(word) ||
        MolSecretsRx.IsMatch(word)),
      "sed" or "awk" or "cp" => words.Any(word => ProcEnvironRx.IsMatch(word) || MolSecretsRx.IsMatch(word)),
      "xargs" => words.Any(word => ProcEnvironRx.IsMatch(word)),
      "dd" => words.Any(word => Regex.IsMatch(word, @"/proc(?:/|$)") || MolSecretsRx.IsMatch(word)),
      "base64" or "head" or "less" or "od" or "strings" or "tail" or "xxd" =>
        ProcPathRx.IsMatch(first) || words.Any(word => MolSecretsRx.IsMatch(word)),
      _ => false,
    };
  }

  private static bool DumpsEnvironment(string program, IReadOnlyList<string> args)
  {
    var words = args.Select(UnquoteShellWord).ToList();
    if (program is "env" or "printenv") return true;
    if (program == "export") return words.All(w => w is "-p" or "--print");
    if (program == "set") return words.Count == 0;
    if (program == "declare")
      return words.Count == 0 || (words.All(w => w.StartsWith('-')) && words.Any(w => Regex.IsMatch(w, @"^-[A-Za-z]*[px]")));
    return false;
  }

  private static readonly HashSet<string> InterpreterPrograms = new(StringComparer.Ordinal)
  {
    "node", "perl", "python", "python2", "python3", "ruby",
  };

  private static readonly Regex InterpreterEnvDumpRx = new(
    @"(?:^|\s)(?:-e|-c)\s[^\n]*(?:os\.environ|process\.env|ENV\[|%ENV|ENVIRON)",
    RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

  private static bool DumpsEnvironmentFromInterpreter(string program, string text) =>
    InterpreterPrograms.Contains(program) && InterpreterEnvDumpRx.IsMatch(text);

  private static readonly Regex BlockedProcRedirectRx = new(@"(?:<\s*/proc/(?:\d+|self)/environ)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  private static readonly Regex BlockedMolRedirectRx = new(@"(?:<\s*/etc/mol)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

  public static string? CheckBlockedCommand(string command)
  {
    const string envDumpSteer =
      " Nothing in this command ran \u2014 none of its other parts either, so run those again " +
      "without the dump." +
      " You do NOT need to dump it: the managed service values (DATABASE_URL, etc.) are already " +
      "in the process environment \u2014 read them IN CODE via process.env / your config loader, or " +
      "check the project's provisioned env file to see WHICH services exist. Printing them only " +
      "leaks secrets into the transcript. To check whether ONE variable is set without printing " +
      "it: `test -n \"$NAME\" && echo set || echo missing`.";
    var statements = ExecutedCommands(command);
    if (statements.Any(s => DumpsEnvironment(s.Program, s.Args) || ReadsSecretFile(s.Program, s.Args)))
      return $"Command blocked: dumping environment variables is not allowed.{envDumpSteer}";
    if (BlockedProcRedirectRx.IsMatch(command))
      return "Command blocked: /proc/environ access is not allowed." + envDumpSteer;
    if (BlockedMolRedirectRx.IsMatch(command))
      return "Command blocked: /etc/mol (platform secrets) access is not allowed." + envDumpSteer;
    if (statements.Any(s => DumpsEnvironmentFromInterpreter(s.Program, s.Text)))
      return $"Command blocked: dumping the environment from an interpreter is not allowed.{envDumpSteer}";
    return null;
  }

  // ── Path resolution, globs, find helpers ────────────────────────────────────

  private static string RootedPath(string path, string projectRoot)
  {
    var clean = path.Replace("\0", "");
    return clean.StartsWith('/') ? PosixPath.Normalize(clean) : PosixPath.Normalize($"{projectRoot}/{clean}");
  }

  public static string ResolvePath(string path, string projectRoot)
  {
    var root = PosixPath.Resolve(projectRoot);
    if (path.Length == 0 || path == "/") return root;
    var resolved = RootedPath(path, root);
    if (resolved != root && !resolved.StartsWith(root == "/" ? "/" : root + "/", StringComparison.Ordinal))
      return root;
    return resolved;
  }

  public static bool IsOutsideRoot(string path, string projectRoot)
  {
    if (path.Length == 0 || path == "/") return false;
    var root = PosixPath.Resolve(projectRoot);
    var resolved = RootedPath(path, root);
    return resolved != root && !resolved.StartsWith(root == "/" ? "/" : root + "/", StringComparison.Ordinal);
  }

  private static string WithoutQuotes(string word)
  {
    if (word.Length >= 2 && (word[0] == '\'' || word[0] == '"') && word[^1] == word[0])
      return word[1..^1];
    return word;
  }

  public static bool CommandStartsWithCdInto(string command, string directory, string projectRoot)
  {
    var located = LocatedCommandSegments(command);
    if (located.Count == 0) return false;
    var first = located[0];
    if (first.Segment is null || first.Segment.Program != "cd") return false;
    if ((first.ShellScope?.Count ?? 0) > 0) return false;
    if (first.Terminator is not ("&&" or ";" or "\n" or "")) return false;
    if (first.Segment.Args.Count != 1) return false;
    var target = WithoutQuotes(first.Segment.Args[0]);
    return RootedPath(target, projectRoot) == RootedPath(directory, projectRoot);
  }

  public static bool IsValidGlob(string pattern) =>
    Regex.IsMatch(pattern, @"^[A-Za-z0-9@*?._/()[\]-]+$");

  public const int MaxBraceGlobAlternatives = 16;

  public const string BraceGlobHint =
    "or one brace group of up to 16 comma-separated alternatives such as *.{ts,tsx}.";

  public static IReadOnlyList<string>? ExpandBraceGlob(string pattern)
  {
    var open = pattern.IndexOf('{');
    if (open == -1) return IsValidGlob(pattern) ? [pattern] : null;
    var close = pattern.IndexOf('}', open + 1);
    if (close == -1) return null;
    var nextOpen = pattern.IndexOf('{', open + 1);
    if (nextOpen != -1 && nextOpen < close) return null;
    if (pattern.IndexOf('}', close + 1) != -1) return null;
    var alternatives = pattern[(open + 1)..close].Split(',');
    if (alternatives.Length > MaxBraceGlobAlternatives) return null;
    if (alternatives.Any(alt => alt.Length == 0)) return null;
    var prefix = pattern[..open];
    var suffix = pattern[(close + 1)..];
    var expanded = alternatives.Select(alt => $"{prefix}{alt}{suffix}").ToList();
    return expanded.All(IsValidGlob) ? expanded : null;
  }

  private static List<string> PathPatternVariants(string pattern)
  {
    var rooted = Regex.Replace(pattern, @"^(?:\.?/)+", "");
    var outSet = new HashSet<string>(StringComparer.Ordinal);
    var outList = new List<string>();
    var pending = new Stack<(string Text, int From)>();
    pending.Push((rooted, 0));
    while (pending.Count > 0)
    {
      var (text, from) = pending.Pop();
      var at = text.IndexOf("**/", from, StringComparison.Ordinal);
      if (at == -1)
      {
        if (outSet.Add(text)) outList.Add(text);
        continue;
      }
      pending.Push((text, at + 3));
      pending.Push((text[..at] + text[(at + 3)..], at));
    }
    return outList;
  }

  public static string FindPatternArgs(string pattern)
  {
    if (!pattern.Contains('/')) return $"-name {ShellQuote(pattern)}";
    return FindPathArgs(pattern);
  }

  public static string FindPathArgs(string pattern)
  {
    var paths = PathPatternVariants(pattern).Select(p => $"-path {ShellQuote($"*/{p}")}").ToList();
    return paths.Count == 1 ? paths[0] : $@"\( {string.Join(" -o ", paths)} \)";
  }

  public static string? LiteralDirPrefix(string pattern, string? root = null)
  {
    var stripped = Regex.Replace(pattern, @"^(?:\.?/)+", "");
    var firstGlob = stripped.IndexOfAny(['?', '*', '[']);
    if (firstGlob == -1) return null;
    var at = stripped[..firstGlob].LastIndexOf('/');
    if (at <= 0) return null;
    var prefix = stripped[..at];
    if (prefix.Contains('/')) return prefix;
    if (root is null || !Regex.IsMatch(prefix, @"^@[^/*?[]+$")) return null;
    var trimmedRoot = root.TrimEnd('/');
    var lastSlash = trimmedRoot.LastIndexOf('/');
    var rootName = lastSlash >= 0 ? trimmedRoot[(lastSlash + 1)..] : trimmedRoot;
    return rootName == "node_modules" ? prefix : null;
  }

  public static bool IsCommandTimeout(object? error)
  {
    var message = error is Exception ex ? ex.Message : error?.ToString() ?? "";
    return Regex.IsMatch(message, @"deadline[_ ]?exceeded|timed out|timeout", RegexOptions.IgnoreCase);
  }

  public static string SearchTimeoutError(string tool, string searched, string pattern, double seconds, string hint) =>
    $"{tool} timed out after {FormatJsDouble(seconds)}s searching {searched} for \"{pattern}\" \u2014 the sandbox stopped the " +
    $"command at its deadline, so there is no result (this is not an empty directory). {hint}";

  public static string? PathArgError(object? path, string tool)
  {
    if (path is JsonValue jv && jv.TryGetValue<string>(out var js)) path = js;
    if (path is not string s || string.IsNullOrWhiteSpace(s))
      return $"{tool} requires a non-empty \"path\" argument (a file path relative to the project root, e.g. \"api/src/handlers/index.ts\").";
    return null;
  }

  public static string? EmptyCallError(object? input, string tool)
  {
    var empty = input is null || (input is JsonObject jo && jo.Count == 0);
    return empty
      ? $"{tool} arrived with no arguments at all \u2014 the call was cut short, usually a truncated response. Send the whole call again."
      : null;
  }

  public static string? DirectoryReadHint(string message, string path)
  {
    if (Regex.IsMatch(message, @"EISDIR|is a directory", RegexOptions.IgnoreCase))
      return $"{path} is a directory, not a file. Use list_files to see its contents, then read_file a specific file inside it.";
    return null;
  }

  // ── Size constants, line slicing, HTML outline, truncation ──────────────────

  public const int MaxReadSize = 5 * 1024 * 1024;
  public const int MaxWriteSize = 10 * 1024 * 1024;
  public const int MaxOutputSize = 100 * 1024;
  public const int MaxSearchContextLines = 40;
  public const int MaxBatchReadFiles = 25;
  public const int MaxReadCallChars = 60_000;
  public const int ReadResultEnvelopeChars = 1_000;
  public const int MaxReadReturnChars = MaxReadCallChars - ReadResultEnvelopeChars;
  public const int SmallFileWholeChars = MaxReadReturnChars;
  public const int MaxHtmlInlineChars = 16 * 1024;
  public const int MaxHtmlOutlineLines = 200;
  private const int MaxHtmlOutlineLineChars = 200;
  public const int MaxSearchResults = 50;
  public const int MaxFindResults = 100;

  public static readonly IReadOnlyList<string> DefaultSearchExcludedDirs =
  [
    "node_modules",
    "bower_components",
    ".git",
    ".svn",
    ".hg",
    "CVS",
    "dist",
    ".next",
    ".vite",
    "molecule",
  ];

  public static SliceLinesResult? SliceLines(string content, object? offsetArg = null, object? limitArg = null)
  {
    double rawOffset = 0;
    var hasOffset = offsetArg is not null && TryAsJsNumber(offsetArg, out rawOffset) && rawOffset != 0;
    double rawLimit = 0;
    var hasLimit = limitArg is not null && TryAsJsNumber(limitArg, out rawLimit) && rawLimit > 0;
    if (!hasOffset && !hasLimit) return null;

    var all = content.Split('\n');
    var totalLines = all.Length;
    var fromEnd = hasOffset && rawOffset < 0;
    var offset = fromEnd
      ? Math.Max(1, totalLines + (int)Math.Truncate(rawOffset) + 1)
      : hasOffset
        ? Math.Min((int)Math.Truncate(rawOffset), totalLines)
        : 1;
    var limit = hasLimit ? (int)Math.Truncate(rawLimit) : totalLines - offset + 1;
    var startIdx = Math.Clamp(offset - 1, 0, totalLines);
    var count = Math.Clamp(limit, 0, totalLines - startIdx);
    var picked = all.Skip(startIdx).Take(count).ToArray();
    return new SliceLinesResult(
      string.Join('\n', picked),
      offset,
      picked.Length,
      totalLines,
      offset > 1 || offset - 1 + picked.Length < totalLines);
  }

  public static int SerializedChars(string text) =>
    JsonSerializer.Serialize(text, RelaxedJson).Length - 2;

  public static int LinesWithinSerialized(string content, int chars)
  {
    var used = 0;
    var lines = 0;
    foreach (var line in content.Split('\n'))
    {
      used += SerializedChars(line) + 2;
      if (used > chars && lines > 0) break;
      lines++;
    }
    return Math.Max(1, lines);
  }

  public static bool LooksLikeHtml(string text) =>
    Regex.IsMatch(text, @"^\s*(?:<!doctype\s+html|<html[\s>])", RegexOptions.IgnoreCase);

  public static string? HtmlOutline(string text, string label = "document")
  {
    if (!LooksLikeHtml(text)) return null;
    static string Size(int chars) =>
      chars >= 1024 ? $"{(int)JsRound(chars / 1024.0)} KB" : $"{chars} char{(chars == 1 ? "" : "s")}";
    var lines = text.Split('\n');
    var output = new List<string>();
    var skipped = 0;
    var skippedChars = 0;
    var truncated = false;
    void FlushSkipped()
    {
      if (skipped == 0) return;
      output.Add($"        \u2026 {skipped} more line{(skipped == 1 ? "" : "s")} ({Size(skippedChars)}) \u2026");
      skipped = 0;
      skippedChars = 0;
    }
    for (var i = 0; i < lines.Length; i++)
    {
      var line = lines[i];
      var trimmed = line.Trim();
      if (trimmed.Length > 0 && trimmed.StartsWith('<'))
      {
        if (output.Count >= MaxHtmlOutlineLines)
        {
          truncated = true;
          break;
        }
        FlushSkipped();
        var shown = trimmed.Length > MaxHtmlOutlineLineChars
          ? $"{trimmed[..MaxHtmlOutlineLineChars]}\u2026 ({trimmed.Length} chars on this line)"
          : trimmed;
        output.Add($"{(i + 1).ToString(CultureInfo.InvariantCulture).PadLeft(6)}  {shown}");
      }
      else
      {
        skipped++;
        skippedChars += line.Length + 1;
      }
    }
    FlushSkipped();
    var header =
      $"OUTLINE of {label} \u2014 {Size(text.Length)}, {lines.Length} lines. " +
      "Its tags and the tags that open each section, one line each; tag bodies (CSS, JS, text) are not shown." +
      (truncated ? $" (Outline capped at {MaxHtmlOutlineLines} lines.)" : "");
    return $"{header}\n\n{string.Join('\n', output)}";
  }

  public static string Truncate(string s, int maxLength)
  {
    if (s.Length <= maxLength) return s;
    return s[..maxLength] + "\n\n... (truncated)";
  }

  public static string TruncateMiddle(string s, int maxLength)
  {
    if (s.Length <= maxLength) return s;
    return WithRunTally(s, TruncateMiddleBody(s, Math.Max(maxLength / 2, maxLength - 200)));
  }

  private static readonly Regex TallyLineRx = new(
    @"^\s*\d+ (?:failed|passed|flaky|skipped|did not run|interrupted)\b[^\n]{0,40}$",
    RegexOptions.Multiline | RegexOptions.CultureInvariant);

  private static string WithRunTally(string original, string cut)
  {
    var lost = new List<string>();
    foreach (Match m in TallyLineRx.Matches(original))
    {
      var line = m.Value.Trim();
      if (!cut.Contains(line, StringComparison.Ordinal)) lost.Add(line);
    }
    return lost.Count > 0 ? $"{cut}\n[run tally] {string.Join(" \u00b7 ", lost)}" : cut;
  }

  private static string TruncateMiddleBody(string s, int maxLength)
  {
    const int noticeReserve = 140;
    var failures = FailureBlocks(s);
    if (maxLength <= noticeReserve && failures.Count == 0) return JsSlice(s, 0, maxLength);
    var budget = Math.Max(0, maxLength - noticeReserve);
    if (failures.Count > 0)
    {
      var headLen = Math.Min(400, (int)Math.Floor(budget * 0.1));
      var tailLen = Math.Min(600, (int)Math.Floor(budget * 0.1));
      var names = failures.Select(block => block.Split('\n')[0]).ToList();
      var room = Math.Max(0, budget - headLen - tailLen - string.Join('\n', names).Length - failures.Count);
      var kept = new List<string>();
      var detailed = 0;
      for (var index = 0; index < failures.Count; index++)
      {
        var block = failures[index];
        var separator = block.IndexOf('\n');
        var body = separator < 0 ? "" : block[(separator + 1)..].TrimEnd();
        var details = body.Length > 0 && room >= 200 ? BoundedFailureText(body, Math.Min(1500, room)) : "";
        kept.Add(names[index] + (details.Length > 0 ? "\n" + details : ""));
        if (details.Length > 0) detailed++;
        room -= details.Length;
      }
      var left = failures.Count - detailed;
      return
        JsSlice(s, 0, headLen) +
        $"\n\n... [middle truncated \u2014 progress lines left out; all {failures.Count} failure blocks named{(left > 0 ? $", {left} with details omitted" : "")}] ...\n\n" +
        string.Join('\n', kept) +
        "\n\n" +
        JsSlice(s, s.Length - tailLen);
    }
    var plainHeadLen = (int)Math.Floor(budget * 0.4);
    var plainTailLen = budget - plainHeadLen;
    var omitted = s.Length - plainHeadLen - plainTailLen;
    return
      JsSlice(s, 0, plainHeadLen) +
      $"\n\n... [middle truncated \u2014 {omitted} chars omitted; the head AND the tail are shown, a failing command's error is usually near the end] ...\n\n" +
      JsSlice(s, s.Length - plainTailLen);
  }

  // ── Failure blocks, running log reads, repeating causes, failure notes ──────

  private static readonly Regex FailureBlockHeaderRx = new(
    @"^\s*\d+\)\s+(?:\[[^\]\n]*\]\s*\u203a\s*)?(?=[^\n]*\u203a)(.+?)\s*\u2500*\s*$",
    RegexOptions.CultureInvariant);

  public static IReadOnlyList<string> FailureBlocks(string s)
  {
    var clean = StripControlChars(Regex.Replace(s, @"\x1B\[[0-?]*[ -/]*[@-~]", ""));
    var lines = clean.Split('\n');
    var blocks = new List<string>();
    List<string>? current = null;
    foreach (var line in lines)
    {
      if (FailureBlockHeaderRx.IsMatch(line))
      {
        if (current is not null) blocks.Add(string.Join('\n', current).TrimEnd());
        current = [line];
      }
      else if (current is not null)
      {
        if (Regex.IsMatch(line, @"^\s*\d+ (?:passed|failed|flaky|skipped|did not run)\b"))
        {
          blocks.Add(string.Join('\n', current).TrimEnd());
          current = null;
        }
        else current.Add(line);
      }
    }
    if (current is not null) blocks.Add(string.Join('\n', current).TrimEnd());
    var merged = new List<string>();
    var tests = new Dictionary<string, int>(StringComparer.Ordinal);
    foreach (var block in blocks)
    {
      var newline = block.IndexOf('\n');
      var header = newline < 0 ? block : block[..newline];
      var identity = Regex.Replace(Regex.Replace(header, @"^\s*\d+\)\s*", ""), @"[\s\u2500]+$", "");
      if (tests.TryGetValue(identity, out var previous) && newline >= 0 && Regex.IsMatch(block[(newline + 1)..], @"^\s*Retry #\d+\b"))
        merged[previous] += block[newline..];
      else
      {
        tests[identity] = merged.Count;
        merged.Add(block);
      }
    }
    return merged;
  }

  public const int RunningFailureLines = 40;
  public const int RunningTailBytes = 1000;
  public const string RunningFailureLineRe =
    @"^[[:space:]]*(✘|✗|×|✖|✕|[0-9]+\)|[0-9]+ (passed|failed|flaky|skipped|did not run)|FAIL|FAILED|ERROR|Error:|error:|Traceback|AssertionError)";

  public static string RunningOutputSliceCommand(string log, string? own = null)
  {
    var read = $"cat {log}{(!string.IsNullOrEmpty(own) ? $" {ShellQuote(own)}" : "")} 2>/dev/null";
    return
      $"{{ {read} | grep -aE {ShellQuote(RunningFailureLineRe)} | head -{RunningFailureLines} | cut -c1-300; " +
      $"echo; {read} | tail -c {RunningTailBytes}; }}";
  }

  public const int RepeatingCauseTailBytes = 40_000;
  public const int CommandPlanLogChars = 4_000_000;

  public static string RunningCauseCommand(string log, string? own = null, string? command = null)
  {
    var read = $"cat {log}{(!string.IsNullOrEmpty(own) ? $" {ShellQuote(own)}" : "")} 2>/dev/null";
    var plan = !string.IsNullOrEmpty(command) ? CommandPlan(command) : null;
    if (plan is not null) return $"{read} | awk {ShellQuote(CommandPlanLogRead(plan, CommandPlanLogChars))}";
    return $"{read} | tail -c {RepeatingCauseTailBytes}";
  }

  public const int RunningLogReadBytes = RepeatingCauseTailBytes;

  public static string RunningLogReadCommand(string log, string? own = null)
  {
    var read = $"cat {log}{(!string.IsNullOrEmpty(own) ? $" {ShellQuote(own)}" : "")} 2>/dev/null";
    return $"{{ {read} | wc -c; {read} | tail -c {RunningLogReadBytes}; }}";
  }

  public static RunningLogRead? ParseRunningLogRead(string stdout)
  {
    var sized = Regex.Match(stdout, @"^[\t ]*(\d+)[\t ]*\r?\n");
    if (!sized.Success) return null;
    return new RunningLogRead(stdout[sized.Length..], long.Parse(sized.Groups[1].Value, CultureInfo.InvariantCulture));
  }

  public const int RepeatingFailureMin = 3;
  private static readonly Regex AnsiSgrRx = new(@"\x1B\[[0-9;]*[A-Za-z]", RegexOptions.CultureInvariant);
  private static readonly Regex ListResultLineRx = new(
    @"^\s*([✓✘])\s+\d+\s+(?:\[[^\]\n]*\]\s*\u203a\s*)?(.+?)\s+\((\d+(?:\.\d+)?)\s*(ms|s|m)\)\s*$",
    RegexOptions.CultureInvariant);
  private static readonly Regex TitleLocationRx = new(@"^(.*?:\d+)(?::\d+)?$", RegexOptions.CultureInvariant);

  private static (string Where, string Title) SplitTitlePath(string titlePath)
  {
    var parts = titlePath.Split(" \u203a ");
    var locMatch = TitleLocationRx.Match(parts[0].Trim());
    if (locMatch.Success)
      return (locMatch.Groups[1].Value, parts.Length > 1 ? parts[^1].Trim() : "");
    return ("", string.Join(" \u203a ", parts).Trim());
  }

  private static double ParseUnitDurationSeconds(string value, string unit)
  {
    var n = double.Parse(value, CultureInfo.InvariantCulture);
    if (unit == "ms") return n / 1000.0;
    return unit == "m" ? n * 60.0 : n;
  }

  private static List<FailedTest> FailedTestsInLog(string log)
  {
    var list = new List<FailedTest>();
    foreach (var line in log.Split('\n'))
    {
      var m = ListResultLineRx.Match(line);
      if (!m.Success || m.Groups[1].Value != "\u2718") continue;
      var (where, title) = SplitTitlePath(m.Groups[2].Value);
      list.Add(new FailedTest(where, title, ParseUnitDurationSeconds(m.Groups[3].Value, m.Groups[4].Value)));
    }
    return list;
  }

  private static readonly Regex TestBudgetErrorRx = new(@"^(?:Error: )?Test timeout of (\d+)ms exceeded\b", RegexOptions.CultureInvariant);

  private static string? FailureErrorLine(IReadOnlyList<string> body)
  {
    var timeout = body.FirstOrDefault(line => TestBudgetErrorRx.IsMatch(line));
    var thrown = body.FirstOrDefault(line =>
      Regex.IsMatch(line, @"^(?:[A-Za-z_$][\w.$]*)?(?:Error|Exception)\b") &&
      !(timeout is not null &&
        (line == timeout || Regex.IsMatch(line, @"^Error: (?:page|locator)\.[^:]+: Target page, context or browser has been closed"))));
    return thrown ?? timeout ?? body.FirstOrDefault(line => !Regex.IsMatch(line, @"^Retry #\d+\b"));
  }

  private static List<string> FailureBody(string block)
  {
    var attempts = Regex.Split(block, @"^\s*Retry #\d+[^\n]*$", RegexOptions.Multiline);
    var bodies = attempts.Select((attempt, index) =>
      attempt.Split('\n')
        .Skip(index == 0 ? 1 : 0)
        .Select(l => AnsiSgrRx.Replace(l, "").Trim())
        .Where(l =>
          l.Length > 0 &&
          !ListResultLineRx.IsMatch(l) &&
          !Regex.IsMatch(l, @"^\s*-\s+\d+\s+") &&
          !Regex.IsMatch(l, @"^(?:at\s|\d+ \||>\s*\d+ \||\|)") &&
          !l.StartsWith("Error Context:", StringComparison.Ordinal))
        .ToList()).ToList();
    return
      bodies.FirstOrDefault(b => b.Any(line => Regex.IsMatch(line, @"^(?:(?:[A-Za-z_$][\w.$]*)?(?:Error|Exception)\b|Test timeout of \d+ms exceeded)")))
      ?? bodies.FirstOrDefault(b => b.Count > 0)
      ?? [];
  }

  private static string? FailureDetail(IReadOnlyList<string> body)
  {
    var waited = body.FirstOrDefault(l => Regex.IsMatch(l, @"^-?\s*waiting for (?:locator\(|navigation|element|selector)"));
    if (waited is not null) return Regex.Replace(waited, @"^-\s*", "");
    var locator = body.FirstOrDefault(l => Regex.IsMatch(l, @"^Locator:\s"));
    if (locator is null) return null;
    var parts = new List<string> { locator };
    var exp = body.FirstOrDefault(l => Regex.IsMatch(l, @"^Expected\b"));
    if (exp is not null) parts.Add(exp);
    var rec = body.FirstOrDefault(l => Regex.IsMatch(l, @"^Received\b"));
    if (rec is not null) parts.Add(rec);
    return string.Join(" \u00b7 ", parts);
  }

  private const int FailureEvidenceChars = 200;

  private static List<string> FailureEvidence(IReadOnlyList<string> body, string? message)
  {
    bool Carried(string line) => message is not null && message.Contains(line, StringComparison.Ordinal);
    if (message is not null && Regex.IsMatch(message, @"resolved to \d+ elements?", RegexOptions.IgnoreCase))
    {
      var elements = body.Where(line => Regex.IsMatch(line, @"^\d+\)\s")).ToList();
      if (elements.Count > 0) return elements.Take(2).ToList();
    }
    var expected = body.FirstOrDefault(l => Regex.IsMatch(l, @"^Expected\b"));
    var received = body.FirstOrDefault(l => Regex.IsMatch(l, @"^Received\b"));
    if (expected is not null && received is not null) return [expected, received];
    var picked = new List<string>();
    var waiting = body.FirstOrDefault(l => Regex.IsMatch(l, @"^-?\s*waiting for (?:locator\(|navigation|element|selector)"));
    if (waiting is not null) picked.Add(Regex.Replace(waiting, @"^-\s*", ""));
    var locator = body.FirstOrDefault(l => Regex.IsMatch(l, @"^Locator:\s"));
    if (locator is not null) picked.Add(locator);
    var detail = body.Skip(1).FirstOrDefault(l => Regex.IsMatch(l, @"^Error:\s"));
    if (detail is not null) picked.Add(detail);
    return picked.Where(line => !Carried(line)).Take(2).ToList();
  }

  private static PrecedingClickInfo? CompletedClickBeforeWait(string block)
  {
    var error = FailureErrorLine(FailureBody(block)) ?? "";
    if (!Regex.IsMatch(error, @"^(?:TimeoutError:|(?:Error: )?Test timeout of |Error: expect\().*(?:exceeded|failed)"))
      return null;
    var frame = new List<(bool Failed, int Line, string Code)>();
    foreach (var line in block.Split('\n'))
    {
      var m = Regex.Match(line, @"^\s*(>)?\s*(\d+)\s*\|\s?(.*)$");
      if (m.Success)
        frame.Add((m.Groups[1].Success, int.Parse(m.Groups[2].Value, CultureInfo.InvariantCulture), m.Groups[3].Value.Trim()));
    }
    var failed = frame.FindIndex(r => r.Failed);
    if (failed < 1) return null;
    const string args = @"(?:[^()'""`;\n]|'(?:\\.|[^'\\])*'|""(?:\\.|[^""\\])*""|`[^`$]*`)*";
    const string literal = @"(?:'(?:\\.|[^'\\])*'|""(?:\\.|[^""\\])*""|`[^`$]*`)";
    const string options = @"\{[^{};]*\}";
    var locator = $@"(?:locator|getByRole|getByText|getByTestId)\({args}\)(?:\.(?:first|last)\(\)|\.nth\(\d+\))?";
    const string page = @"([$A-Z_a-z][$\w]*)";
    var waiting = frame[failed].Code;
    var waitMatch = Regex.Match(waiting, $@"^await\s+{page}\.(?:waitForSelector\(\s*{literal}\s*(?:,\s*{options}\s*)?\)|{locator}\.waitFor\(\s*(?:{options}\s*)?\));?$");
    if (!waitMatch.Success)
      waitMatch = Regex.Match(waiting, $@"^await\s+expect\({page}\.{locator}\)\.toBeVisible\(\s*(?:{options}\s*)?\);?$");
    if (!waitMatch.Success || waiting.Contains("...", StringComparison.Ordinal)) return null;
    foreach (Match state in Regex.Matches(waiting, @"(?:\bstate|['""]state['""])\s*:\s*([^,}]+)"))
    {
      if (!Regex.IsMatch(state.Groups[1].Value.Trim(), @"^['""](?:visible|attached)['""]$"))
        return null;
    }
    var previous = failed - 1;
    while (previous >= 0)
    {
      if (frame[previous].Line != frame[previous + 1].Line - 1) return null;
      var action = frame[previous].Code;
      if (action.Length == 0 || action.StartsWith("//", StringComparison.Ordinal)) { previous--; continue; }
      var clickMatch = Regex.Match(action, $@"^await\s+{page}\.(?:(?:click|dblclick|tap)\({args}\)|{locator}\.(?:click|dblclick|tap)\({args}\));?$");
      if (!clickMatch.Success || clickMatch.Groups[1].Value != waitMatch.Groups[1].Value) return null;
      var location = Regex.Match(block, @"^\s*at\s+(\S+?):(\d+)(?::\d+)?\s*$", RegexOptions.Multiline);
      var where = location.Success && int.Parse(location.Groups[2].Value, CultureInfo.InvariantCulture) == frame[failed].Line
        ? $"{location.Groups[1].Value}:{frame[previous].Line}"
        : null;
      return new PrecedingClickInfo(Regex.Replace(action, @";$", ""), where);
    }
    return null;
  }

  private static string NormalizedSignature(string s)
  {
    var r = Regex.Replace(s, @"\b\d+(?:\.\d+)?\s*(?:ms|s|m)\b", "<n>");
    r = Regex.Replace(r, @"\b(\d{1,3}(?:\.\d{1,3}){3}|localhost|0\.0\.0\.0):\d+", "$1:<n>");
    r = Regex.Replace(r, @"\b\d{5,}\b", "<n>");
    r = Regex.Replace(r, @"\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b", "<id>", RegexOptions.IgnoreCase);
    return r;
  }

  private static double? FailureBudgetMs(string block)
  {
    if (!block.Contains("Test timeout of ", StringComparison.Ordinal)) return null;
    var m = TestBudgetErrorRx.Match(FailureErrorLine(FailureBody(block)) ?? "");
    return m.Success ? double.Parse(m.Groups[1].Value, CultureInfo.InvariantCulture) : null;
  }

  private static string SignatureWithBudget(string message, double budgetMs) =>
    ReplaceFirst(message, "Test timeout of <n> exceeded", $"Test timeout of {FormatJsDouble(budgetMs)}ms exceeded");

  private static string? FailureMessage(string block)
  {
    var body = FailureBody(block);
    var line = FailureErrorLine(body);
    if (line is null) return null;
    var detail = FailureDetail(body);
    var sig = detail is not null && !line.Contains(detail, StringComparison.Ordinal) ? $"{line} \u2014 {detail}" : line;
    return NormalizedSignature(sig);
  }

  private static (string Key, List<T> Members)? LargestGroup<T>(Dictionary<string, List<T>> groups)
  {
    (string Key, List<T> Members)? best = null;
    foreach (var (key, members) in groups)
    {
      if (best is null || members.Count > best.Value.Members.Count)
        best = (key, members);
    }
    return best;
  }

  private static string TestKey(FailedTest t) => $"{t.Where}|{t.Title}";

  private static string RetrylessTestKey(FailedTest t) =>
    $"{t.Where}|{Regex.Replace(t.Title, @"\s*\(retry #\d+\)$", "")}";

  private static List<FailedTest> DistinctTests(IEnumerable<FailedTest> tests)
  {
    var seen = new HashSet<string>(StringComparer.Ordinal);
    var result = new List<FailedTest>();
    foreach (var t in tests)
    {
      if (seen.Add(TestKey(t))) result.Add(t);
    }
    return result;
  }

  public static RepeatingFailure? RepeatingFailure(string log)
  {
    var text = AnsiSgrRx.Replace(log, "");
    var byMessage = new Dictionary<string, List<FailedTest>>(StringComparer.Ordinal);
    var withBody = new HashSet<string>(StringComparer.Ordinal);
    foreach (var block in FailureBlocks(text))
    {
      var m = FailureBlockHeaderRx.Match(block.Split('\n')[0]);
      var (where, title) = SplitTitlePath(m.Success ? m.Groups[1].Value : "");
      var message = FailureMessage(block);
      if (message is null) continue;
      withBody.Add(TestKey(new FailedTest(where, title, null)));
      if (FailureBudgetMs(block) is not null) continue;
      if (!byMessage.TryGetValue(message, out var group)) { group = []; byMessage[message] = group; }
      group.Add(new FailedTest(where, title, null));
    }
    var distinctByMessage = new Dictionary<string, List<FailedTest>>(StringComparer.Ordinal);
    foreach (var (msg, members) in byMessage) distinctByMessage[msg] = DistinctTests(members);
    var messageGroup = LargestGroup(distinctByMessage);
    if (messageGroup is not null && messageGroup.Value.Members.Count >= RepeatingFailureMin)
      return new RepeatingFailure(messageGroup.Value.Members.Count, messageGroup.Value.Key, null, messageGroup.Value.Members);

    var tests = DistinctTests(FailedTestsInLog(text)).Where(t => !withBody.Contains(TestKey(t))).ToList();
    var withSeconds = tests.Where(t => t.Seconds is not null).ToList();
    var best = new List<FailedTest>();
    foreach (var t in withSeconds)
    {
      var band = Math.Max(0.5, t.Seconds!.Value * 0.05);
      var near = withSeconds.Where(x => Math.Abs(x.Seconds!.Value - t.Seconds.Value) <= band).ToList();
      if (near.Count > best.Count) best = near;
    }
    if (best.Count < RepeatingFailureMin) return null;
    var mean = best.Sum(t => t.Seconds!.Value) / best.Count;
    return new RepeatingFailure(best.Count, null, JsRound(mean * 10.0) / 10.0, best);
  }

  private sealed record ResultRow(string Mark, string Where, string Title, double? Seconds, bool Retry);

  private static readonly Regex RetryRowSuffixRx = new(@"\s*\(retry #\d+\)$", RegexOptions.CultureInvariant);
  private static readonly Regex RetryBodySeparatorRx = new(@"^\s*Retry #\d+\b", RegexOptions.Multiline | RegexOptions.CultureInvariant);

  private static List<ResultRow> ResultRows(string log)
  {
    var rows = new List<ResultRow>();
    foreach (var line in log.Split('\n'))
    {
      var m = ListResultLineRx.Match(line);
      if (!m.Success) continue;
      var (where, title) = SplitTitlePath(m.Groups[2].Value);
      rows.Add(new ResultRow(m.Groups[1].Value, where, title, ParseUnitDurationSeconds(m.Groups[3].Value, m.Groups[4].Value), RetryRowSuffixRx.IsMatch(title)));
    }
    return rows;
  }

  private static string? FailureBlockKey(string block)
  {
    var m = FailureBlockHeaderRx.Match(block.Split('\n')[0]);
    if (!m.Success) return null;
    var (where, title) = SplitTitlePath(m.Groups[1].Value);
    return RetrylessTestKey(new FailedTest(where, title, null));
  }

  private static bool FailureIsFinal(IReadOnlyList<ResultRow> rows, IReadOnlyList<string> blocks, string key, bool noRetries)
  {
    if (noRetries) return true;
    if (blocks.Any(block => FailureBlockKey(block) == key && RetryBodySeparatorRx.IsMatch(block))) return true;
    var own = rows.Where(r => RetrylessTestKey(new FailedTest(r.Where, r.Title, r.Seconds)) == key).ToList();
    if (own.Count == 0) return false;
    var last = own[^1];
    if (last.Retry) return last.Mark == "\u2718";
    var at = -1;
    for (var i = 0; i < rows.Count; i++)
    {
      if (ReferenceEquals(rows[i], last)) { at = i; break; }
    }
    if (at < 0) return false;
    for (var i = at + 1; i < rows.Count; i++)
    {
      if (RetrylessTestKey(new FailedTest(rows[i].Where, rows[i].Title, rows[i].Seconds)) != key)
        return true;
    }
    return false;
  }

  private static List<string> InlineFailureBodies(string log, IReadOnlyList<string> excluded, LogInlineFailureOptions? options)
  {
    var text = AnsiSgrRx.Replace(log, "");
    var failed = new HashSet<string>(DistinctTests(FailedTestsInLog(text)).Select(RetrylessTestKey), StringComparer.Ordinal);
    if (failed.Count == 0) return [];
    var blocks = FailureBlocks(text);
    var rows = options?.FinalOnly == true ? ResultRows(text) : [];
    var matched = new List<string>();
    foreach (var block in blocks)
    {
      var m = FailureBlockHeaderRx.Match(block.Split('\n')[0]);
      if (!m.Success) continue;
      var (where, title) = SplitTitlePath(m.Groups[1].Value);
      var heading = where.Length == 0 ? title : $"{where} \u203a {title}";
      if (MatchingExcludedTitles(heading, excluded).Count > 0) continue;
      var key = RetrylessTestKey(new FailedTest(where, title, null));
      if (!failed.Contains(key)) continue;
      if (options?.FinalOnly != true || FailureIsFinal(rows, blocks, key, options.NoRetries))
        matched.Add(block);
    }
    return matched;
  }

  public static bool LogShowsInlineFailureBodies(
    string log,
    IReadOnlyList<string>? excluded = null,
    LogInlineFailureOptions? options = null)
  {
    var bodies = InlineFailureBodies(log, excluded ?? [], options)
      .Where(block => options?.ExcludeTestBudget != true || FailureBudgetMs(block) is null)
      .ToList();
    if (options?.OnCause is not null)
    {
      var seen = new HashSet<string>(StringComparer.Ordinal);
      foreach (var block in bodies)
      {
        var msg = FailureMessage(block);
        if (msg is not null && seen.Add(msg)) options.OnCause(msg);
      }
    }
    return bodies.Count > 0;
  }

  public const int RepeatingFailureListed = 5;
  public const int ToolResultChars = 8000;
  public const int FailureCausesChars = ToolResultChars - 2600;
  public const int FailureCausesListed = 12;
  private const int FailureCausesOmittedChars = 800;
  public const int FailureCauseTestsListed = 6;

  private static string ShortFile(string file)
  {
    var parts = file.Split('/');
    return parts.Length <= 2 ? file : $"{parts[^2]}/{parts[^1]}";
  }

  private static string SpecFileOf(string where) => Regex.Replace(where, @":\d+$", "");

  private static List<string> ResultMarks(string text)
  {
    var outList = new List<string>();
    foreach (var line in text.Split('\n'))
    {
      var m = ListResultLineRx.Match(line);
      if (m.Success) outList.Add(m.Groups[1].Value);
    }
    return outList;
  }

  private static List<FailedTest> FailureBlockTests(string text) =>
    FailureBlocks(text).Select(block =>
    {
      var m = FailureBlockHeaderRx.Match(block.Split('\n')[0]);
      var (where, title) = SplitTitlePath(m.Success ? m.Groups[1].Value : "");
      return new FailedTest(where, title, null);
    }).ToList();

  public const int UniversalCauseFiles = 3;
  public const int EmptyPageCauseTests = 3;

  private static readonly Regex LocatorWaitRx = new(@"waiting for locator\(|element\(s\) not found|toBeVisible\(\) failed", RegexOptions.CultureInvariant);
  private static readonly Regex ElementFoundRx = new(@"locator resolved to (?:<|[1-9]\d* elements?\b)|element is (?:not (?:visible|enabled|stable|attached)\b|outside of the viewport)", RegexOptions.CultureInvariant);
  private static readonly Regex PageErrorLineRx = new(@"^\s*(?:\[pageerror\]|pageerror:)\s*(.+)$", RegexOptions.Multiline | RegexOptions.CultureInvariant);
  private static readonly Regex UncaughtPageErrorLineRx = new(@"^\s*Uncaught(?:\s+Error)?:\s*(.+)$", RegexOptions.Multiline | RegexOptions.CultureInvariant);

  private static string? PageErrorInLog(string text)
  {
    var m = PageErrorLineRx.Match(text);
    if (!m.Success) m = UncaughtPageErrorLineRx.Match(text);
    if (!m.Success) return null;
    var s = m.Groups[1].Value.Trim();
    return s.Length > 0 ? s : null;
  }

  private sealed record SelectedTestRef(string Path, int Line);

  private static List<SelectedTestRef>? SelectedTestRefs(string command)
  {
    foreach (var segment in CommandSegments(command))
    {
      if (!Regex.IsMatch(segment.Text, @"^playwright\s+test\b")) continue;
      var refs = new List<SelectedTestRef>();
      var flagValue = false;
      foreach (var word in segment.Args.Skip(1))
      {
        var token = UnquoteShellWord(word);
        if (flagValue) { flagValue = false; continue; }
        if (token.StartsWith('-'))
        {
          var eq = token.IndexOf('=');
          var flag = eq >= 0 ? token[..eq] : token;
          flagValue = eq < 0 && PlaywrightValueFlagsSet.Contains(flag);
          continue;
        }
        var m = Regex.Match(token, @"^(.*\.(?:spec|test)\.[cm]?[jt]sx?):(\d+)(?::\d+)?$");
        if (!m.Success) return null;
        refs.Add(new SelectedTestRef(m.Groups[1].Value, int.Parse(m.Groups[2].Value, CultureInfo.InvariantCulture)));
      }
      return refs.Count > 0 ? refs : null;
    }
    return null;
  }

  private static bool SameTestRef(SelectedTestRef r, string where)
  {
    var m = Regex.Match(where, @"^(.*\.(?:spec|test)\.[cm]?[jt]sx?):(\d+)$");
    if (!m.Success || int.Parse(m.Groups[2].Value, CultureInfo.InvariantCulture) != r.Line) return false;
    var p = m.Groups[1].Value;
    return p == r.Path || p.EndsWith($"/{r.Path}", StringComparison.Ordinal) || r.Path.EndsWith($"/{p}", StringComparison.Ordinal);
  }

  private static UniversalCause? EmptyPageCause(string text, RepeatingFailure? found, string? command)
  {
    var marks = ResultMarks(text);
    var firstFailure = marks.IndexOf("\u2718");
    if (firstFailure == -1 || marks.Skip(firstFailure).Contains("\u2713")) return null;
    var blocks = FailureBlocks(text);
    if (blocks.Count == 0 || !blocks.All(b => LocatorWaitRx.IsMatch(b))) return null;
    if (blocks.Any(b => ElementFoundRx.IsMatch(b) || FailureBudgetMs(b) is not null)) return null;
    var byList = DistinctTests(FailedTestsInLog(text));
    var byBlock = DistinctTests(FailureBlockTests(text));
    var tests = byBlock.Count >= byList.Count ? byBlock : byList;
    var selected = !string.IsNullOrEmpty(command) ? SelectedTestRefs(command) : null;
    if (selected is not null && tests.Count > 0 && tests.All(test => selected.Any(r => SameTestRef(r, test.Where))))
      return null;
    if (found is not null && found.Message is not null && found.Count >= tests.Count) return null;
    if (tests.Count < EmptyPageCauseTests) return null;
    var files = tests.Select(t => SpecFileOf(t.Where)).Where(f => f.Length > 0).Distinct(StringComparer.Ordinal).ToList();
    if (files.Count < UniversalCauseFiles) return null;
    return new UniversalCause
    {
      Count = tests.Count,
      Files = files,
      PageRendersNothing = true,
      PageError = PageErrorInLog(text),
      Tests = tests,
    };
  }

  public const int ConnectionCauseTests = 3;
  private static readonly Regex ConnectionCauseRx = new(@"\bpage\.goto\b[^\n]*\btimeout\b|\bnet::ERR_[A-Z0-9_]+\b|\bECONNREFUSED\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  private static readonly Regex SpecFileArgRx = new(@"\.(?:spec|test)\.[cm]?[jt]sx?(?::\d+(?::\d+)?)?$", RegexOptions.CultureInvariant);

  private static readonly HashSet<string> PlaywrightValueFlagsSet = new(StringComparer.Ordinal)
  {
    "-c", "-g", "-j", "-x",
    "--config", "--global-timeout", "--grep", "--grep-invert", "--max-failures",
    "--output", "--project", "--repeat-each", "--reporter", "--retries",
    "--shard", "--timeout", "--trace", "--ui-host", "--ui-port", "--workers",
  };

  public static int? SpecFilesSelected(string command)
  {
    command = LogicalCommandText(command);
    foreach (var segment in CommandSegments(command))
    {
      if (!Regex.IsMatch(segment.Text, @"^playwright\s+test\b")) continue;
      var files = new HashSet<string>(StringComparer.Ordinal);
      var flagValue = false;
      foreach (var word in segment.Args.Skip(1))
      {
        var token = UnquoteShellWord(word);
        if (flagValue) { flagValue = false; continue; }
        if (token.StartsWith('-'))
        {
          var eq = token.IndexOf('=');
          var flag = eq >= 0 ? token[..eq] : token;
          flagValue = eq < 0 && PlaywrightValueFlagsSet.Contains(flag);
          continue;
        }
        if (SpecFileArgRx.IsMatch(token))
        {
          files.Add(Regex.Replace(token, @":\d+(?::\d+)?$", ""));
          continue;
        }
        return null;
      }
      return files.Count > 0 ? files.Count : null;
    }
    return null;
  }

  public static UniversalCause? UniversalCause(string log, RepeatingFailure? found, string? command = null)
  {
    var text = AnsiSgrRx.Replace(log, "");
    var selected = !string.IsNullOrEmpty(command) ? SpecFilesSelected(command) : null;
    var threshold = selected is null ? UniversalCauseFiles : Math.Min(UniversalCauseFiles, selected.Value);
    var emptyPage = EmptyPageCause(text, found, command);
    if (emptyPage is not null) return emptyPage;
    if (found is null) return null;
    var files = found.Tests.Select(t => SpecFileOf(t.Where)).Where(f => f.Length > 0).Distinct(StringComparer.Ordinal).ToList();
    var unreachable = found.Message is not null && ConnectionCauseRx.IsMatch(found.Message) && found.Count >= ConnectionCauseTests;
    if (!unreachable && files.Count < threshold) return null;
    var named = Math.Max(DistinctTests(FailedTestsInLog(text)).Count, DistinctTests(FailureBlockTests(text)).Count);
    if (found.Count < named) return null;
    var marks = ResultMarks(text);
    var firstFailure = marks.IndexOf("\u2718");
    if (firstFailure == -1 || marks.Skip(firstFailure).Contains("\u2713")) return null;
    return new UniversalCause { Count = found.Count, Files = files };
  }

  public static UniversalCause? EarlyReturnCause(RepeatingFailure? found, UniversalCause? universal)
  {
    if (universal?.PageRendersNothing == true) return universal;
    if (found is null || found.Message is null) return null;
    return universal;
  }

  public static IReadOnlyList<string> MatchingExcludedTitles(string heading, IReadOnlyList<string> excluded)
  {
    static string Norm(string s) => Regex.Replace(s, @"\s+", " ").Trim().ToLowerInvariant();
    var haystack = Norm(heading);
    if (haystack.Length == 0) return [];
    var result = new List<string>();
    foreach (var title in excluded)
    {
      var needle = Norm(title);
      if (needle.Length > 0 && haystack.Contains(needle, StringComparison.Ordinal))
        result.Add(title);
    }
    return result;
  }

  public static IReadOnlyList<FailureCause> FailuresByCause(string log, IReadOnlyList<string>? excluded = null) =>
    GroupFailures(log, excluded ?? [], []).Causes;

  private static readonly Regex FlakyTallyLineRx = new(@"^\s*[1-9]\d*\s+flaky\b", RegexOptions.CultureInvariant);

  private static List<FailedTest> FlakyTestsDeclared(string text)
  {
    var tests = new List<FailedTest>();
    var underFlakyCount = false;
    foreach (var line in text.Split('\n'))
    {
      if (FlakyTallyLineRx.IsMatch(line)) { underFlakyCount = true; continue; }
      if (!underFlakyCount) continue;
      var m = Regex.Match(line, @"^\s+\[[^\]\n]+\]\s*\u203a\s*(.+)$");
      if (!m.Success) { underFlakyCount = false; continue; }
      var (where, title) = SplitTitlePath(Regex.Replace(m.Groups[1].Value, @"[\s\u2500]+$", ""));
      tests.Add(new FailedTest(where, title, null));
    }
    return DistinctTests(tests);
  }

  private sealed class CauseGroupAcc
  {
    public List<FailedTest> Tests { get; } = [];
    public List<string> Evidence { get; init; } = [];
    public double? BudgetMs { get; init; }
    public required string Kind { get; init; }
    public PrecedingClickInfo? PrecedingClick { get; init; }
  }

  private static (List<FailureCause> Causes, List<FailedTest> Ignored, List<FailedTest> Flaky) GroupFailures(
    string log,
    IReadOnlyList<string> excluded,
    IReadOnlyList<CausePageErrors> pageErrors)
  {
    var text = AnsiSgrRx.Replace(log, "");
    var flakyTests = FlakyTestsDeclared(text);
    var flaky = new HashSet<string>(flakyTests.Select(TestKey), StringComparer.Ordinal);
    var byMessage = new Dictionary<string, CauseGroupAcc>(StringComparer.Ordinal);
    var messageOrder = new List<string>();
    var named = new List<FailedTest>();
    foreach (var block in FailureBlocks(text))
    {
      var message = FailureMessage(block);
      if (message is null) continue;
      var m = FailureBlockHeaderRx.Match(block.Split('\n')[0]);
      var (where, title) = SplitTitlePath(m.Success ? m.Groups[1].Value : "");
      var test = new FailedTest(where, title, null);
      if (flaky.Contains(TestKey(test))) continue;
      named.Add(test);
      if (MatchingExcludedTitles(title, excluded).Count > 0) continue;
      if (byMessage.TryGetValue(message, out var group))
      {
        group.Tests.Add(test);
      }
      else
      {
        messageOrder.Add(message);
        byMessage[message] = new CauseGroupAcc
        {
          Evidence = FailureEvidence(FailureBody(block), message),
          BudgetMs = FailureBudgetMs(block),
          Kind = ClassifyRunFailure(block)?.Kind ?? "assertion",
          PrecedingClick = CompletedClickBeforeWait(block),
        };
        byMessage[message].Tests.Add(test);
      }
    }
    var causes = new List<FailureCause>();
    var showedBy = new Dictionary<string, IReadOnlyList<string>>(StringComparer.Ordinal);
    foreach (var entry in pageErrors)
    {
      if (entry.Items.Count > 0) showedBy[entry.Where] = entry.Items;
    }
    foreach (var message in messageOrder)
    {
      var group = byMessage[message];
      var tests = DistinctTests(group.Tests);
      if (tests.Count == 0) continue;
      IReadOnlyList<string>? showed = null;
      foreach (var t in tests)
      {
        if (showedBy.TryGetValue(t.Where, out var items)) { showed = items.ToList(); break; }
      }
      causes.Add(new FailureCause
      {
        Message = message,
        Seconds = null,
        Tests = tests,
        Evidence = group.Evidence,
        Kind = group.Kind,
        BudgetMs = group.BudgetMs,
        PageShowed = showed,
        PrecedingClick = group.PrecedingClick,
      });
    }
    var listed = FailedTestsInLog(text);
    named.AddRange(listed);
    var claimed = new HashSet<string>(causes.SelectMany(c => c.Tests.Select(TestKey)), StringComparer.Ordinal);
    var proven = new HashSet<string>(causes.SelectMany(c => c.Tests.Select(RetrylessTestKey)), StringComparer.Ordinal);
    var unclaimed = DistinctTests(listed).Where(t =>
      t.Seconds is not null &&
      !claimed.Contains(TestKey(t)) &&
      !flaky.Contains(TestKey(t)) &&
      MatchingExcludedTitles(t.Title, excluded).Count == 0).ToList();
    var byDuration = new List<(double Seconds, List<FailedTest> Tests)>();
    foreach (var t in unclaimed)
    {
      var sec = t.Seconds!.Value;
      var band = Math.Max(0.5, sec * 0.05);
      var openIdx = byDuration.FindIndex(g => Math.Abs(g.Seconds - sec) <= Math.Max(band, g.Seconds * 0.05));
      if (openIdx >= 0) byDuration[openIdx].Tests.Add(t);
      else byDuration.Add((sec, [t]));
    }
    foreach (var g in byDuration)
    {
      var tests = g.Tests.Where(t => !proven.Contains(RetrylessTestKey(t))).ToList();
      if (tests.Count == 0) continue;
      causes.Add(new FailureCause
      {
        Message = null,
        Seconds = g.Seconds,
        Tests = tests,
        Evidence = [],
        Kind = "assertion",
      });
    }
    var ignored = DistinctTests(named).Where(t => MatchingExcludedTitles(t.Title, excluded).Count > 0).ToList();
    // Stable sort descending by test count (LINQ OrderByDescending is stable, matching JS Array.prototype.sort)
    var sorted = causes.OrderByDescending(c => c.Tests.Count).ToList();
    return (sorted, ignored, flakyTests);
  }

  private static readonly Regex InvalidNavigationUrlErrorRx = new(@"Cannot navigate to invalid URL", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  private static readonly Regex NetworkErrorTextRx = new(@"\bnet::ERR_[A-Z0-9_]+\b", RegexOptions.CultureInvariant);

  private static bool EveryCauseIsNavigationTimeout(IReadOnlyList<FailureCause> causes) =>
    causes.Count > 0 && causes.All(cause =>
      cause.Message is not null &&
      (Regex.IsMatch(cause.Message, @"\bpage\.goto\b") || cause.Message.Contains("navigating to", StringComparison.Ordinal)) &&
      Regex.IsMatch(cause.Message, @"timeout|timed out", RegexOptions.IgnoreCase));

  private static string InvalidNavigationConfigNote(
    IReadOnlyList<FailureCause> causes,
    FailureRunContext? run,
    IReadOnlyList<string> excluded)
  {
    var total = causes.Sum(c => c.Tests.Count);
    var locations = causes.SelectMany(c => c.Tests.Select(t => t.Where)).Where(w => w.Length > 0).Distinct(StringComparer.Ordinal).ToList();
    var config = run?.Config;
    var namedConfig = run is not null && CommandSegments(LogicalCommandText(run.Command)).Any(seg =>
      Regex.IsMatch(seg.Program, @"^(?:playwright|@playwright/test)(?:@.+)?$") && NamesSuiteConfig(seg.Text));
    var rerun = run is not null && !string.IsNullOrEmpty(config) && !namedConfig
      ? RerunOfRunningSuite(run, locations, excluded)
      : null;
    var cmd = rerun ?? (run is not null && !string.IsNullOrEmpty(config) && !namedConfig ? WithSuiteConfig(run.Command, config) : null);
    return BoundedFailureRecap(
      (total == 1
        ? "This failure is a navigation configuration failure: "
        : $"Every one of these {total} failures is the same navigation configuration failure: ") +
      "Playwright reported `Cannot navigate to invalid URL` before loading the requested page. " +
      "Check the test's navigation URL, the runner's effective `use.baseURL` and its target environment. " +
      (namedConfig
        ? "The command already names a Playwright config; the error does not establish that it was omitted or that its base URL was unset. "
        : !string.IsNullOrEmpty(config)
          ? $"A previously recorded config is `{config}`; a diagnostic rerun with it is below. "
          : "The failure output does not establish whether a config was loaded; Playwright may discover one without a `--config` flag. ") +
      (cmd is not null && cmd.Length > FailureCausesChars && locations.Count > 0
        ? $"Failing tests: {string.Join(", ", locations)}. "
        : ""),
      FailureRerunSentence(cmd, "Send exactly this: "));
  }

  private static readonly Regex NavigationSelectorRx = new(
    @"(?:^|[\s>+~,(])nav(?=$|[\s.#:[>+~,)])|\.navbar(?:-[a-z-]+)?(?![\w-])|\[role\s*=\s*['""]?navigation['""]?\]",
    RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

  private static readonly Regex HeaderSelectorRx = new(
    @"(?:^|[\s>+~,(])header(?=$|[\s.#:[>+~,)])|\[role\s*=\s*['""]?banner['""]?\]",
    RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

  private static readonly Regex[] QuotedLocatorsRx =
  [
    new(@"locator\(\s*'([^']*)'", RegexOptions.CultureInvariant),
    new(@"locator\(\s*""([^""]*)""", RegexOptions.CultureInvariant),
  ];

  private static readonly Regex QuotedRoleRx = new(@"getByRole\(\s*(['""])(navigation|banner)\1", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  private static readonly Regex HrefFilterRx = new(@"\[(?:href|to)\s*=\s*(['""])([^'""]+)\1\]", RegexOptions.CultureInvariant);

  public static string? RequiredLandmark(string selector)
  {
    if (NavigationSelectorRx.IsMatch(selector)) return "navigation";
    if (HeaderSelectorRx.IsMatch(selector)) return "banner";
    return null;
  }

  private static string? RouteNamedBySelector(string selector)
  {
    foreach (Match match in HrefFilterRx.Matches(selector))
    {
      var value = match.Groups[2].Value;
      if (!value.StartsWith('/') || value.StartsWith("//", StringComparison.Ordinal)) continue;
      var qIdx = value.IndexOfAny(['?', '#']);
      var path = qIdx >= 0 ? value[..qIdx] : value;
      return path.Length == 0 ? "/" : path;
    }
    return null;
  }

  private sealed record MissingLandmarkFailure(string Where, string Landmark, List<string> Selectors, string? Route);

  private static List<MissingLandmarkFailure> MissingLandmarkFailures(string text)
  {
    var list = new List<MissingLandmarkFailure>();
    foreach (var block in FailureBlocks(text))
    {
      var header = FailureBlockHeaderRx.Match(block.Split('\n')[0]);
      var (where, _) = SplitTitlePath(header.Success ? header.Groups[1].Value : "");
      var selectors = new List<string>();
      var words = string.Join('\n', FailureBody(block));
      foreach (var rx in QuotedLocatorsRx)
      {
        foreach (Match match in rx.Matches(words)) selectors.Add(match.Groups[1].Value);
      }
      foreach (Match match in QuotedRoleRx.Matches(words))
        selectors.Add($"[role=\"{match.Groups[2].Value}\"]");
      var distinct = selectors.Distinct(StringComparer.Ordinal).ToList();
      var needing = distinct.Where(s => RequiredLandmark(s) is not null).ToList();
      if (needing.Count == 0) continue;
      var landmark = needing.Any(s => RequiredLandmark(s) == "navigation") ? "navigation" : "banner";
      var route = needing.Select(RouteNamedBySelector).FirstOrDefault(r => r is not null);
      list.Add(new MissingLandmarkFailure(where, landmark, needing, route));
    }
    return list;
  }

  private static CausePageErrors? PageSnapshotFor(string where, IReadOnlyList<CausePageErrors> pageErrors)
  {
    var exact = pageErrors.FirstOrDefault(e => e.Where == where);
    if (exact is not null) return exact;
    return pageErrors.FirstOrDefault(e =>
      (where.Length > 0 && e.Where.EndsWith($"/{where}", StringComparison.Ordinal)) ||
      (e.Where.Length > 0 && where.EndsWith($"/{e.Where}", StringComparison.Ordinal)));
  }

  public static string? MissingHeaderNote(string log, IReadOnlyList<CausePageErrors>? pageErrors = null)
  {
    if (pageErrors is null || pageErrors.Count == 0) return null;
    var failures = MissingLandmarkFailures(AnsiSgrRx.Replace(log, ""));
    foreach (var landmark in new[] { "navigation", "banner" })
    {
      var needing = failures.Where(f => f.Landmark == landmark).ToList();
      if (needing.Count < 2) continue;
      var routes = needing.Select(f => f.Route).Where(r => !string.IsNullOrEmpty(r)).Distinct(StringComparer.Ordinal).ToList();
      if (routes.Count != 1) continue;
      var route = routes[0]!;
      var group = needing.Where(f => f.Route is null || f.Route == route).ToList();
      if (group.Count < 2) continue;
      var proven = group.All(f =>
      {
        var snap = PageSnapshotFor(f.Where, pageErrors);
        if (snap is null || snap.Landmarks is null) return false;
        if (snap.Populated != true) return false;
        return !snap.Landmarks.Contains(landmark);
      });
      if (!proven) continue;
      var selectors = group.SelectMany(f => f.Selectors).Distinct(StringComparer.Ordinal).ToList();
      var named = selectors.Select(s => $"`{s}`").ToList();
      var list = named.Count <= 1
        ? (named.Count == 1 ? named[0] : "")
        : $"{string.Join(", ", named.Take(named.Count - 1))} and {named[^1]}";
      var word = landmark == "navigation" ? "navigation" : "header";
      return
        $"The `{route}` snapshots contain populated main content but no " +
        $"{word} landmark. These {list} failures share the missing header; " +
        "check whether the route actually renders its shared header before changing authentication " +
        "or the header component\u2019s internals.";
    }
    return null;
  }

  public static string? FailureCausesNote(
    string log,
    IReadOnlyList<string>? excluded = null,
    FailureRunContext? run = null,
    IReadOnlyList<CausePageErrors>? pageErrors = null,
    IReadOnlyList<string>? regressedSpecs = null,
    string? displayedLog = null)
  {
    var excludedList = excluded ?? [];
    var pageErrorsList = pageErrors ?? [];
    var regressedList = regressedSpecs ?? [];
    var actualDisplayed = displayedLog ?? log;
    var (causes, ignored, flaky) = GroupFailures(log, excludedList, pageErrorsList);
    var total = causes.Sum(c => c.Tests.Count);
    var timedOut = causes.Where(c => c.BudgetMs is not null).ToList();
    if (total == 0 || (timedOut.Count == 0 && total == 1 && log.Length <= ToolResultChars && actualDisplayed == log))
      return null;
    if (causes.All(c => c.Message is not null && InvalidNavigationUrlErrorRx.IsMatch(c.Message)))
      return InvalidNavigationConfigNote(causes, run, excludedList);
    var locations = causes.SelectMany(c => c.Tests.Select(t => t.Where)).Where(w => w.Length > 0)
      .Concat(regressedList)
      .Distinct(StringComparer.Ordinal)
      .ToList();
    var rerun = run is not null ? RerunOfRunningSuite(run, locations, excludedList) : null;
    var netMatch = NetworkErrorTextRx.Match(log);
    if (netMatch.Success && EveryCauseIsNavigationTimeout(causes))
    {
      var networkError = netMatch.Value;
      return BoundedFailureRecap(
        $"{total} failure{(total == 1 ? "" : "s")} in this run, and every one is a `page.goto` " +
        $"that never loaded while the browser reported `{networkError}` \u2014 the document request " +
        "itself failed, so none of these is the app\u2019s code or a selector. Fix the server first" +
        (networkError == "net::ERR_CONTENT_DECODING_FAILED"
          ? ": a body whose gzip `content-encoding` no longer matches its bytes does this, and a " +
            "`vite preview` over a build must be started with " +
            "`MOL_E2E_PREVIEW_PLUGIN=0 npx vite preview --host 127.0.0.1 --port 4173 --strictPort`"
          : " (what the run hit, and why it refused the connection)") +
        (locations.Count > 0 ? $". Failing tests: {string.Join(", ", locations)}." : ""),
        FailureRerunSentence(rerun, ". Then send exactly this: "));
    }
    var ignoredTitles = ignored.Select(t => t.Title.Length > 0 ? t.Title : t.Where).Where(s => s.Length > 0).Distinct(StringComparer.Ordinal).ToList();
    var flakyTitles = flaky.Select(t => t.Where.Length > 0 ? t.Where : t.Title).Where(s => s.Length > 0).Distinct(StringComparer.Ordinal).ToList();
    var connections = causes.Where(c => c.Kind == "connection").ToList();
    if (causes.Count > 0 && connections.Count == causes.Count)
    {
      var at = connections.SelectMany(c => c.Tests.Select(t => t.Where)).Where(w => w.Length > 0).Distinct(StringComparer.Ordinal).ToList();
      return BoundedFailureRecap(
        $"{total} failure{(total == 1 ? "" : "s")} in this run, and every one is a CONNECTION error \u2014 " +
        $"the requests never reached the app, so nothing here is an app-code cause{(at.Count > 0 ? $": {string.Join(", ", at)}" : "")}. " +
        $"Send the same file{(at.Count == 1 ? "" : "s")} once more as {(at.Count == 1 ? "it is" : "they are")}; " +
        "if the failure repeats, read the app's own log (`read_logs`) \u2014 a connection error is never a " +
        "handler shape, a header or CORS.");
    }
    var clipped = Regex.Match(log, @"^\u2026\((\d+) earlier (characters|bytes) omitted\)");
    var missingHeader = MissingHeaderNote(log, pageErrorsList);
    var header =
      (missingHeader is null ? "" : $"{missingHeader}\n") +
      (timedOut.Count > 0
        ? (clipped.Success ? "These are the failures in the retained tail of the run. " : "") +
          "Playwright exhausted the whole-test time limit. The final operation shows where it stopped. " +
          "Re-run the timed-out tests on the same target with the original settings after this walk finishes. " +
          "If a timeout repeats, inspect the native step timings before editing for it." +
          (timedOut.Count < causes.Count ? " Use the other failures below to guide repairs.\n" : "\n")
        : clipped.Success
          ? $"{total} failure{(total == 1 ? "" : "s")} in the LAST part of this run\u2019s log \u2014 its " +
            $"first {clipped.Groups[1].Value} {clipped.Groups[2].Value} were clipped, so a cause that failed earlier is " +
            $"missing here. Fix every cause below{(connections.Count > 0 ? " the app\u2019s code can produce, and re-send the connection error once as it is" : "")}, " +
            "and read the whole run log before concluding:\n"
          : total == 1
            ? "1 failure in this run \u2014 fix this cause before the next deploy:\n"
            : $"{total} failures in this run, grouped by cause \u2014 fix every cause " +
              $"below{(connections.Count > 0 ? " the app\u2019s code can produce, and re-send the connection error once as it is" : " before the next deploy")}:\n");
    var rerunPrompt = timedOut.Count == 0
      ? " Re-run just these once they are fixed: "
      : timedOut.Count == causes.Count && regressedList.Count == 0
        ? " Run the timed-out checks once more with "
        : " After diagnosing the timeouts and repairing any other failures, verify with ";
    var tail =
      FailureRerunSentence(rerun, rerunPrompt) +
      (flakyTitles.Count > 0
        ? " Flaky (failed once, passed on the config retry \u2014 the runner counts these as flaky, not " +
          $"as failures): {FailureTitlesRecap(flakyTitles)}."
        : "") +
      (ignoredTitles.Count > 0
        ? $" Ignored (excluded by the request): {FailureTitlesRecap(ignoredTitles)}."
        : "") +
      (connections.Count > 0
        ? " The connection error is not app code: send that file once more as it is, and if it repeats, " +
          "read the app's own log (`read_logs`) \u2014 it never reached the app."
        : "");
    var room = Math.Min(FailureCausesChars, ToolResultChars - header.Length - tail.Length - FailureCausesOmittedChars);
    var lines = new List<string>();
    var used = 0;
    foreach (var cause in causes)
    {
      if (lines.Count >= FailureCausesListed) break;
      var line = FailureCauseLine(cause, lines.Count);
      if (lines.Count > 0 && used + line.Length + 1 > room) break;
      lines.Add(line);
      used += line.Length + 1;
    }
    var recap = $"{header}{string.Join('\n', lines)}{OmittedCausesRecap(causes.Skip(lines.Count).ToList(), run, excludedList)}";
    return BoundedFailureRecap(recap, tail);
  }

  private static string BoundedFailureRecap(string recap, string tail = "")
  {
    var available = ToolResultChars - tail.Length;
    if (recap.Length <= available) return $"{recap}{tail}";
    const string marker = "\n\u2026 (recap shortened; read the full log for the remaining detail) \u2026\n";
    var head = (int)Math.Floor((available - marker.Length) * 0.6);
    var tailCount = available - marker.Length - head;
    return $"{JsSlice(recap, 0, head)}{marker}{JsSlice(recap, -tailCount)}{tail}";
  }

  private static string FailureRerunSentence(string? command, string prefix)
  {
    if (command is null) return "";
    return command.Length <= FailureCausesChars
      ? $"{prefix}`{command}`"
      : " The narrowed re-run command was omitted to keep the recap within one tool result; " +
        "use the original invocation restricted to the failing locations.";
  }

  private static string FailureTitlesRecap(IReadOnlyList<string> titles)
  {
    var kept = new List<string>();
    foreach (var title in titles)
    {
      var nextLen = kept.Count == 0 ? title.Length : string.Join(", ", kept).Length + 2 + title.Length;
      if (nextLen > 700) break;
      kept.Add(title);
    }
    var omitted = titles.Count - kept.Count;
    return string.Join(", ", kept) +
      (omitted > 0
        ? $"{(kept.Count > 0 ? ", " : "")}\u2026 ({omitted} {(kept.Count > 0 ? "more " : "")}{(omitted == 1 ? "name" : "names")} omitted)"
        : "");
  }

  private static string FailureCauseLine(FailureCause cause, int index)
  {
    var tests = cause.Tests.Take(FailureCauseTestsListed).Select(t => t.Where.Length > 0 ? t.Where : t.Title).ToList();
    var more = cause.Tests.Count > tests.Count ? $", \u2026 and {cause.Tests.Count - tests.Count} more" : "";
    var signature = cause.Message is not null
      ? $"`{(cause.BudgetMs is null ? cause.Message : SignatureWithBudget(cause.Message, cause.BudgetMs.Value))}`"
      : $"each after ~{FormatJsDouble(cause.Seconds ?? 0)}s (a shared duration, not a proven cause)";
    var files = cause.Tests.Select(t => SpecFileOf(t.Where)).Where(f => f.Length > 0).Distinct(StringComparer.Ordinal).Count();
    var body = cause.Evidence.Where(line => cause.Message is null || !cause.Message.Contains(line, StringComparison.Ordinal)).ToList();
    var shortened = body.Select(line => line.Length > FailureEvidenceChars ? $"{line[..(FailureEvidenceChars - 1)]}\u2026" : line).ToList();
    var showed = cause.PageShowed is { Count: > 0 }
      ? $"\n     the page showed: {string.Join(", ", cause.PageShowed.Select(t => $"`{t}`"))}" +
        (cause.PageShowed.Any(t => Regex.IsMatch(t, @"\b(?:blank|required|invalid|must be)\b", RegexOptions.IgnoreCase))
          ? " (the action ran before the form\u2019s values had loaded)"
          : "")
      : "";
    var click = cause.PrecedingClick;
    var afterClick = click is not null
      ? $"\n     The preceding awaited click returned: `{(click.Call.Length > FailureEvidenceChars ? $"{click.Call[..(FailureEvidenceChars - 1)]}\u2026" : click.Call)}`{(!string.IsNullOrEmpty(click.Where) ? $" ({click.Where})" : "")}. " +
        "If this is an optimistic toggle, its label/class can change while the first request is still pending. " +
        "Check guards that ignore the next click: disable the control while pending or queue the next intent. " +
        "Re-test both directions with a delayed first response before redeploying."
      : "";
    return
      $"  {index + 1}. {(cause.Kind == "connection" ? "CONNECTION error, not the app\u2019s \u2014 " : "")}{signature} \u2014 " +
      $"{cause.Tests.Count} test{(cause.Tests.Count == 1 ? "" : "s")} " +
      $"in {files} file{(files == 1 ? "" : "s")}: {string.Join(", ", tests)}{more}" +
      (shortened.Count > 0 ? $"\n     {string.Join(" \u00b7 ", shortened)}" : "") +
      showed +
      afterClick;
  }

  private static string OmittedCausesRecap(List<FailureCause> omitted, FailureRunContext? run, IReadOnlyList<string> excluded)
  {
    if (omitted.Count == 0) return "";
    var all = omitted
      .Select(c => c.Tests.Count > 0 ? (c.Tests[0].Where.Length > 0 ? c.Tests[0].Where : c.Tests[0].Title) : "")
      .Where(l => l.Length > 0)
      .ToList();
    string Print(List<string> named)
    {
      if (run?.Log is { Length: > 0 } runLog && named.Count > 0)
        return $" Print them: `grep -n -A 40 {string.Join(' ', named.Select(l => $"-e {ShellQuote(l)}"))} {ShellQuote(runLog)}`.";
      var rerun = run is not null ? RerunOfRunningSuite(run, named, excluded) : null;
      if (rerun is not null) return $" Print them by re-running just these: `{rerun}`.";
      if (named.Count == 0) return "";
      return $" Print one with `grep -n -A 40 -e {ShellQuote(named[0])} <the run's log>`.";
    }
    var keep = all.Count;
    while (true)
    {
      var named = all.Take(keep).ToList();
      var dropped = all.Count - keep;
      var sentence =
        $"\n  \u2026 and {omitted.Count} more cause{(omitted.Count == 1 ? "" : "s")}" +
        (named.Count > 0 ? $": {string.Join(", ", named)}{(dropped > 0 ? $" (+{dropped} more, also in the log)" : "")}" : "") +
        " \u2014 their bodies are past the part of this result the cut keeps." +
        Print(named);
      if (sentence.Length <= FailureCausesOmittedChars || keep <= 1) return sentence;
      keep = Math.Max(1, keep / 2);
    }
  }

  public static string? RerunOfRunningSuite(
    FailureRunContext run,
    IReadOnlyList<string> locations,
    IReadOnlyList<string>? excluded = null)
  {
    if (locations.Count == 0) return null;
    var scoped = ScopedRerunCommand(
      run.Command,
      locations,
      excluded ?? [],
      run.Config,
      run.Cwd,
      run.Env ?? [],
      suiteSettings: SuiteCommandTarget(run.Command) != "local");
    if (scoped == run.Command) return null;
    if (string.IsNullOrEmpty(run.Cwd) || CommandSegments(WithoutHeredocs(run.Command)).Any(s => s.Program == "cd"))
      return scoped;
    return $"cd {ShellQuote(run.Cwd)} && {scoped}";
  }

  public static string RepeatingFailureNote(RepeatingFailure found, RepeatingFailureNoteOptions o)
  {
    var listed = found.Tests.Take(RepeatingFailureListed).ToList();
    static string FormatRow(FailedTest t)
    {
      var parts = new List<string>();
      if (t.Where.Length > 0) parts.Add(t.Where);
      if (t.Title.Length > 0) parts.Add(t.Title);
      return $"  \u2718 {string.Join(" \u203a ", parts)}{(t.Seconds is null ? "" : $" ({FormatJsDouble(t.Seconds.Value)}s)")}";
    }
    var rows = string.Join('\n', listed.Select(FormatRow));
    var more = found.Count > listed.Count ? $"\n  \u2026 and {found.Count - listed.Count} more" : "";
    var isCause = found.Message is not null;
    var signature = isCause
      ? $"every one with `{found.Message}`"
      : $"each after ~{FormatJsDouble(found.Seconds ?? 0)}s \u2014 the same duration to within half a second";
    var first = found.Tests.Count > 0 ? found.Tests[0] : null;
    var firstAt = first?.Where ?? "";
    var rerun = firstAt.Length > 0 && o.Run is not null ? RerunOfRunningSuite(o.Run, [firstAt]) : null;
    var measured = o.Run is not null ? SuiteCommandTarget(o.Run.Command) : null;
    var inTheWay = measured is null
      ? null
      : SuiteRunInTheWay<SuiteRunInFlight>(
          rerun is not null ? SuiteCommandTarget(rerun) : measured,
          new SuiteRunInFlight[] { new() { RunsSuite = true, Target = measured } });
    var aRunIsInTheWay = measured is null || inTheWay is not null;
    var reproduce = firstAt.Length > 0
      ? $" Read `{firstAt}` and the code it drives now, and fix it: nothing may run against this " +
        "app while the run walks \u2014 a second run against the same app and database is refused \u2014 so " +
        "run it alone once the run has ended."
      : "";
    var thenRun = aRunIsInTheWay && rerun is not null ? $"\nSend this once the run ends:\n  {rerun}" : "";
    var where = $"task {o.TaskId}, log {o.Log}";
    var stop = EarlyReturnCause(found, o.Universal);
    if (stop is not null)
    {
      var files = stop.Files.Select(ShortFile).ToList();
      var shown = string.Join(", ", files.Take(4));
      var moreFiles = files.Count > 4 ? $", \u2026 and {files.Count - 4} more" : "";
      var span = files.Count == 0 ? "" : $" \u2014 across {files.Count} file{(files.Count == 1 ? "" : "s")} ({shown}{moreFiles})";
      if (stop.PageRendersNothing)
      {
        var pageTests = (stop.Tests ?? found.Tests).Take(RepeatingFailureListed).ToList();
        var pageRows = string.Join('\n', pageTests.Select(FormatRow));
        var moreFailures = stop.Count > pageTests.Count ? $"\n  \u2026 and {stop.Count - pageTests.Count} more" : "";
        var pageError = !string.IsNullOrEmpty(stop.PageError) ? $" The page itself threw: `{stop.PageError}`." : "";
        return
          "Every test this run has walked so far has failed at its first locator \u2014 all " +
          $"{stop.Count} of them{span}, with nothing passing since the first:\n" +
          $"{pageRows}{moreFailures}\n" +
          "Each is waiting for an element the page never painted, so one cause explains all of " +
          "them: the app is rendering NOTHING \u2014 its bundle throws while it loads, or it never " +
          $"mounts.{pageError} Every remaining test will fail the same way too, so walking the " +
          "rest of this run only repeats this one cause. Stop it and fix that cause first: " +
          $"`exec_command: {o.Stop}`, then run the whole suite again. It is still going ({where})." +
          $"{reproduce}";
      }
      return
        $"Every test this run has walked so far has failed the same way \u2014 all {found.Count} of " +
        $"them, {signature}{span}, with nothing " +
        $"passing since the first:\n{rows}{more}\n" +
        "Every remaining test will fail the same way too, so walking the rest of this run only " +
        $"repeats this one cause. Stop it and fix that cause first: `exec_command: {o.Stop}`, " +
        $"then run the whole suite again. It is still going ({where}).{reproduce}";
    }
    var keepGoing =
      "Let the rest of the run finish \u2014 it is the only thing that will name the causes that are NOT " +
      "this one, and a run stopped at its first repeating cause costs a second whole run to find " +
      $"them. It is still going ({where}).";
    if (isCause)
    {
      return
        $"{found.Count} different tests in this run have already failed the same way \u2014 {signature} \u2014 " +
        $"so one cause is repeating:\n{rows}{more}\n" +
        (o.EditsInvalidateRun
          ? "Work out the fix now: apply it when the run ends, not while it walks."
          : "Start fixing it now, while the run keeps walking.") +
        $"{reproduce} {keepGoing}{thenRun}";
    }
    return
      $"{found.Count} different tests in this run each failed after ~{FormatJsDouble(found.Seconds ?? 0)}s \u2014 the same " +
      "duration to within half a second. A shared duration is a lead, not a cause: a suite whose " +
      "config sets a timeout spends that timeout on every failure that waits for anything, so " +
      "different missing elements land on the same number. Read these failures before fixing one " +
      $"of them:\n{rows}{more}\n" +
      (o.EditsInvalidateRun
        ? "Work out the fixes now: apply them when the run ends, not while it walks."
        : "Start on them now, while the run keeps walking.") +
      $"{reproduce} {keepGoing}{thenRun}";
  }

  // ── Whitespace-tolerant replace, parse check, fused line ────────────────────

  public static string? WhitespaceTolerantReplace(string content, string oldString, string newString)
  {
    static string Norm(string s) =>
      Regex.Replace(Regex.Replace(s, @"\s*([,;:{}()[\]=<>.])\s*", "$1"), @"\s+", " ").Trim();
    var fileLines = content.Split('\n');
    var normOld = oldString.Split('\n').Select(Norm).ToArray();
    if (normOld.Length == 0 || normOld.All(l => l.Length == 0)) return null;
    var matches = new List<int>();
    for (var i = 0; i + normOld.Length <= fileLines.Length; i++)
    {
      var ok = true;
      for (var j = 0; j < normOld.Length; j++)
      {
        if (Norm(fileLines[i + j]) != normOld[j]) { ok = false; break; }
      }
      if (ok)
      {
        matches.Add(i);
        if (matches.Count > 1) return null;
      }
    }
    if (matches.Count != 1) return null;
    var start = matches[0];
    var outLines = new List<string>(fileLines.Length - normOld.Length + 1);
    for (var i = 0; i < start; i++) outLines.Add(fileLines[i]);
    outLines.Add(newString);
    for (var i = start + normOld.Length; i < fileLines.Length; i++) outLines.Add(fileLines[i]);
    return string.Join('\n', outLines);
  }

  public static readonly Regex ParseCheckableRegex = new(@"\.(m?js|cjs|jsx|ts|tsx|mts|cts|json)$", RegexOptions.CultureInvariant);
  private static readonly Regex TypeScriptConfigRx = new(@"^(?:ts|js)config(?:\.[^/\\]+)?\.json$", RegexOptions.CultureInvariant);
  public const string SameModuleMark = "MOL_SAME_MODULE ";

  private const string SameModuleProbe =
    "try{const x=['.ts','.tsx','.js','.jsx'];" +
    "const ext=(f)=>f.slice(f.lastIndexOf('.'));const stem=(f)=>f.slice(0,f.lastIndexOf('.'));" +
    "const i=p.lastIndexOf('/');const b=p.slice(i+1);if(x.includes(ext(b))){" +
    "const s=require('fs').readdirSync(i<0?'.':p.slice(0,i)||'/')" +
    ".filter((f)=>f!==b&&x.includes(ext(f))&&stem(f)===stem(b)).sort();" +
    "if(s.length)console.log('" + SameModuleMark + "'+JSON.stringify(s))}}catch(_error){}";

  public static string? SameModuleNote(string path, string stdout)
  {
    var line = stdout.Split('\n').FirstOrDefault(text => text.StartsWith(SameModuleMark, StringComparison.Ordinal));
    if (line is null) return null;
    JsonNode? parsed;
    try { parsed = JsonNode.Parse(line[SameModuleMark.Length..]); }
    catch { return null; }
    if (parsed is not JsonArray arr || arr.Count == 0) return null;
    var others = new List<string>();
    foreach (var item in arr)
    {
      if (!TryGetString(item, out var s)) return null;
      others.Add(s);
    }
    var name = path[(path.LastIndexOf('/') + 1)..];
    var dot = name.LastIndexOf('.');
    var stem = dot >= 0 ? name[..dot] : name;
    var listed = string.Join(" and ", others.Select(o => $"`{o}`"));
    var verb = others.Count == 1 ? "answers" : "answer";
    var specifier = $"`./{stem}.js`";
    if (!new[] { name }.Concat(others).All(f => Regex.IsMatch(f, @"\.tsx?$")))
    {
      return
        $"{listed} in this folder also {verb} the import {specifier}, and the type-checker and " +
        "the bundler can load different ones of these files. Keep one and delete the others.";
    }
    var loaded = $"{stem}.ts";
    return name == loaded
      ? $"{listed} in this folder also {verb} the import {specifier}. TypeScript and Vite load " +
        $"this file (`{loaded}`), so {listed} never runs, but it is still type-checked and " +
        $"shipped. If this file replaces it, delete {listed}."
      : $"`{loaded}` in this folder also answers the import {specifier}, and TypeScript and Vite " +
        $"load `{loaded}`, so the code in this file never runs. Put it in `{loaded}`, or " +
        $"delete `{loaded}` if this file replaces it.";
  }

  public static string? ParseCheckCommand(string path)
  {
    if (!ParseCheckableRegex.IsMatch(path)) return null;
    var q = ShellQuote(path);
    if (Regex.IsMatch(path, @"\.(m?js|cjs)$")) return $"node --check {q}";
    var baseName = path[(path.LastIndexOf('/') + 1)..];
    if (TypeScriptConfigRx.IsMatch(baseName))
    {
      return
        "node -e \"const p=process.argv[1];const src=require('fs').readFileSync(p,'utf8');" +
        "const ts=require('typescript');const r=ts.parseConfigFileTextToJson(p,src);" +
        "if(r.error){const d=r.error;const at=d.start||0;const before=src.slice(0,at);" +
        "const nl=String.fromCharCode(10);const lines=src.split(nl);" +
        "const line=before.split(nl).length;const col=at-before.lastIndexOf(nl);" +
        "const shown=(lines[line-1]||'').slice(0,240);" +
        $"console.error(line+':'+col+': '+ts.flattenDiagnosticMessageText(d.messageText,' ')+nl+shown+nl+' '.repeat(Math.min(col-1,240))+'^');process.exit(1)}}\" {q}";
    }
    if (path.EndsWith(".json", StringComparison.Ordinal))
      return $"node -e \"JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'))\" {q}";
    return
      "node -e \"const p=process.argv[1];const src=require('fs').readFileSync(p,'utf8');" +
      SameModuleProbe +
      "try{require('esbuild').transformSync(src,{loader:p.endsWith('x')?'tsx':'ts',logLevel:'silent'})}" +
      "catch(e){const m=(e.errors||[])[0];if(!m||!m.location)throw e;const l=m.location;" +
      $"console.error(l.line+':'+(l.column+1)+': '+m.text+String.fromCharCode(10)+l.lineText.slice(0,240)+String.fromCharCode(10)+' '.repeat(Math.min(l.column,240))+'^');process.exit(1)}}\" {q}";
  }

  public static string? ParseCheckProblem(ExecRunResult result)
  {
    if (result.ExitCode == 0) return null;
    var text = (!string.IsNullOrEmpty(result.Stderr) ? result.Stderr : result.Stdout).Trim();
    if (text.Length == 0) return null;
    if (Regex.IsMatch(text, @"Cannot find module|not found", RegexOptions.IgnoreCase) && !text.Contains("SyntaxError", StringComparison.Ordinal))
      return null;
    return JsSlice(text, 0, 1200);
  }

  public static FusedLineInfo? FusedLine(string content, string newString)
  {
    for (var at = content.IndexOf(newString, StringComparison.Ordinal); at >= 0; at = content.IndexOf(newString, at + 1, StringComparison.Ordinal))
    {
      var endsAt = at + newString.Length;
      if (endsAt >= content.Length || content[endsAt] == '\n') continue;
      var lineStart = content.LastIndexOf('\n', at) + 1;
      var lineEnd = content.IndexOf('\n', endsAt);
      return new FusedLineInfo(
        content[..lineStart].Split('\n').Length,
        lineEnd == -1 ? content[lineStart..] : content[lineStart..lineEnd]);
    }
    return null;
  }

  // ── Tools exports & state (tools.ts) ────────────────────────────────────────

  public const bool SupportsBackgroundScriptPreparation = true;
  public const string BackgroundScriptShell = "bash";

  private static readonly object TaskStateLock = new();
  private static readonly Dictionary<string, double> WaitedByTask = new(StringComparer.Ordinal);
  private static readonly Dictionary<string, long> LogBytesByTask = new(StringComparer.Ordinal);
  private static readonly Dictionary<string, string> OutputFileByTask = new(StringComparer.Ordinal);
  private static readonly Dictionary<string, string> ReportByTask = new(StringComparer.Ordinal);
  private static readonly HashSet<string> DetachedByTask = new(StringComparer.Ordinal);
  private static readonly HashSet<string> InlineFailuresByTask = new(StringComparer.Ordinal);
  private static readonly Dictionary<string, TaskRunRecord> RunByTask = new(StringComparer.Ordinal);
  private static readonly List<string> RunByTaskOrder = [];
  private static readonly Dictionary<string, string> DiagnosticStepByTask = new(StringComparer.Ordinal);
  private static readonly ConditionalWeakTable<IExecutionBackend, HashSet<string>> LaunchedByBackend = new();
  private static readonly HashSet<string> OutputFileProbed = new(StringComparer.Ordinal);
  private static readonly HashSet<string> RepeatingCauseNoted = new(StringComparer.Ordinal);
  private static readonly HashSet<string> MidRunLeadNoted = new(StringComparer.Ordinal);

  private sealed class TaskRunRecord
  {
    public required string Command { get; init; }
    public string? Cwd { get; init; }
    public HashSet<string>? DiagnosticCauses { get; set; }
  }

  private static readonly Regex TaskIdRx = new(@"^mol-bg-[a-z0-9]+-[a-z0-9]+$", RegexOptions.CultureInvariant);

  private static double StuckAfterMs()
  {
    var raw = Environment.GetEnvironmentVariable("MOL_AI_BG_STUCK_AFTER_MS");
    return double.TryParse(raw, NumberStyles.Float, CultureInfo.InvariantCulture, out var n) && n > 0 ? n : 5 * 60 * 1000;
  }

  private static double RepeatingCauseLookMs()
  {
    var raw = Environment.GetEnvironmentVariable("MOL_AI_BG_CAUSE_LOOK_MS");
    return double.TryParse(raw, NumberStyles.Float, CultureInfo.InvariantCulture, out var n) && n > 0 ? n : 10_000;
  }

  public static async Task<PlaywrightRunReport> ReadPlaywrightRunReportAsync(
    IExecutionBackend backend,
    string path,
    Func<string, string> sanitize)
  {
    string text;
    try
    {
      text = await backend.ReadFileAsync(path);
    }
    catch (Exception ex)
    {
      return new PlaywrightRunReport
      {
        Status = "missing",
        Path = path,
        Reason = "the run left no report at this path" + (!string.IsNullOrEmpty(ex.Message) ? $" ({ex.Message})" : ""),
        Stats = null,
        Failures = [],
        OmittedFailures = 0,
      };
    }
    return await RetainPlaywrightArtifactsAsync(backend, SummarizePlaywrightReport(text, path, sanitize));
  }

  private static async Task<HashSet<string>?> OwnedTaskIdsAsync(IExecutionBackend backend, IReadOnlyList<string> ids)
  {
    var owned = new HashSet<string>(StringComparer.Ordinal);
    lock (TaskStateLock)
    {
      if (LaunchedByBackend.TryGetValue(backend, out var launched))
      {
        foreach (var id in ids)
        {
          if (launched.Contains(id)) owned.Add(id);
        }
      }
    }
    var rest = ids.Distinct(StringComparer.Ordinal).Where(id => !owned.Contains(id) && TaskIdRx.IsMatch(id)).ToList();
    if (rest.Count == 0) return owned;
    string stdout;
    try
    {
      var r = await backend.RunAsync(
        $"for i in {string.Join(' ', rest)}; do " +
        "{ [ -e /tmp/$i.sh ] || [ -e /tmp/$i.log ] || [ -e /tmp/$i.pid ]; } && echo \"MOL_OWN_TASK $i\"; " +
        "done; echo MOL_OWN_TASKS_END",
        new ExecRunOptions { Timeout = 5_000 });
      stdout = r.Stdout ?? "";
    }
    catch
    {
      return owned.Count > 0 ? owned : null;
    }
    if (!stdout.Contains("MOL_OWN_TASKS_END", StringComparison.Ordinal))
      return owned.Count > 0 ? owned : null;
    foreach (Match m in Regex.Matches(stdout, @"^MOL_OWN_TASK (\S+)$", RegexOptions.Multiline))
    {
      if (rest.Contains(m.Groups[1].Value)) owned.Add(m.Groups[1].Value);
    }
    return owned;
  }

  private const string FilteredExitNote =
    "No exit code is reported for this run: a stage after the test runner produced the pipeline\u2019s " +
    "code (or the code says 0 beside a failure in the tally), so read the pass/fail tally in the " +
    "log instead.";

  private const string UnplacedKeptNote =
    "The suite sits inside a `sh -c` string, so its stages cannot be placed in the command\u2019s own " +
    "text; nothing follows the runner there, so the exit code above is the run\u2019s own \u2014 read the " +
    "pass/fail tally in the log for the verdict.";

  private const string UnplacedPipedNote =
    "The suite sits inside a `sh -c` string, so its stages cannot be placed in the command\u2019s own " +
    "text, and a stage after the runner may have produced the pipeline\u2019s code: none is reported, " +
    "so read the pass/fail tally in the log instead.";

  private static string? SuiteExitCodeNote(SuiteRunPipelinePlacement placement, int? reported)
  {
    if (placement.Unplaced) return reported is null ? UnplacedPipedNote : UnplacedKeptNote;
    return reported is null ? FilteredExitNote : null;
  }

  private static string TaskPidsCommand(string taskId) =>
    $"R=$(cat /tmp/{taskId}.pid 2>/dev/null); " +
    "all() { echo \"$1\"; for c in $(pgrep -P \"$1\" 2>/dev/null); do all \"$c\"; done; }; " +
    "all \"$R\" | tr \"\\n\" \" \"";

  public static string TaskStopFile(string taskId) => $"/tmp/{taskId}.stop";

  public static string TaskStopScript(string taskId) =>
    string.Join('\n',
    [
      $"# Stops background task {taskId} and every process it started.",
      $"R=$(cat /tmp/{taskId}.pid 2>/dev/null)",
      "all() {",
      "  echo \"$1\"",
      "  k=$(cat /proc/\"$1\"/task/*/children 2>/dev/null) || k=$(pgrep -P \"$1\" 2>/dev/null)",
      "  for c in $k; do all \"$c\"; done",
      "}",
      "if [ -n \"$R\" ]; then",
      "  P=$(all \"$R\")",
      "  kill $P 2>/dev/null",
      "  sleep 1",
      "  kill -9 $P 2>/dev/null",
      "fi",
      $"[ -s /tmp/{taskId}.exit ] || echo 143 > /tmp/{taskId}.exit",
      "exit 0",
      "",
    ]);

  public static async Task<string> TaskStopCommandAsync(IExecutionBackend backend, string taskId)
  {
    var fallback = $"kill $(cat /tmp/{taskId}.pid)";
    var stopFile = TaskStopFile(taskId);
    try
    {
      var r = await backend.RunAsync(
        $"[ -s {stopFile} ] && echo MOL_STOP_SCRIPT || {{ {TaskPidsCommand(taskId)}; }}",
        new ExecRunOptions { Timeout = 10_000 });
      var stdout = r.Stdout ?? "";
      if (stdout.Trim() == "MOL_STOP_SCRIPT") return $"sh {stopFile}";
      var pids = Regex.Split(stdout, @"\s+").Where(p => Regex.IsMatch(p, @"^\d+$")).ToList();
      return pids.Count > 0 ? $"kill {string.Join(' ', pids)}" : fallback;
    }
    catch
    {
      return fallback;
    }
  }

  private const int TaskEndLookMs = 3_000;
  private const int TaskPollMs = 2_000;
  private const int TaskOutputEndBytes = 4_000;

  private sealed record TaskEndStateResult(bool Ended, int? ExitCode);

  private static int? ExitCodeIn(string raw)
  {
    var trimmed = raw.Trim();
    return Regex.IsMatch(trimmed, @"^\d+$") && int.TryParse(trimmed, NumberStyles.Integer, CultureInfo.InvariantCulture, out var code)
      ? code
      : null;
  }

  private static string TaskStateCommand(string taskId, string? own) =>
    $"P=$(cat /tmp/{taskId}.pid 2>/dev/null); " +
    $"if [ -z \"$P\" ] || [ ! -f /tmp/{taskId}.sh ]; then S=unknown; " +
    "elif kill -0 \"$P\" 2>/dev/null; then S=alive; " +
    "else S=gone; fi; " +
    $"c=$(cat /tmp/{taskId}.exit 2>/dev/null); " +
    "case \"$c\" in ''|*[!0-9]*) X=unknown;; *) X=$c;; esac; " +
    "echo MOL_TASK_STATE \"$S\"; " +
    "echo MOL_TASK_EXIT \"$X\"; " +
    (!string.IsNullOrEmpty(own) ? $"tail -c {TaskOutputEndBytes} {ShellQuote(own)} 2>/dev/null" : "true");

  private static TaskEndStateResult OutputEnding(string text)
  {
    var trimmed = text.TrimEnd();
    if (trimmed.Length == 0) return new TaskEndStateResult(false, null);
    var marker = Regex.Match(trimmed, @"(?:^|\n)EXIT=(\d+)\s*$");
    if (marker.Success)
      return new TaskEndStateResult(true, int.Parse(marker.Groups[1].Value, CultureInfo.InvariantCulture));
    var nl = trimmed.LastIndexOf('\n');
    var lastLine = (nl >= 0 ? trimmed[(nl + 1)..] : trimmed).Trim();
    var tallyLine =
      Regex.IsMatch(lastLine, @"^\d+\s+(?:passed|failed|flaky|skipped|interrupted|timed out|did not run)\b") ||
      Regex.IsMatch(lastLine, @"^Tests\s+.+\(\d+\)$") ||
      Regex.IsMatch(lastLine, @"\bExecuted files:\s*\d+");
    if (!tallyLine) return new TaskEndStateResult(false, null);
    return new TaskEndStateResult(SuiteSummary(trimmed)?.Finished ?? false, null);
  }

  private static async Task<TaskEndStateResult> TaskEndStateAsync(IExecutionBackend backend, string taskId)
  {
    string? own;
    bool detached;
    lock (TaskStateLock)
    {
      OutputFileByTask.TryGetValue(taskId, out own);
      detached = DetachedByTask.Contains(taskId);
    }
    string stdout;
    try
    {
      var r = await backend.RunAsync(TaskStateCommand(taskId, own), new ExecRunOptions { Timeout = 5_000 });
      stdout = r.Stdout ?? "";
    }
    catch
    {
      return new TaskEndStateResult(false, null);
    }
    var lines = stdout.Split('\n').Select(line => line.EndsWith('\r') ? line[..^1] : line).ToArray();
    var stateMatch = lines.Length > 0 ? Regex.Match(lines[0], @"^MOL_TASK_STATE (alive|gone|unknown)$") : Match.Empty;
    var state = stateMatch.Success ? stateMatch.Groups[1].Value : "unknown";
    var codeMatch = lines.Length > 1 ? Regex.Match(lines[1], @"^MOL_TASK_EXIT (\d+)$") : Match.Empty;
    int? reported = codeMatch.Success ? int.Parse(codeMatch.Groups[1].Value, CultureInfo.InvariantCulture) : null;
    var ownEnding = OutputEnding(string.Join('\n', lines.Skip(2)));
    if (ownEnding.Ended && (ownEnding.ExitCode is not null || state == "gone")) return ownEnding;
    if (!detached && reported is not null && state == "gone") return new TaskEndStateResult(true, reported);
    if (!detached && state == "gone") return new TaskEndStateResult(true, null);
    return new TaskEndStateResult(false, null);
  }

  private static string DurationText(double ms)
  {
    var s = Math.Max(0, (long)JsRound(ms / 1000.0));
    var mins = s / 60;
    return s < 90 ? $"{s} s" : s % 60 != 0 ? $"{mins} min {s % 60} s" : $"{mins} min";
  }

  private static long? TaskStartedAt(string taskId)
  {
    var parts = taskId.Split('-');
    if (parts.Length < 3 || !TryParseBase36(parts[2], out var stamp)) return null;
    var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
    return stamp > now - 24L * 3600_000L && stamp < now + 60_000L ? stamp : null;
  }

  private static (int Done, int Total)? LogProgress(string log)
  {
    Match? last = null;
    foreach (Match m in Regex.Matches(log, @"\[(\d+)/(\d+)\]")) last = m;
    if (last is null) return null;
    if (!int.TryParse(last.Groups[1].Value, NumberStyles.Integer, CultureInfo.InvariantCulture, out var done)) return null;
    if (!int.TryParse(last.Groups[2].Value, NumberStyles.Integer, CultureInfo.InvariantCulture, out var total)) return null;
    return total > 0 && done >= 0 && done <= total ? (done, total) : null;
  }

  private static readonly Regex WalkStartRx = new(@"^[ \t]*Running \d+ tests?\b", RegexOptions.Multiline | RegexOptions.CultureInvariant);
  private static readonly Regex TallyStatusRx = new(@"^[ \t]*(\d+)[ \t]+(passed|failed|flaky|skipped|interrupted|timed out|did not run)\b[^\n]*", RegexOptions.Multiline | RegexOptions.CultureInvariant);
  private static readonly Regex FinishedTallyRx = new(@"\b\d+[ \t]+(?:passed|failed)[ \t]+\(\d+(?:\.\d+)?(?:ms|s|m|h)\)|^[ \t]*\d+[ \t]+flaky\b|^[ \t]*Executed files:", RegexOptions.Multiline | RegexOptions.CultureInvariant);

  private static string? SecondSuiteWalkTally(string slice)
  {
    Match? header = null;
    foreach (Match m in WalkStartRx.Matches(slice)) header = m;
    if (header is null) return null;
    var finished = FinishedTallyRx.Match(slice);
    if (!finished.Success || finished.Index > header.Index) return null;
    var seen = new Dictionary<string, (int At, string Text)>(StringComparer.Ordinal);
    foreach (Match m in TallyStatusRx.Matches(slice))
    {
      if (m.Index >= header.Index) continue;
      seen[m.Groups[2].Value] = (m.Index, Regex.Replace(m.Value.Trim(), @"\s+", " "));
    }
    var tally = string.Join(" / ", seen.Values.OrderBy(v => v.At).Select(v => v.Text));
    return tally.Length > 0 ? tally : "its closing tally";
  }

  private static List<string> WaitProgressClauses(
    string taskId,
    string slice,
    bool stillWriting,
    long? bytes,
    double ceilingMs,
    double waitedMs,
    double observationMs)
  {
    var startedAt = TaskStartedAt(taskId);
    double? sinceStart = startedAt is null ? null : Math.Max(0, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() - startedAt.Value);
    var clauses = new List<string>
    {
      sinceStart is null
        ? $"it has been running at least {DurationText(waitedMs)}"
        : $"it has been running {DurationText(sinceStart.Value)}",
    };
    var secondWalk = SecondSuiteWalkTally(slice);
    if (observationMs >= TaskPollMs && secondWalk is null)
    {
      if (stillWriting)
        clauses.Add($"its output is still growing ({bytes} bytes) \u2014 slow, not stuck");
      else if (bytes is not null)
        clauses.Add($"its log has not grown during this wait ({bytes} bytes)");
    }
    if (secondWalk is not null)
    {
      clauses.Add(
        $"the first walk in this command has finished ({secondWalk}); the command started a " +
        "second run in this command; collect its result to compare the executions");
    }
    var counter = secondWalk is not null ? null : LogProgress(slice);
    if (counter is not null)
    {
      clauses.Add($"its log is at {counter.Value.Done} of {counter.Value.Total}");
      if (sinceStart is not null && counter.Value.Done > 0 && counter.Value.Done < counter.Value.Total)
      {
        var leftMs = JsRound((sinceStart.Value * (counter.Value.Total - counter.Value.Done)) / counter.Value.Done);
        clauses.Add(
          leftMs <= ceilingMs
            ? $"about {DurationText(leftMs)} left at that rate \u2014 one more wait covers it"
            : $"about {DurationText(leftMs)} left at that rate ({(int)Math.Ceiling(leftMs / ceilingMs)} more waits)");
      }
    }
    return clauses;
  }

  private static string RunningNote(IReadOnlyList<string> clauses)
  {
    if (clauses.Count == 0) return "";
    var joined = string.Join("; ", clauses);
    return $"{char.ToUpperInvariant(joined[0])}{joined[1..]}.";
  }

  private static async Task<(string Note, string Slice)?> BackgroundTaskStateAsync(
    IExecutionBackend backend,
    string command,
    double seconds,
    double ceilingMs)
  {
    List<string> recent;
    lock (TaskStateLock)
    {
      var start = Math.Max(0, RunByTaskOrder.Count - 64);
      recent = RunByTaskOrder.Skip(start).ToList();
    }
    if (recent.Count == 0) return null;
    var owned = await OwnedTaskIdsAsync(backend, recent);
    if (owned is null || owned.Count == 0) return null;
    var ids = recent.Where(owned.Contains).ToList();

    async Task<int?> ExitCodeOfAsync(string id)
    {
      try { return ExitCodeIn(await backend.ReadFileAsync($"/tmp/{id}.exit")); }
      catch { return null; }
    }

    bool NamesTask(string id)
    {
      if (command.Contains($"/tmp/{id}.log", StringComparison.Ordinal)) return true;
      string? own;
      lock (TaskStateLock) OutputFileByTask.TryGetValue(id, out own);
      return own is not null && command.Contains(own, StringComparison.Ordinal);
    }

    async Task<(string Id, bool Ended, int? ExitCode)> StateOfAsync(string id)
    {
      bool detached;
      lock (TaskStateLock) detached = DetachedByTask.Contains(id);
      var exitCode = detached ? null : await ExitCodeOfAsync(id);
      if (exitCode is not null) return (id, true, exitCode);
      var end = await TaskEndStateAsync(backend, id);
      return (id, end.Ended, end.ExitCode);
    }

    var newestFirst = ids.AsEnumerable().Reverse().ToList();
    var namedId = newestFirst.FirstOrDefault(NamesTask);
    (string Id, bool Ended, int? ExitCode)? target = namedId is not null ? await StateOfAsync(namedId) : null;
    if (target is null)
    {
      foreach (var id in newestFirst.Take(8))
      {
        var state = await StateOfAsync(id);
        if (!state.Ended) { target = state; break; }
      }
    }
    if (target is null) return null;

    string? targetOwn;
    lock (TaskStateLock) OutputFileByTask.TryGetValue(target.Value.Id, out targetOwn);
    var slice = "";
    try
    {
      var r = await backend.RunAsync(RunningOutputSliceCommand($"/tmp/{target.Value.Id}.log", targetOwn), new ExecRunOptions { Timeout = 5_000 });
      slice = r.Stdout ?? "";
    }
    catch
    {
      // No slice: note still describes task state.
    }
    var secondsText = $"Did not sleep {(int)JsRound(seconds)} s: background task `{target.Value.Id}`";
    if (!target.Value.Ended)
    {
      var facts = WaitProgressClauses(target.Value.Id, slice, false, null, ceilingMs, 0, 0);
      var failures = slice.Trim().Length > 0 ? "; the failures already in its log are in outputSoFar" : "";
      return (
        $"{secondsText} is live ({string.Join("; ", facts)}){failures} \u2014 " +
        $"`wait_for_task {target.Value.Id}` returns its result the moment it ends.",
        slice);
    }
    var counter = LogProgress(slice);
    var progress = counter is not null ? $", at {counter.Value.Done} of {counter.Value.Total} in its log" : "";
    var endedFailures = slice.Trim().Length > 0 ? "; the failures in its log are in outputSoFar" : "";
    var verdict = target.Value.ExitCode is null
      ? "no exit code \u2014 its process is gone and its output recorded none"
      : $"exit code {target.Value.ExitCode.Value}";
    return (
      $"{secondsText} had already ended ({verdict}){progress}{endedFailures} \u2014 " +
      $"`wait_for_task {target.Value.Id}` returns its result now.",
      slice);
  }

  private const int OverCeilingGraceMsDefault = 45_000;
  private const int CeilingFittedSlackSeconds = 30;
  private const int SearchTimeoutMs = 10_000;
  private const double CeilingNoteMinUsed = 0.5;
  private const int MaxReportedReplacementFailures = 5;
  private static readonly int[] SandboxStartingBackoffMs = [300, 800, 1_500];
  private const string OutsideWorkspaceError = "Access denied: path resolves outside the project workspace";
  private const int ListFilesHeadEntries = 20;

  public const string SplitWorkAdvice =
    "Run a smaller unit per command (one test file, one build step) instead of chaining " +
    "a build and a whole suite.";

  public const string SuiteOverBudgetAdvice =
    "A test suite is not a bigger unit to split: stopped here it reports no tally at all, so nothing " +
    "in this result says which test or request never finished \u2014 run it in the background " +
    "(`run_in_background`, then `wait_for_task`), which takes it off this budget and writes its output " +
    "to a log, and read that log (or the app's own log) for what it was waiting on.";

  private const string IncludeGlobError =
    "Invalid include glob pattern. Allowed: alphanumeric and @ * ? . _ - / [ ] ( ), " + BraceGlobHint;

  private const string FindPatternError =
    "Invalid pattern. Allowed: alphanumeric and @ * ? . _ - / [ ] ( ) " +
    "(brackets/parens support Next.js route dirs like [id] or (group)), " + BraceGlobHint;

  private const string MoleculeCatalogPointer =
    "use find_package(query) to search the @molecule catalog by what you need, and " +
    "read_molecule_doc(name) for one package";

  private static string JoinFindArgs(IReadOnlyList<string> args) =>
    args.Count == 1 ? args[0] : $@"\( {string.Join(" -o ", args)} \)";

  private static string FindArgsForPatterns(IReadOnlyList<string> patterns) =>
    JoinFindArgs(patterns.Select(FindPatternArgs).ToList());

  public static string? MoleculeDistReadNote(string path)
  {
    var m = Regex.Match(path, @"node_modules/@molecule/([a-z0-9-]+)/dist/");
    if (!m.Success) return null;
    var pkg = m.Groups[1].Value;
    return
      $"This is @molecule/{pkg}'s compiled dist, not its API: read_molecule_doc(\"@molecule/{pkg}\") " +
      "returns its README.md \u2014 the functions, options and bond wiring \u2014 in one call." +
      (path.EndsWith(".d.ts", StringComparison.Ordinal)
        ? " The declarations above are generated from it."
        : " For one signature, read the matching .d.ts file.");
  }

  public static string? RegisteredTaskLogCommand(string taskId)
  {
    if (!TaskIdRx.IsMatch(taskId)) return null;
    string? own;
    lock (TaskStateLock) OutputFileByTask.TryGetValue(taskId, out own);
    return RunningLogReadCommand($"/tmp/{taskId}.log", own);
  }

  private static (string Entry, string? Name)? NodeModulesParts(string path)
  {
    var at = Regex.Match(path, @"(?:^|/)node_modules(?:/|$)");
    if (!at.Success) return null;
    var head = path[..at.Index];
    var entry = $"{head}{(head.Length == 0 || head.EndsWith('/') ? "" : "/")}node_modules";
    var named = Regex.Match(path[at.Index..], @"node_modules/((?:@[^/]+/)?[^/]+)(?:/|$)");
    return (entry, named.Success ? named.Groups[1].Value : null);
  }

  public static Func<string, Task<InstalledPackageFacts>> ShellInstalledPackageProbe(
    Func<string, Task<ExecRunResult?>> run) =>
    async path =>
    {
      var parts = NodeModulesParts(path);
      if (parts is null) return new InstalledPackageFacts(false, false);
      var (entry, name) = parts.Value;
      var scopeOnly = name is not null && Regex.IsMatch(name, @"^@[^/]+$");
      var install = name is not null && !scopeOnly
        ? $"if [ -e {ShellQuote($"{entry}/{name}/package.json")} ]; then echo installed; fi"
        : $"if find {ShellQuote(name is null ? entry : $"{entry}/{name}")} -maxdepth 3 -name package.json -print -quit 2>/dev/null | grep -q .; then echo installed; fi";
      var res = await run($"if [ -L {ShellQuote(entry)} ]; then echo symlink; fi; {install}");
      var output = res?.Stdout ?? "";
      return new InstalledPackageFacts(output.Contains("symlink", StringComparison.Ordinal), output.Contains("installed", StringComparison.Ordinal));
    };

  public static async Task<string?> InstalledPackageWriteRefusalAsync(
    string path,
    Func<string, Task<InstalledPackageFacts>>? probe = null)
  {
    var parts = NodeModulesParts(path);
    if (parts is null) return null;
    var (entry, name) = parts.Value;
    if (Regex.IsMatch(path, @"(?:^|/)\.mol-scratch(?:/|$)")) return null;
    InstalledPackageFacts? facts = null;
    if (probe is not null)
    {
      try { facts = await probe(path); }
      catch { facts = null; }
    }
    var symlink = facts?.Symlink ?? false;
    var installed = facts?.Installed ?? true;
    if (name is null && (symlink || !installed)) return null;
    if (name is not null && !installed) return null;
    var dir = name is not null ? $"{entry}/{name}" : null;
    var what = name is not null ? $"the installed package {name}" : "an installed node_modules tree";
    const string change =
      "Installed packages are read-only: the next install replaces that file and a deploy never " +
      "carries it. Change its behaviour from your app instead (its options, your own handler, a " +
      "bond), and where the package itself is wrong, report it rather than patching it here. " +
      "Reading these files is fine.";
    var restore = name is not null && dir is not null
      ? $" If you have already overwritten one there, restore the package before anything else: " +
        $"`npm pack {name}@<version>` (the version is in {dir}/package.json), then " +
        $"`tar -xzf <the tarball npm pack printed> --strip-components=1 -C {dir}` \u2014 never a hand-edit."
      : "";
    return $"Not written: {path} is inside {what} (node_modules). {change}{restore}";
  }

  private static string BatchFailureError(
    string path,
    int total,
    IReadOnlyList<(int Index, string Start, string Message)> failures)
  {
    if (total == 1 && failures.Count == 1) return failures[0].Message;
    var shown = failures.Take(MaxReportedReplacementFailures).ToList();
    var omitted = failures.Count - shown.Count;
    var blocks = shown.Select(f =>
      $"Replacement {f.Index} of {total} failed" +
      (f.Start.Length > 0 ? $" (its old_string starts \"{f.Start}\")" : "") +
      $":\n{f.Message}");
    return
      $"edit_file ({path}): nothing was written \u2014 {failures.Count} of the {total} replacements do not match the file, and the batch is all-or-nothing, so re-send it with every one of these fixed.\n\n" +
      string.Join("\n\n", blocks) +
      (omitted > 0 ? $"\n\n({omitted} more replacement{(omitted == 1 ? "" : "s")} also failed and are not shown.)" : "");
  }

  private static bool SandboxStillStarting(Exception ex)
  {
    var name = ex.GetType().Name;
    if (Regex.IsMatch(name, @"^SandboxNotFound(?:Error)?$", RegexOptions.IgnoreCase)) return true;
    return Regex.IsMatch($"{name} {ex.Message}", @"not (?:found|running)|notfound|not attached|still starting", RegexOptions.IgnoreCase);
  }

  private static string? PackageCatalog(string path)
  {
    if (Regex.IsMatch(path, @"(^|/)node_modules/@molecule$")) return "molecule";
    if (Regex.IsMatch(path, @"(^|/)node_modules$")) return "packages";
    return null;
  }

  private static JsonObject CutRunToJson(CutRun cut)
  {
    var obj = new JsonObject
    {
      ["seconds"] = cut.Seconds,
      ["stoppedBy"] = cut.StoppedBy,
      ["background"] = cut.Background,
      ["exitCode"] = cut.ExitCode is null ? null : JsonValue.Create(cut.ExitCode.Value),
      ["ran"] = cut.Ran is null ? null : JsonValue.Create(cut.Ran.Value),
      ["total"] = cut.Total is null ? null : JsonValue.Create(cut.Total.Value),
      ["noun"] = cut.Noun,
      ["doing"] = cut.Doing is null ? null : JsonValue.Create(cut.Doing),
    };
    if (cut.InlineScript is not null) obj["inlineScript"] = cut.InlineScript;
    if (cut.BrowserProbe is not null) obj["browserProbe"] = cut.BrowserProbe;
    return obj;
  }

  private static JsonObject PlaywrightReportToJson(PlaywrightRunReport report)
  {
    var obj = new JsonObject
    {
      ["status"] = report.Status,
      ["path"] = report.Path,
    };
    if (report.ArtifactRetention is not null)
    {
      var ret = new JsonObject
      {
        ["status"] = report.ArtifactRetention.Status,
        ["omittedAttachments"] = report.ArtifactRetention.OmittedAttachments,
        ["bytes"] = report.ArtifactRetention.Bytes,
      };
      if (report.ArtifactRetention.Directory is not null) ret["directory"] = report.ArtifactRetention.Directory;
      obj["artifactRetention"] = ret;
    }
    if (report.Reason is not null) obj["reason"] = report.Reason;
    if (report.Stats is not null)
    {
      obj["stats"] = new JsonObject
      {
        ["expected"] = report.Stats.Expected,
        ["skipped"] = report.Stats.Skipped,
        ["unexpected"] = report.Stats.Unexpected,
        ["flaky"] = report.Stats.Flaky,
        ["durationMs"] = report.Stats.DurationMs,
      };
    }
    else
    {
      obj["stats"] = null;
    }
    var failuresArr = new JsonArray();
    foreach (var f in report.Failures)
    {
      var fo = new JsonObject();
      if (f.Id is not null) fo["id"] = f.Id;
      if (f.Project is not null) fo["project"] = f.Project;
      fo["file"] = f.File;
      fo["line"] = f.Line;
      fo["column"] = f.Column;
      var tp = new JsonArray();
      foreach (var p in f.TitlePath) tp.Add(p);
      fo["titlePath"] = tp;
      fo["title"] = f.Title;
      fo["status"] = f.Status;
      fo["attempts"] = f.Attempts;
      fo["retry"] = f.Retry;
      fo["durationMs"] = f.DurationMs;
      if (f.Error is not null) fo["error"] = f.Error;
      var att = new JsonArray();
      foreach (var a in f.Attachments)
      {
        var ao = new JsonObject { ["name"] = a.Name, ["path"] = a.Path };
        if (a.ContentType is not null) ao["contentType"] = a.ContentType;
        att.Add(ao);
      }
      fo["attachments"] = att;
      failuresArr.Add(fo);
    }
    obj["failures"] = failuresArr;
    obj["omittedFailures"] = report.OmittedFailures;
    if (report.OmittedFailureNames is not null)
    {
      var names = new JsonArray();
      foreach (var n in report.OmittedFailureNames) names.Add(n);
      obj["omittedFailureNames"] = names;
    }
    return obj;
  }

  private sealed class SuiteBudgetOutcome
  {
    public List<string> Pinned { get; set; } = [];
    public string? Config { get; set; }
    public IReadOnlyDictionary<string, string> Values { get; set; } = new Dictionary<string, string>();
    public IReadOnlyDictionary<string, SuiteBudgetDrift> Drift { get; set; } = new Dictionary<string, SuiteBudgetDrift>();
  }

  private static JsonObject? SuiteBudgetField(SuiteBudgetOutcome outcome)
  {
    var field = new JsonObject();
    if (outcome.Pinned.Count > 0)
    {
      var arr = new JsonArray();
      foreach (var p in outcome.Pinned) arr.Add(p);
      field["pinned"] = arr;
    }
    if (outcome.Config is not null) field["config"] = outcome.Config;
    var values = outcome.Config is null ? new Dictionary<string, string>() : new Dictionary<string, string>(outcome.Values, StringComparer.Ordinal);
    if (values.Count > 0)
    {
      var vo = new JsonObject();
      foreach (var (k, v) in values) vo[k] = v;
      field["values"] = vo;
    }
    var carried = new HashSet<string>(
      outcome.Pinned.Select(flag => flag.Length > 2 ? flag[2..].Split('=')[0] : "").Concat(values.Keys),
      StringComparer.Ordinal);
    var driftObj = new JsonObject();
    foreach (var (k, v) in outcome.Drift)
    {
      if (!carried.Contains(k))
        driftObj[k] = new JsonObject { ["used"] = v.Used, ["suite"] = v.Suite };
    }
    if (driftObj.Count > 0) field["drift"] = driftObj;
    return field.Count == 0 ? null : field;
  }

  private static readonly HashSet<string> BinaryFileExtensions = new(StringComparer.Ordinal)
  {
    "avif", "gif", "gz", "ico", "jpeg", "jpg", "otf", "pdf", "png",
    "tgz", "ttf", "wasm", "webp", "woff", "woff2", "zip",
  };

  private static string? BinaryFileKind(string path, string content)
  {
    var ext = PosixPath.Extname(path);
    var bareExt = ext.Length > 1 ? ext[1..].ToLowerInvariant() : "";
    if (BinaryFileExtensions.Contains(bareExt)) return bareExt;
    var sample = JsSlice(content, 0, 512);
    if (sample.Contains('\0')) return "binary data";
    var replacements = 0;
    foreach (var ch in sample) if (ch == '\uFFFD') replacements++;
    return sample.Length > 0 && replacements >= 8 && (double)replacements / sample.Length >= 0.05
      ? "binary data"
      : null;
  }

  // ── buildTools(backend, config) ─────────────────────────────────────────────

  public static IReadOnlyList<AiTool> BuildTools(IExecutionBackend backend, ToolBuildConfig? config = null)
  {
    var include = config?.Include;
    var exclude = config?.Exclude;
    var pathGuards = config?.PathGuards ?? true;
    var symlinkGuards = config?.SymlinkGuards ?? false;
    var doRedact = config?.RedactSecrets ?? true;
    var blockDangerousCommands = config?.BlockDangerousCommands ?? false;
    var blockCommand = config?.BlockCommand;
    var execTimeoutMs = config?.ExecTimeoutMs ?? 120_000;
    var commandBudgetMs = config?.CommandBudgetMs;
    var waitBudgetMs = config?.WaitBudgetMs;
    var overCeilingGraceMs = config?.OverCeilingGraceMs ?? OverCeilingGraceMsDefault;
    var searchExcludedDirs = config?.SearchExcludedDirs;
    var outlineLargeHtml = config?.OutlineLargeHtml;
    var excludedTestTitles = config?.ExcludedTestTitles;
    var requiredSuiteEnv = config?.RequiredSuiteEnv;
    var suiteRunMs = config?.SuiteRunMs;
    var onAfterWrite = config?.OnAfterWrite;
    var prepareBackgroundScript = config?.PrepareBackgroundScript;
    var onFileDiff = config?.OnFileDiff;
    var onFileChange = config?.OnFileChange;

    var waitCeilingMs = waitBudgetMs is null
      ? Math.Max(5_000, (commandBudgetMs ?? 290_000) - 10_000)
      : Math.Max(5_000, waitBudgetMs.Value);

    var root = PosixPath.Resolve(backend.ProjectRoot);

    if (backend.HostFs && (!pathGuards || !symlinkGuards))
    {
      var offParts = new List<string>();
      if (!pathGuards) offParts.Add("`pathGuards`");
      if (!symlinkGuards) offParts.Add("`symlinkGuards`");
      var off = string.Join(" and ", offParts);
      Console.Error.WriteLine(
        $"[ai-tools] {off} disabled on a LOCAL-HOST backend (root {backend.ProjectRoot}) \u2014 " +
        "model-driven file operations can escape the workspace via `..` paths or symlinks " +
        "into the host filesystem. Contained agent runs should use the sandbox backend; " +
        "host runs should enable both guards.");
    }

    var rawExcludedDirs = searchExcludedDirs is { Count: > 0 } ? searchExcludedDirs : DefaultSearchExcludedDirs;
    var excludedDirs = rawExcludedDirs.Where(d => Regex.IsMatch(d, @"^[A-Za-z0-9._-]+$")).ToList();

    List<string> ExcludesFor(string p) =>
      Regex.IsMatch(p, @"(?:^|/)node_modules(?:/|$)")
        ? excludedDirs.Where(d => d != "dist").ToList()
        : excludedDirs;

    string GrepExcludeArgs(string p) =>
      string.Join(' ', ExcludesFor(p).Select(d => $"--exclude-dir={ShellQuote(d)}"));

    string FindPruneArgs(string p)
    {
      var dirs = ExcludesFor(p);
      if (dirs.Count == 0) return "";
      return $@"-mindepth 1 \( -type d \( {string.Join(" -o ", dirs.Select(d => $"-name {ShellQuote(d)}"))} \) -prune \) -o";
    }

    async Task<(string? SyntaxError, string? SameModuleNote)> SyntaxErrorAfterWriteAsync(string path, ExecRunResult? checkedResult = null)
    {
      var command = ParseCheckCommand(path);
      if (command is null) return (null, null);
      var result = checkedResult;
      if (result is null)
      {
        try
        {
          var lastSlash = path.LastIndexOf('/');
          var dir = lastSlash > 0 ? path[..lastSlash] : "/";
          result = await backend.RunAsync(command, new ExecRunOptions { Cwd = dir, Timeout = 15_000 });
        }
        catch { result = null; }
      }
      var problem = result is not null ? ParseCheckProblem(result) : null;
      var jsxInTs = problem is not null && path.EndsWith(".ts", StringComparison.Ordinal) && Regex.IsMatch(problem, @"Expected "">"" but found|JSX", RegexOptions.IgnoreCase)
        ? "\nThis looks like JSX in a `.ts` file: JSX only parses in a `.tsx` file \u2014 rename it (and its imports keep the `.js` extension)."
        : "";
      var sibling = result is not null ? SameModuleNote(path, result.Stdout) : null;
      return (
        problem is not null ? $"The file no longer parses after this change \u2014 fix it before anything else, every build and test fails until it does:\n{problem}{jsxInTs}" : null,
        sibling);
    }

    string ResolveLocal(string path, string use = "file")
    {
      if (pathGuards && IsOutsideRoot(path, root))
      {
        throw new ToolInputError(
          use == "cwd"
            ? $"`cwd` must be inside the workspace ({root}); {path} is outside it \u2014 leave `cwd` unset and start the command with `cd {path} && `."
            : $"{path} is outside the workspace ({root}). The file tools only reach files inside it \u2014 read or list anything else with exec_command (e.g. `cat {path}` or `ls {path}`).");
      }
      return pathGuards ? ResolvePath(path, root) : path;
    }

    string ResolveExecCwd(string requested, string? command)
    {
      if (pathGuards && IsOutsideRoot(requested, root) && command is not null && CommandStartsWithCdInto(command, requested, root))
        return root;
      return ResolveLocal(requested, "cwd");
    }

    async Task<string> ResolveWriteAsync(string path)
    {
      var resolved = ResolveLocal(path);
      var refusal = await InstalledPackageWriteRefusalAsync(
        resolved,
        ShellInstalledPackageProbe(async cmd => await backend.RunAsync(cmd, new ExecRunOptions { Timeout = 8000 })));
      if (refusal is not null) throw new ToolInputError(refusal);
      return resolved;
    }

    var windowedReads = new HashSet<string>(StringComparer.Ordinal);
    var wholeReturned = new Dictionary<string, string>(StringComparer.Ordinal);

    async Task<string?> CheckSymlinkAsync(string path, Func<Task<string>>? probe = null)
    {
      if (!symlinkGuards) return null;
      Exception? lastError = null;
      long lastElapsedMs = 0;
      var attempts = 0;
      while (true)
      {
        attempts++;
        var started = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        try
        {
          var stdout = probe is not null
            ? await probe()
            : (await backend.RunAsync($"readlink -f {ShellQuote(path)} 2>/dev/null || echo {ShellQuote(path)}", new ExecRunOptions { Timeout = 5000 })).Stdout;
          var realPath = stdout.Trim();
          if (realPath.Length > 0 && realPath != root && !realPath.StartsWith(root == "/" ? "/" : root + "/", StringComparison.Ordinal))
            return OutsideWorkspaceError;
          return null;
        }
        catch (Exception ex)
        {
          lastError = ex;
          lastElapsedMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() - started;
          var backoff = SandboxStillStarting(ex) ? SandboxStartingBackoffMs : [];
          int? wait = attempts - 1 < backoff.Length ? backoff[attempts - 1] : (attempts == 1 ? 300 : null);
          if (wait is null) break;
          await Task.Delay(wait.Value);
        }
      }
      var timedOut = lastError?.GetType().Name == "TimeoutException" || lastElapsedMs >= 4900;
      if (timedOut)
      {
        return
          "Unable to verify path safety: the sandbox did not answer the check within 5 s (it may be " +
          "restarting or out of memory), so the path was refused to stay safe. Retry in a moment; if " +
          "every file tool fails this way, the sandbox needs a restart.";
      }
      if (lastError is not null && SandboxStillStarting(lastError))
      {
        return
          "Unable to verify path safety: the sandbox is still starting (its command channel is not " +
          "attached yet), so the path was refused to stay safe. Retry in a few seconds \u2014 a freshly " +
          "created sandbox can take a moment to attach.";
      }
      return
        $"Unable to verify path safety: the sandbox's command channel failed ({lastError?.GetType().Name ?? "Error"}: {JsSlice(lastError?.Message ?? "", 0, 160)}), " +
        "so the path was refused to stay safe. Retry the call; if every file tool fails this way, the sandbox needs a restart.";
    }

    async Task<(string? Error, bool HasContent, string? Content)> ReadBeforeWriteAsync(string path)
    {
      var readForUpdate = backend.ReadFileForUpdateAsync;
      if (readForUpdate is null) return (await CheckSymlinkAsync(path), false, null);
      var hasContent = false;
      string? content = null;
      async Task<string> ProbeAsync()
      {
        var r = await readForUpdate(path, symlinkGuards ? root : null);
        hasContent = r.HasContent;
        content = r.Content;
        return r.RealPath;
      }
      if (symlinkGuards) return (await CheckSymlinkAsync(path, ProbeAsync), hasContent, content);
      try { await ProbeAsync(); } catch { }
      return (null, hasContent, content);
    }

    async Task<ReplaceFileAndCheckResult?> ReplaceInOneCallAsync(string path, string content, bool maskAllowed)
    {
      var replaceFn = backend.ReplaceFileAndCheckAsync;
      if (replaceFn is null || onAfterWrite is not null) return null;
      if (doRedact && !maskAllowed && AddedRedactionMask(content, "") is not null) return null;
      try
      {
        return await replaceFn(path, content, ParseCheckCommand(path), symlinkGuards ? root : null);
      }
      catch (Exception ex)
      {
        if (SandboxStillStarting(ex)) return null;
        throw;
      }
    }

    async Task<ExecRunResult?> WriteAndCheckAsync(string path, string content)
    {
      var command = ParseCheckCommand(path);
      var writeFn = backend.WriteFileAndCheckAsync;
      if (onAfterWrite is null && command is not null && writeFn is not null)
      {
        var result = await writeFn(path, content, command);
        if (result is not null) return result;
      }
      await backend.WriteFileAsync(path, content);
      return null;
    }

    string SanitizeOutput(string s)
    {
      var r = StripControlChars(s);
      if (doRedact) r = RedactSecrets(r);
      return r;
    }

    string SanitizeFileContent(string s, string path)
    {
      var r = StripControlChars(s);
      if (doRedact) r = IsEnvFilePath(path) ? RedactSecrets(r) : RedactSecretsInCode(r);
      return r;
    }

    async Task<string?> FinishedFailureCausesAsync(string output, FailureRunContext? run = null)
    {
      var excluded = excludedTestTitles?.Invoke() ?? [];
      var note = FailureCausesNote(output, excluded, run);
      if (note is null) return null;
      IReadOnlyList<RunEnvSetting> env = [];
      if (run is not null && requiredSuiteEnv is not null)
      {
        try { env = (await requiredSuiteEnv(run.Command, run.Cwd ?? root)) ?? []; }
        catch { }
      }
      if (run is not null && env.Count > 0)
      {
        note = FailureCausesNote(output, excluded, new FailureRunContext
        {
          Command = run.Command,
          Cwd = run.Cwd,
          Log = run.Log,
          Config = run.Config,
          Env = env,
        });
      }
      return note is null ? null : SanitizeOutput(note);
    }

    static void AddFinishedNotes(JsonObject target, IReadOnlyList<string?> notes, string? causes)
    {
      var present = notes.Where(n => !string.IsNullOrEmpty(n)).Cast<string>().ToList();
      if (present.Count == 0) return;
      var note = string.Join(' ', present);
      if (causes is not null && note.Length > ToolResultChars)
      {
        target["note"] = causes;
        target["executionNote"] = string.Join(' ', present.Where(p => p != causes));
      }
      else
      {
        target["note"] = note;
      }
    }

    static string RedactionMaskError(string path, string mask) =>
      $"Refused: the new content adds {mask}, which may be the tool output filter's placeholder " +
      $"rather than the original value. Use read_file ({path} itself, or the source of the value) " +
      "to recover the original. If the application intentionally defines this redaction literal, " +
      "retry with intentional_redaction_placeholder: true.";

    async Task<long?> ProbeFileSizeAsync(string path)
    {
      try
      {
        var result = await backend.RunAsync($"wc -c < {ShellQuote(path)}", new ExecRunOptions { Timeout = 10_000 });
        if (result.ExitCode != 0) return null;
        var m = Regex.Match(result.Stdout, @"(\d+)\s*$");
        return m.Success && long.TryParse(m.Groups[1].Value, NumberStyles.Integer, CultureInfo.InvariantCulture, out var bytes) ? bytes : null;
      }
      catch { return null; }
    }

    async Task<(string? Error, string Content, string? Note)> ClassifyEmptyReadAsync(string path, string tool)
    {
      var bytes = await ProbeFileSizeAsync(path);
      if (bytes == 0)
        return (null, "", $"{path} exists and is EMPTY (0 bytes) \u2014 that is the file's real content, not a failed read.");
      if (bytes is null)
      {
        return (
          $"{tool} obtained NO CONTENT for {path}, and could not confirm the file's size " +
          $"(the `wc -c {path}` probe failed), so this may be a FAILED read rather than an " +
          $"empty file. Do NOT write or edit {path} from memory or from the plan \u2014 that would " +
          $"overwrite a file you have never seen. Call read_file again, or run `cat {path}` " +
          "with exec_command, and only proceed once you actually have its contents.",
          "", null);
      }
      try
      {
        var retry = await backend.ReadFileAsync(path);
        if (!string.IsNullOrEmpty(retry))
          return (null, retry, $"The first read of {path} returned nothing; this content came from an immediate retry.");
      }
      catch { }
      return (
        $"{tool} obtained NO CONTENT for {path}, but the file is {bytes.Value} bytes on disk \u2014 the " +
        "read FAILED, this is not an empty file (a retry returned nothing either). Do NOT write " +
        $"or edit {path} from memory or from the plan \u2014 that would overwrite a file you have " +
        $"never seen. Call read_file again, or run `cat {path}` with exec_command, and only " +
        "proceed once you actually have its contents.",
        "", null);
    }

    static JsonObject ComputeDiffJson(string? oldContent, string newContent)
    {
      if (oldContent is null)
        return new JsonObject { ["type"] = "created", ["linesAdded"] = CountLines(newContent), ["linesRemoved"] = 0 };
      if (oldContent == newContent)
        return new JsonObject { ["type"] = "unchanged", ["linesAdded"] = 0, ["linesRemoved"] = 0 };
      var diff = DiffLineCount(oldContent.Split('\n'), newContent.Split('\n'));
      return new JsonObject { ["type"] = "modified", ["linesAdded"] = diff.Added, ["linesRemoved"] = diff.Removed };
    }

    async Task<JsonObject> ReadOneFileAsync(JsonNode? rawPath, JsonObject? windowObj, int? ceiling = null)
    {
      var maxChars = ceiling ?? MaxReadReturnChars;
      var argErr = PathArgError(rawPath, "read_file");
      if (argErr is not null) return new JsonObject { ["error"] = argErr };
      var path = ResolveLocal(rawPath!.GetValue<string>());
      var symlinkErr = await CheckSymlinkAsync(path);
      if (symlinkErr is not null) return new JsonObject { ["error"] = symlinkErr };
      var distNote = MoleculeDistReadNote(path);
      JsonObject Noted(JsonObject obj)
      {
        if (distNote is not null) obj["distNote"] = distNote;
        return obj;
      }
      try
      {
        var content = await backend.ReadFileAsync(path);
        if (string.IsNullOrEmpty(content))
        {
          var (err, verified, note) = await ClassifyEmptyReadAsync(path, "read_file");
          if (err is not null) return new JsonObject { ["error"] = err };
          var res = new JsonObject { ["path"] = path, ["content"] = SanitizeFileContent(verified, path) };
          if (verified.Length == 0) res["empty"] = true;
          if (note is not null) res["note"] = note;
          return Noted(res);
        }
        var binaryKind = BinaryFileKind(path, content);
        if (binaryKind is not null)
        {
          var bytes = await ProbeFileSizeAsync(path) ?? content.Length;
          return new JsonObject
          {
            ["error"] =
              $"{path} is a binary file ({binaryKind}, {Math.Max(1, (int)JsRound(bytes / 1024.0))} KB). " +
              "read_file returns text only \u2014 to look at a page use screenshot_preview; to inspect an " +
              "image you produced, measure it in a script and print the numbers (its size, pixel counts).",
          };
        }
        if (content.Length > MaxReadSize)
          return new JsonObject { ["error"] = $"File too large ({(int)JsRound(content.Length / 1024.0)}KB). Maximum is {MaxReadSize / 1024 / 1024}MB." };

        var reqOffset = windowObj?["offset"];
        var reqLimit = windowObj?["limit"];
        var requestedSlice = SliceLines(content, reqOffset, reqLimit);
        if (requestedSlice is null && content.Length > MaxHtmlInlineChars && outlineLargeHtml?.Invoke() == true)
        {
          var outline = HtmlOutline(content, path);
          if (outline is not null)
          {
            var totalLines = content.Split('\n').Length;
            return Noted(new JsonObject
            {
              ["path"] = path,
              ["content"] = SanitizeFileContent(outline, path),
              ["outline"] = true,
              ["bytes"] = content.Length,
              ["totalLines"] = totalLines,
              ["note"] =
                $"Outlined, not returned whole: a {(int)JsRound(content.Length / 1024.0)} KB HTML document is " +
                "its tags plus a lot of plumbing, and the tags are what matter. " +
                $"The whole file is ONE call \u2014 read_file {{path, offset: 1, limit: {totalLines}}} \u2014 " +
                "and any line range works the same way." +
                (Regex.IsMatch(content, @"<!--\s*mol:[a-z0-9-]+-(?:bridge|shim)")
                  ? " The `mol:*-bridge` scripts the IDE injects belong to the platform, not to the app: leave them as they are."
                  : ""),
            });
          }
        }
        object? effOffset = reqOffset;
        object? effLimit = reqLimit;
        if (requestedSlice is null && SerializedChars(content) > maxChars)
        {
          effOffset = 1;
          effLimit = LinesWithinSerialized(content, maxChars);
        }
        var pagedBefore = requestedSlice?.Truncated == true && windowedReads.Contains(path);
        if (requestedSlice?.Truncated == true) windowedReads.Add(path);
        var sentWhole = wholeReturned.TryGetValue(path, out var prevWhole) && prevWhole == content;
        if (requestedSlice?.Truncated == true && pagedBefore && !sentWhole && SerializedChars(content) <= Math.Min(SmallFileWholeChars, maxChars))
        {
          wholeReturned[path] = content;
          return Noted(new JsonObject
          {
            ["path"] = path,
            ["content"] = SanitizeFileContent(content, path),
            ["offset"] = 1,
            ["lines"] = requestedSlice.TotalLines,
            ["totalLines"] = requestedSlice.TotalLines,
            ["note"] = $"The whole file is returned ({(int)JsRound(content.Length / 1024.0)} KB, {requestedSlice.TotalLines} lines): a file this small fits in one call, so it is not paged.",
          });
        }
        var windowed = SliceLines(content, effOffset, effLimit);
        if (windowed is not null)
        {
          var res = new JsonObject
          {
            ["path"] = path,
            ["content"] = SanitizeFileContent(windowed.Text, path),
            ["offset"] = windowed.Offset,
            ["lines"] = windowed.Lines,
            ["totalLines"] = windowed.TotalLines,
          };
          if (windowed.Truncated)
          {
            res["truncated"] = true;
            res["note"] = sentWhole
              ? $"Lines {windowed.Offset}-{windowed.Offset + windowed.Lines - 1} of {windowed.TotalLines}; " +
                "the whole file, unchanged, was returned earlier in this conversation."
              : SerializedChars(content) <= MaxReadReturnChars
                ? $"Lines {windowed.Offset}-{windowed.Offset + windowed.Lines - 1} of " +
                  $"{windowed.TotalLines}. The whole file is {(int)JsRound(content.Length / 1024.0)} KB " +
                  "and fits in ONE call \u2014 read it again with no offset/limit instead of paging."
                : $"Lines {windowed.Offset}-{windowed.Offset + windowed.Lines - 1} of " +
                  $"{windowed.TotalLines}. Next window: offset {windowed.Offset + windowed.Lines}, " +
                  $"limit {windowed.Lines}.";
          }
          return Noted(res);
        }
        return Noted(new JsonObject { ["path"] = path, ["content"] = SanitizeFileContent(content, path) });
      }
      catch (Exception ex)
      {
        var rawMessage = ex.Message;
        var prefix = $"Failed to read {path}: ";
        var message = rawMessage.StartsWith(prefix, StringComparison.Ordinal) ? rawMessage[prefix.Length..] : rawMessage;
        if (DirectoryReadHint(message, path) is not null)
        {
          try
          {
            var entries = await backend.ReadDirAsync(path);
            var arr = new JsonArray();
            foreach (var entry in entries) arr.Add(new JsonObject { ["name"] = entry.Name, ["type"] = entry.Type });
            return new JsonObject
            {
              ["path"] = path,
              ["isDirectory"] = true,
              ["note"] = $"{path} is a directory, not a file \u2014 returning its contents. read_file a specific entry inside it to see that file's content.",
              ["entries"] = arr,
            };
          }
          catch { }
        }
        var molPkg = Regex.Match(path, @"node_modules/(@molecule/[^/]+)/");
        var notFound = Regex.IsMatch(message, @"No such file or directory|does not exist|ENOENT|Could not find file|Could not find a part of the path", RegexOptions.IgnoreCase);
        if (molPkg.Success && notFound)
          return new JsonObject { ["error"] = $"No such file: {path}. Read {molPkg.Groups[1].Value}'s documentation with read_molecule_doc(\"{molPkg.Groups[1].Value}\") instead of looking for it in node_modules." };
        if (notFound)
        {
          var lastSlash = path.LastIndexOf('/');
          var parent = lastSlash > 0 ? path[..lastSlash] : "/";
          string listing;
          try
          {
            var entries = await backend.ReadDirAsync(parent);
            var names = entries.Take(40).Select(e => e.Name + (e.Type == "directory" ? "/" : "")).ToList();
            listing = names.Count > 0
              ? $"The directory {parent} exists and contains: {string.Join(", ", names)}{(entries.Count > 40 ? ", \u2026" : "")}."
              : $"The directory {parent} exists but is EMPTY.";
          }
          catch { listing = $"The directory {parent} does not exist either."; }
          return new JsonObject { ["error"] = $"No such file: {path}. {listing} Read one of the real entries (or use find_files) \u2014 do not guess paths." };
        }
        return new JsonObject { ["error"] = DirectoryReadHint(message, path) ?? $"Failed to read {path}: {message}" };
      }
    }

    static JsonObject ListFilesResult(string path, IReadOnlyList<DirectoryEntry> entries)
    {
      var allEntries = new JsonArray();
      foreach (var entry in entries) allEntries.Add(new JsonObject { ["name"] = entry.Name, ["type"] = entry.Type });
      var listing = new JsonObject { ["path"] = path, ["entries"] = allEntries };
      var catalog = PackageCatalog(path);
      if (catalog is null && listing.ToJsonString(RelaxedJson).Length <= ToolResultChars) return listing;
      var head = new JsonArray();
      foreach (var entry in entries.Take(ListFilesHeadEntries))
        head.Add(new JsonObject { ["name"] = entry.Name, ["type"] = entry.Type });
      var cut = head.Count < entries.Count;
      var note = catalog == "molecule"
        ? $"{entries.Count} @molecule packages are installed here{(cut ? $"; this listing is cut to {head.Count} names" : "")}. {MoleculeCatalogPointer}."
        : catalog == "packages"
          ? $"This node_modules holds {entries.Count} entries{(cut ? $"; this listing is cut to {head.Count} names" : "")}. {MoleculeCatalogPointer}."
          : $"This directory holds {entries.Count} entries{(cut ? $"; this listing is cut to {head.Count}" : "")}. Narrow it with find_files (by path pattern) or search_files (by content), or list a subdirectory.";
      return new JsonObject { ["path"] = path, ["count"] = entries.Count, ["entries"] = head, ["note"] = note };
    }

    var toolImpls = new Dictionary<string, Func<JsonObject, Task<JsonNode?>>>(StringComparer.Ordinal)
    {
      ["list_files"] = async input =>
      {
        var rawPath = TryGetString(input["path"], out var ps) ? ps : "";
        var path = ResolveLocal(rawPath);
        var symlinkErr = await CheckSymlinkAsync(path);
        if (symlinkErr is not null) return new JsonObject { ["error"] = symlinkErr };
        try
        {
          var entries = await backend.ReadDirAsync(path);
          return ListFilesResult(path, entries);
        }
        catch (Exception ex)
        {
          var message = ex.Message;
          if (Regex.IsMatch(message, @"No such file or directory|cannot access|does not exist|ENOENT|Could not find", RegexOptions.IgnoreCase))
          {
            var lastSlash = path.LastIndexOf('/');
            var parent = lastSlash > 0 ? path[..lastSlash] : "/";
            try
            {
              var siblings = await backend.ReadDirAsync(parent);
              var listed = string.Join(", ", siblings.Take(40).Select(s => s.Name + (s.Type == "directory" ? "/" : "")));
              return new JsonObject
              {
                ["error"] = $"No such directory: {path}. {parent} contains: {(listed.Length > 0 ? listed : "(nothing)")}{(siblings.Count > 40 ? ", \u2026" : "")}.",
              };
            }
            catch
            {
              return new JsonObject { ["error"] = $"No such directory: {path} (and {parent} does not exist either)." };
            }
          }
          return new JsonObject { ["error"] = $"Failed to list {path}: {message}" };
        }
      },

      ["read_file"] = async input =>
      {
        var emptyErr = EmptyCallError(input, "read_file");
        if (emptyErr is not null) return new JsonObject { ["error"] = emptyErr };
        if (input["paths"] is JsonArray pathsArr)
        {
          var requested = pathsArr
            .Select(p => p is null ? "" : TryGetString(p, out var s) ? s : p.ToString())
            .Where(p => p.Length > 0)
            .ToList();
          if (requested.Count == 0)
          {
            return new JsonObject
            {
              ["error"] = "read_file got an empty \"paths\" array. Pass \"path\" for one file, or \"paths\" with at least one path for several.",
            };
          }
          var files = new List<JsonObject>();
          var notReturned = new List<(string Path, string Reason)>();
          var explicitWindow = input["offset"] is not null || input["limit"] is not null;
          void Missing(string requestedPath, string reason) => notReturned.Add((ResolveLocal(requestedPath), reason));
          for (var index = 0; index < requested.Count; index++)
          {
            var requestedPath = requested[index];
            if (index >= MaxBatchReadFiles) { Missing(requestedPath, "count"); continue; }
            var currentArr = new JsonArray(files.Select(f => (JsonNode)f.DeepClone()).ToArray());
            var room = MaxReadCallChars - currentArr.ToJsonString(RelaxedJson).Length - ReadResultEnvelopeChars;
            if (room <= 0) { Missing(requestedPath, "budget"); continue; }
            var one = await ReadOneFileAsync(JsonValue.Create(requestedPath), input, room);
            if (TryGetBool(one["truncated"], out var trunc) && trunc && !explicitWindow && files.Count > 0)
            {
              Missing(requestedPath, "budget");
              continue;
            }
            files.Add(one);
          }
          static string EntryError(string reason) => reason == "count"
            ? $"not returned: one read_file call returns at most {MaxBatchReadFiles} files. Read this file in its own read_file call."
            : $"not returned: this call goes in order and has reached the {(int)JsRound(MaxReadCallChars / 1024.0)} KB one read_file result carries. Read this file in its own read_file call.";
          JsonObject BuildBatch(List<JsonObject> returned)
          {
            var returnedChars = 0;
            var windowed = 0;
            foreach (var f in returned)
            {
              if (TryGetString(f["content"], out var c)) returnedChars += c.Length;
              if (TryGetBool(f["truncated"], out var tr) && tr) windowed++;
            }
            var size = $"{(int)JsRound(returnedChars / 1024.0)} KB of the {(int)JsRound(MaxReadCallChars / 1024.0)} KB one read_file result carries";
            var arr = new JsonArray();
            foreach (var f in returned) arr.Add(f.DeepClone());
            foreach (var (p, r) in notReturned) arr.Add(new JsonObject { ["path"] = p, ["error"] = EntryError(r) });
            var res = new JsonObject { ["files"] = arr };
            if (notReturned.Count > 0)
            {
              res["note"] =
                (windowed > 0
                  ? $"Returned {returned.Count} of {requested.Count} files ({size}); the {windowed} marked truncated is a first window \u2014 its own note names the next one. "
                  : $"Returned whole: {returned.Count} of {requested.Count} files ({size}). ") +
                $"Not returned \u2014 read these next, in this order, in further read_file calls: {string.Join(", ", notReturned.Select(n => n.Path))}.";
            }
            return res;
          }
          var result = BuildBatch(files);
          while (notReturned.Count > 0 && files.Count > 0 && result.ToJsonString(RelaxedJson).Length > MaxReadCallChars)
          {
            var last = files[^1];
            files.RemoveAt(files.Count - 1);
            var lastPath = TryGetString(last["path"], out var lp) ? lp : "";
            notReturned.Insert(0, (lastPath, "budget"));
            result = BuildBatch(files);
          }
          return result;
        }
        return await ReadOneFileAsync(input["path"], input);
      },

      ["write_file"] = async input =>
      {
        var emptyErr = EmptyCallError(input, "write_file");
        if (emptyErr is not null) return new JsonObject { ["error"] = emptyErr };
        var argErr = PathArgError(input["path"], "write_file");
        if (argErr is not null) return new JsonObject { ["error"] = argErr };
        var path = await ResolveWriteAsync(input["path"]!.GetValue<string>());
        if (!TryGetString(input["content"], out var content))
          throw new ToolInputError(MissingParamError(new NormalizableSchema { Name = "write_file", Parameters = AiToolSchemas.ToolSchemas["write_file"].Parameters }, input, ["content"]));
        if (content.Length > MaxWriteSize)
          return new JsonObject { ["error"] = $"Content too large ({(int)JsRound(content.Length / 1024.0)}KB). Maximum is {MaxWriteSize / 1024 / 1024}MB." };
        var maskAllowed = TryGetBool(input["intentional_redaction_placeholder"], out var mp) && mp;
        ReplaceFileAndCheckResult? oneCall;
        try { oneCall = await ReplaceInOneCallAsync(path, content, maskAllowed); }
        catch (Exception ex) { return new JsonObject { ["error"] = $"Failed to write {path}: {ex.Message}" }; }
        if (oneCall?.Refused == true) return new JsonObject { ["error"] = OutsideWorkspaceError };
        var before = oneCall is not null ? (Error: (string?)null, HasContent: false, Content: (string?)null) : await ReadBeforeWriteAsync(path);
        if (before.Error is not null) return new JsonObject { ["error"] = before.Error };
        try
        {
          string? oldContent = null;
          if (oneCall is not null) oldContent = oneCall.OldContent;
          else
          {
            try { oldContent = before.HasContent ? before.Content : await backend.ReadFileAsync(path); }
            catch { }
          }
          if (oneCall is null && doRedact && !maskAllowed)
          {
            var mask = AddedRedactionMask(content, oldContent ?? "");
            if (mask is not null) return new JsonObject { ["error"] = RedactionMaskError(path, mask) };
          }
          onFileDiff?.Invoke(new FileDiffEvent(path, oldContent, content));
          var checkedResult = oneCall is not null ? oneCall.Check : await WriteAndCheckAsync(path, content);
          if (onAfterWrite is not null) { try { await onAfterWrite(path); } catch { } }
          var finalContent = content;
          if (onAfterWrite is not null)
          {
            try { finalContent = await backend.ReadFileAsync(path); } catch { finalContent = content; }
          }
          var diff = ComputeDiffJson(oldContent, finalContent);
          onFileChange?.Invoke(new FileChangeEvent(oldContent is null ? "created" : "modified", path));
          var echo = RenderSmallFile(finalContent);
          var (syntaxError, sameModNote) = await SyntaxErrorAfterWriteAsync(path, checkedResult);
          var res = new JsonObject
          {
            ["path"] = path,
            ["ok"] = true,
            ["diff"] = diff,
            ["totalLines"] = CountLines(finalContent),
          };
          if (echo is not null) res["excerpt"] = SanitizeFileContent(echo, path);
          if (syntaxError is not null) res["syntaxError"] = syntaxError;
          if (sameModNote is not null) res["sameModuleNote"] = sameModNote;
          return res;
        }
        catch (Exception ex)
        {
          return new JsonObject { ["error"] = $"Failed to write {path}: {ex.Message}" };
        }
      },

      ["edit_file"] = async input =>
      {
        var emptyErr = EmptyCallError(input, "edit_file");
        if (emptyErr is not null) return new JsonObject { ["error"] = emptyErr };
        var argErr = PathArgError(input["path"], "edit_file");
        if (argErr is not null) return new JsonObject { ["error"] = argErr };
        var hasBatch = input["replacements"] is JsonArray batchCheck && batchCheck.Count > 0;
        var hasTopLevelEdit = input["old_string"] is not null || input["new_string"] is not null;
        if (hasBatch && hasTopLevelEdit)
        {
          var head = TryGetString(input["old_string"], out var os) ? JsSlice(os.Split('\n')[0].Trim(), 0, 80) : "";
          return new JsonObject
          {
            ["error"] =
              "Nothing changed: edit_file received both edit formats" +
              (head.Length > 0 ? $" (the top-level edit starts \"{head}\")" : "") +
              ". Put EVERY edit, including the top-level old_string/new_string pair, in replacements, in the intended order \u2014 or send only the top-level pair with no replacements array. Never mix the two.",
          };
        }
        var path = await ResolveWriteAsync(input["path"]!.GetValue<string>());
        var replacements = new List<(JsonNode? OldNode, JsonNode? NewNode, bool ReplaceAll)>();
        if (input["replacements"] is JsonArray repsArr && repsArr.Count > 0)
        {
          foreach (var item in repsArr)
          {
            var ro = item as JsonObject;
            var ra = (TryGetBool(ro?["replace_all"], out var b1) && b1) || (TryGetBool(ro?["replaceAll"], out var b2) && b2);
            replacements.Add((ro?["old_string"], ro?["new_string"], ra));
          }
        }
        else if (TryGetString(input["old_string"], out _) && TryGetString(input["new_string"], out _))
        {
          var ra = TryGetBool(input["replace_all"], out var b1) && b1;
          replacements.Add((input["old_string"], input["new_string"], ra));
        }
        if (replacements.Count == 0)
          return new JsonObject { ["error"] = "No replacements provided. Use { replacements: [{ old_string, new_string }] } or { old_string, new_string }." };
        var before = await ReadBeforeWriteAsync(path);
        if (before.Error is not null) return new JsonObject { ["error"] = before.Error };
        try
        {
          var content = before.HasContent && before.Content is not null ? before.Content : await backend.ReadFileAsync(path);
          if (string.IsNullOrEmpty(content))
          {
            var (err, verified, _) = await ClassifyEmptyReadAsync(path, "edit_file");
            if (err is not null) return new JsonObject { ["error"] = err };
            content = verified;
          }
          var oldContent = content;
          var alreadyApplied = 0;
          var skipped = new List<(int Position, string Shape)>();
          var failures = new List<(int Index, string Start, string Message)>();
          static string StartOf(string text) => JsSlice(text.Split('\n')[0].Trim(), 0, 80);
          var spans = new List<CharSpan>();
          static string? BoundaryOnly(string oldText, string newText)
          {
            var oldBody = Regex.Replace(oldText, @"\r?\n$", "");
            if (newText.Length > 0 && oldBody != oldText && newText == oldBody) return "removed";
            if (!oldText.EndsWith('\n') && newText == $"{oldText}\n") return "added";
            return null;
          }
          static string JsonTypeOf(JsonNode? n) => n switch
          {
            null => "undefined",
            JsonValue v when v.TryGetValue<string>(out _) => "string",
            JsonValue v when v.TryGetValue<bool>(out _) => "boolean",
            JsonValue v when v.TryGetValue<double>(out _) => "number",
            _ => "object",
          };
          var maskAllowed = TryGetBool(input["intentional_redaction_placeholder"], out var mp) && mp;
          for (var index = 0; index < replacements.Count; index++)
          {
            var (oldNode, newNode, replaceAll) = replacements[index];
            var hasOldStr = TryGetString(oldNode, out var oldString);
            var hasNewStr = TryGetString(newNode, out var newString);
            if (!hasOldStr || oldString.Length == 0 || !hasNewStr)
            {
              failures.Add((
                index + 1,
                hasOldStr ? StartOf(oldString) : "",
                $"each replacement needs a non-empty string old_string and a string new_string (got old_string: {(hasOldStr && oldString.Length == 0 ? "empty" : JsonTypeOf(oldNode))}, new_string: {JsonTypeOf(newNode)}). To delete text, pass new_string: \"\"."));
              continue;
            }
            if (doRedact && !maskAllowed)
            {
              var mask = AddedRedactionMask(newString, oldString);
              if (mask is not null)
              {
                failures.Add((index + 1, StartOf(oldString), RedactionMaskError(path, mask)));
                continue;
              }
            }
            var count = content.Split(oldString).Length - 1;
            if (count == 0 && newString != oldString && newString.Trim().Length >= 20 && content.Split(newString).Length - 1 == 1)
            {
              alreadyApplied++;
              continue;
            }
            if (count == 0)
            {
              if (oldString.Contains("\\n", StringComparison.Ordinal))
              {
                failures.Add((index + 1, StartOf(oldString), $"old_string not found in {path} (hint: old_string contains literal \"\\n\" \u2014 use actual newlines in JSON strings, not escaped \\n)"));
                continue;
              }
              var fuzzy = WhitespaceTolerantReplace(content, oldString, newString);
              if (fuzzy is not null)
              {
                spans = AddChangeSpan(spans, content, fuzzy);
                content = fuzzy;
                continue;
              }
              static string NormWs(string s) => Regex.Replace(s, @"\s+", " ").Trim();
              var normOld = NormWs(oldString);
              if (normOld.Length > 0 && NormWs(content).Contains(normOld, StringComparison.Ordinal))
              {
                failures.Add((index + 1, StartOf(oldString), $"old_string not found in {path} \u2014 a match exists but whitespace/indentation differs and is not unique enough to apply automatically. Re-read the file and copy the exact text (tabs vs spaces, trailing spaces, blank lines must match), or include more surrounding context."));
                continue;
              }
              var fileLines = content.Split('\n');
              string ShowSnippet(int idx)
              {
                var start = Math.Max(0, idx - 3);
                var end = Math.Min(fileLines.Length, idx + 8);
                var snippet = string.Join('\n', Enumerable.Range(start, end - start).Select(i => $"{i + 1}: {fileLines[i]}"));
                return $"old_string not found in {path}. The file's ACTUAL content near your target (copy the exact text from here):\n{snippet}";
              }
              var importMatch = Regex.Match(oldString, @"^(?:\s*import\b[^;]*?\bfrom\s+(['""])([^'""]+)\1;?)+\s*$");
              if (importMatch.Success)
              {
                var imported = importMatch.Groups[2].Value;
                var atIdx = Array.FindIndex(fileLines, l => l.Contains($"'{imported}'", StringComparison.Ordinal) || l.Contains($"\"{imported}\"", StringComparison.Ordinal));
                if (atIdx >= 0)
                {
                  var start = atIdx;
                  while (start > 0 && !Regex.IsMatch(fileLines[start], @"^\s*import\b")) start--;
                  var block = string.Join('\n', Enumerable.Range(start, atIdx + 1 - start).Select(i => $"{i + 1}: {fileLines[i]}"));
                  failures.Add((index + 1, StartOf(oldString),
                    $"old_string not found in {path}: it is an import block, and the linter's import sort decides its order, so do not rebuild it. The file's import from '{imported}' reads:\n{block}\nEdit one line of it, or add your import as a new line and let the linter sort it."));
                  continue;
                }
              }
              var distinctiveLines = oldString.Split('\n').Select(l => l.Trim()).Where(l => l.Length >= 8).Distinct(StringComparer.Ordinal).OrderByDescending(l => l.Length).ToList();
              var oldLines = oldString.Split('\n');
              static string Visible(string l) => l.Replace(" ", "\u00b7").Replace("\t", "\u21e5");
              string ShowDivergence(int baseIdx, int k)
              {
                var expected = oldLines[k];
                var actual = baseIdx + k < fileLines.Length ? fileLines[baseIdx + k] : "(end of file)";
                var wsOnly = Regex.Replace(expected, @"\s", "") == Regex.Replace(actual, @"\s", "");
                var col = 0;
                while (col < expected.Length && col < actual.Length && expected[col] == actual[col]) col++;
                var howFar = wsOnly ? " (whitespace only \u2014 \u00b7 is a space, \u21e5 a tab)" : col > 0 ? $" (first character difference at column {col + 1})" : "";
                var start = Math.Max(0, baseIdx + k - 2);
                var end = Math.Min(fileLines.Length, baseIdx + k + 6);
                var snippet = string.Join('\n', Enumerable.Range(start, end - start).Select(i => $"{i + 1}: {fileLines[i]}"));
                return
                  $"old_string not found in {path} \u2014 it matches the file through line {baseIdx + k}, then diverges at your line {k + 1} of {oldLines.Length}{howFar}.\n" +
                  $"Your old_string line {k + 1}: {(wsOnly ? Visible(expected) : expected)}\n" +
                  $"The file's line {baseIdx + k + 1}: {(wsOnly ? Visible(actual) : actual)}\n" +
                  $"The file's ACTUAL content near your target (copy the exact text from here):\n{snippet}";
              }
              (int Base, int K)? best = null;
              int? firstUniqueHit = null;
              foreach (var anchor in distinctiveLines)
              {
                var hits = new List<int>();
                for (var i = 0; i < fileLines.Length; i++) if (fileLines[i].Contains(anchor, StringComparison.Ordinal)) hits.Add(i);
                if (hits.Count != 1) continue;
                firstUniqueHit ??= hits[0];
                var anchorIdx = Array.FindIndex(oldLines, l => l.Trim() == anchor);
                var baseIdx = hits[0] - anchorIdx;
                if (baseIdx < 0) continue;
                var k = 0;
                while (k < oldLines.Length && baseIdx + k < fileLines.Length && fileLines[baseIdx + k] == oldLines[k]) k++;
                if (k > 0 && k < oldLines.Length && (best is null || k > best.Value.K)) best = (baseIdx, k);
              }
              if (best is not null) { failures.Add((index + 1, StartOf(oldString), ShowDivergence(best.Value.Base, best.Value.K))); continue; }
              if (firstUniqueHit is not null) { failures.Add((index + 1, StartOf(oldString), ShowSnippet(firstUniqueHit.Value))); continue; }
              var firstLine = oldString.Split('\n').FirstOrDefault(l => l.Trim().Length > 0)?.Trim();
              if (!string.IsNullOrEmpty(firstLine))
              {
                var idx = Array.FindIndex(fileLines, l => l.Contains(firstLine, StringComparison.Ordinal));
                if (idx >= 0) { failures.Add((index + 1, StartOf(oldString), ShowSnippet(idx))); continue; }
              }
              var anchorsPresent = distinctiveLines.Any(a => fileLines.Any(l => l.Contains(a, StringComparison.Ordinal)));
              failures.Add((index + 1, StartOf(oldString), !anchorsPresent
                ? $"old_string not found in {path} \u2014 and NONE of its lines appear anywhere in that file, so this is not a whitespace problem. Either the edit was already applied, or this is the wrong file. read_file it and look before trying again; do not retry the same old_string."
                : $"old_string not found in {path}. Parts of it ARE in the file but no single line is distinctive enough to locate the target. read_file the region you mean and copy old_string verbatim from what it returns \u2014 including indentation \u2014 or include more surrounding context to make it unique."));
              continue;
            }
            if (count > 1 && replaceAll)
            {
              var replaced = content.Replace(oldString, newString, StringComparison.Ordinal);
              spans = AddChangeSpan(spans, content, replaced);
              content = replaced;
              continue;
            }
            if (count > 1)
            {
              var lines = new List<int>();
              for (var atPos = content.IndexOf(oldString, StringComparison.Ordinal); atPos >= 0 && lines.Count < 10; atPos = content.IndexOf(oldString, atPos + 1, StringComparison.Ordinal))
                lines.Add(content[..atPos].Split('\n').Length);
              failures.Add((index + 1, StartOf(oldString), $"old_string found {count} times in {path} (starting at lines {string.Join(", ", lines)}{(count > lines.Count ? ", \u2026" : "")}) \u2014 must be unique. Include more surrounding context from the one you mean, or set replace_all: true on this replacement to change every occurrence."));
              continue;
            }
            var at = content.IndexOf(oldString, StringComparison.Ordinal);
            var boundary = BoundaryOnly(oldString, newString);
            var afterPos = at + oldString.Length;
            if (boundary is not null && afterPos < content.Length && content[afterPos] != '\n')
            {
              skipped.Add((index + 1, boundary));
              continue;
            }
            var spliced = content[..at] + newString + content[afterPos..];
            spans = AddChangeSpan(spans, content, spliced);
            content = spliced;
          }

          if (failures.Count > 0)
            return new JsonObject { ["error"] = BatchFailureError(path, replacements.Count, failures) };

          var skippedNote = skipped.Count == 0
            ? null
            : string.Join('\n', skipped.Select(s => s.Shape == "removed"
              ? $"replacement {s.Position} was skipped, nothing was changed for it: its new_string is its old_string minus the trailing newline, so the only thing it changes is the line break between that text and the line after it \u2014 applying it would run the two lines together. To join two lines on purpose, include the next line in old_string."
              : $"replacement {s.Position} was skipped, nothing was changed for it: its new_string is its old_string plus a trailing newline, so the only thing it changes is the line break after that text \u2014 applying it would move the rest of that line down. To split a line on purpose, include the text that follows it in old_string."));

          var alreadyNote = alreadyApplied > 0
            ? $"{alreadyApplied} of these edits {(alreadyApplied == 1 ? "was" : "were")} already in the file (its new_string is there and its old_string is not) \u2014 nothing to do for {(alreadyApplied == 1 ? "it" : "them")}."
            : null;
          if (content == oldContent)
          {
            var identical = replacements.Count(r => TryGetString(r.OldNode, out var o) && TryGetString(r.NewNode, out var n) && o == n);
            var note = alreadyNote ?? (identical > 0
              ? $"Nothing changed: {(identical == 1 ? "the replacement\u2019s new_string is" : $"{identical} replacements\u2019 new_string are")} identical to old_string, so the file is exactly as it was. Write the text you want in new_string."
              : "Nothing changed: the file is exactly as it was.");
            var res = new JsonObject
            {
              ["path"] = path,
              ["ok"] = true,
              ["replacementsApplied"] = 0,
              ["alreadyApplied"] = alreadyApplied,
              ["note"] = skippedNote ?? note,
            };
            if (skippedNote is not null) res["skippedNote"] = skippedNote;
            return res;
          }

          onFileDiff?.Invoke(new FileDiffEvent(path, oldContent, content));
          var checkedResult = await WriteAndCheckAsync(path, content);
          if (onAfterWrite is not null) { try { await onAfterWrite(path); } catch { } }
          onFileChange?.Invoke(new FileChangeEvent("modified", path));

          var finalContent = content;
          if (onAfterWrite is not null)
          {
            try
            {
              var reread = await backend.ReadFileAsync(path);
              if (!string.IsNullOrEmpty(reread) && reread != content)
              {
                finalContent = reread;
                var whole = ChangedSpan(oldContent, reread);
                spans = whole is not null ? [whole] : [];
              }
            }
            catch { }
          }
          var excerpt = RenderEditExcerpt(finalContent, spans);
          var refusedSet = new HashSet<int>(skipped.Select(s => s.Position));
          var dropped = replacements
            .Select((r, i) => (OldStr: TryGetString(r.OldNode, out var o) ? o : "", NewStr: TryGetString(r.NewNode, out var n) ? n : "", Position: i + 1))
            .Where(r => !refusedSet.Contains(r.Position) && r.OldStr.EndsWith('\n') && r.NewStr.Length > 0 && !r.NewStr.EndsWith('\n'))
            .ToList();
          var (syntaxError, sameModNote) = await SyntaxErrorAfterWriteAsync(path, checkedResult);
          var which = dropped.Count == 1
            ? $"replacement {dropped[0].Position}"
            : $"replacements {string.Join(", ", dropped.Select(r => r.Position))}";
          var located = dropped.Select(r => FusedLine(finalContent, r.NewStr)).Where(l => l is not null).Cast<FusedLineInfo>().ToList();
          var fused = located.Take(3).ToList();
          var fusedOmitted = located.Count - fused.Count;
          var shownFused = string.Join('\n', fused.Select(l => $"  {l.Line}: {(l.Text.Length > 200 ? $"{l.Text[..200]}\u2026" : l.Text)}"));
          var fusedNote = syntaxError is not null && located.Count > 0
            ? "A replacement removed a line break. Check whether the join was intended; the " +
              "parser diagnostic below may have another cause.\n" +
              $"Joined by {which}:\n" +
              shownFused +
              (fusedOmitted > 0 ? $"\n  ({fusedOmitted} more joined line(s) \u2014 read_file {path})" : "") +
              $"\n{syntaxError}"
            : null;

          var outObj = new JsonObject
          {
            ["path"] = path,
            ["ok"] = true,
            ["replacementsApplied"] = replacements.Count - alreadyApplied - skipped.Count,
          };
          if (fusedNote is not null)
          {
            outObj["syntaxError"] = fusedNote;
          }
          else
          {
            if (dropped.Count > 0 && located.Count > 0)
            {
              outObj["newlineNote"] = $"{(dropped.Count == 1 ? "A replacement" : $"{dropped.Count} replacements")} removed the line break after the replaced text (old_string ended with a newline, new_string does not), so the next line now continues on the same line. Check the excerpt; add the newline back if that was not intended.";
            }
            if (syntaxError is not null) outObj["syntaxError"] = syntaxError;
          }
          if (sameModNote is not null) outObj["sameModuleNote"] = sameModNote;
          if (skippedNote is not null) outObj["skippedNote"] = skippedNote;
          if (alreadyApplied > 0)
          {
            outObj["alreadyApplied"] = alreadyApplied;
            outObj["note"] = alreadyNote;
          }
          outObj["totalLines"] = CountLines(finalContent);
          if (excerpt.Length > 0) outObj["excerpt"] = SanitizeFileContent(excerpt, path);
          return outObj;
        }
        catch (Exception ex)
        {
          return new JsonObject { ["error"] = $"Failed to edit {path}: {ex.Message}" };
        }
      },

      ["search_files"] = async input =>
      {
        if (!TryGetString(input["pattern"], out var pattern))
          throw new ToolInputError(MissingParamError(new NormalizableSchema { Name = "search_files", Parameters = AiToolSchemas.ToolSchemas["search_files"].Parameters }, input, ["pattern"]));
        var path = ResolveLocal(TryGetString(input["path"], out var ps) ? ps : "");
        var includeArg = TryGetString(input["include"], out var inc) && inc.Length > 0 ? inc : null;
        var ctxNode = input["contextLines"] ?? input["context"];
        var contextLines = ctxNode is not null && TryAsJsNumber(ctxNode, out var rawCtx)
          ? Math.Clamp((int)Math.Truncate(rawCtx), 0, MaxSearchContextLines)
          : 0;
        var includes = includeArg is not null ? ExpandBraceGlob(includeArg) : [];
        if (includes is null) return new JsonObject { ["error"] = IncludeGlobError };
        var symlinkErr = await CheckSymlinkAsync(path);
        if (symlinkErr is not null) return new JsonObject { ["error"] = symlinkErr };
        try
        {
          var globArg = includes.Count > 0 ? string.Join(' ', includes.Select(p => $"--include={ShellQuote(p)}")) : "";
          var contextArg = contextLines > 0 ? $"-C {contextLines}" : "";
          var grepArgs = $"-rnH {globArg} {contextArg} {GrepExcludeArgs(path)} --max-count={MaxSearchResults} -- {ShellQuote(pattern)} {ShellQuote(path)}";
          var result = await backend.RunAsync(
            $"{{ grep -E {grepArgs}; s=$?; if [ \"$s\" -eq 2 ]; then grep -F {grepArgs}; fi; }} 2>/dev/null || true",
            new ExecRunOptions { Timeout = SearchTimeoutMs });
          var output = StripControlChars(result.Stdout.Trim());
          if (output.Length == 0)
            return new JsonObject { ["pattern"] = pattern, ["path"] = path, ["matches"] = new JsonArray() };
          var cap = contextLines > 0 ? MaxSearchResults * (contextLines * 2 + 2) : MaxSearchResults;
          var matches = new JsonArray();
          foreach (var line in output.Split('\n').Take(cap))
          {
            if (line == "--") continue;
            var hit = Regex.Match(line, @"^(.+?):(\d+):(.*)$");
            if (hit.Success)
            {
              var mo = new JsonObject
              {
                ["file"] = hit.Groups[1].Value,
                ["line"] = int.Parse(hit.Groups[2].Value, CultureInfo.InvariantCulture),
                ["content"] = SanitizeFileContent(hit.Groups[3].Value, hit.Groups[1].Value),
              };
              if (contextLines > 0) mo["match"] = true;
              matches.Add(mo);
              continue;
            }
            if (contextLines > 0)
            {
              var ctx = Regex.Match(line, @"^(.+?)-(\d+)-(.*)$");
              if (ctx.Success)
              {
                matches.Add(new JsonObject
                {
                  ["file"] = ctx.Groups[1].Value,
                  ["line"] = int.Parse(ctx.Groups[2].Value, CultureInfo.InvariantCulture),
                  ["content"] = SanitizeFileContent(ctx.Groups[3].Value, ctx.Groups[1].Value),
                  ["match"] = false,
                });
                continue;
              }
            }
            matches.Add(new JsonObject { ["file"] = "", ["line"] = 0, ["content"] = SanitizeFileContent(line, "") });
          }
          return new JsonObject { ["pattern"] = pattern, ["path"] = path, ["matches"] = matches };
        }
        catch (Exception ex)
        {
          if (IsCommandTimeout(ex))
          {
            return new JsonObject
            {
              ["error"] = SearchTimeoutError(
                "search_files", path, pattern, SearchTimeoutMs / 1000.0,
                "Give `path` the subdirectory you mean and narrow with `include` (e.g. \"*.ts\"), or use find_files with the directory in the pattern."),
            };
          }
          return new JsonObject { ["error"] = $"Search failed: {ex.Message}" };
        }
      },

      ["find_files"] = async input =>
      {
        var hasPattern = TryGetString(input["pattern"], out var pattern);
        var path = ResolveLocal(TryGetString(input["path"], out var ps) ? ps : "");
        if (!hasPattern || string.IsNullOrWhiteSpace(pattern))
          return new JsonObject { ["error"] = "find_files requires a non-empty \"pattern\" argument (a filename or glob, e.g. \"*.tsx\" or \"index.ts\")." };
        var patterns = ExpandBraceGlob(pattern);
        if (patterns is null) return new JsonObject { ["error"] = FindPatternError };
        var symlinkErr = await CheckSymlinkAsync(path);
        if (symlinkErr is not null) return new JsonObject { ["error"] = symlinkErr };
        var prefixes = patterns.Select(p => LiteralDirPrefix(p, path)).ToList();
        var prefixDir = prefixes.All(p => p == prefixes[0]) ? prefixes[0] : null;
        var findRoot = path;
        var findArgs = FindArgsForPatterns(patterns);
        string? missingPrefix = null;
        try
        {
          if (prefixDir is not null)
          {
            var candidate = $"{path.TrimEnd('/')}/{prefixDir}";
            var probe = await backend.RunAsync($"test -d {ShellQuote(candidate)}", new ExecRunOptions { Timeout = SearchTimeoutMs });
            if (probe.ExitCode == 0)
            {
              findRoot = candidate;
              findArgs = JoinFindArgs(patterns.Select(p => FindPathArgs(Regex.Replace(p, @"^(?:\.?/)+", "")[(prefixDir.Length + 1)..])).ToList());
            }
            else
            {
              missingPrefix = $"\"{candidate}\" does not exist; searched all of {path}.";
            }
          }
          var result = await backend.RunAsync(
            $"find {ShellQuote(findRoot)} {FindPruneArgs(findRoot)} {findArgs} -print 2>/dev/null | head -{MaxFindResults}",
            new ExecRunOptions { Timeout = SearchTimeoutMs });
          var filesList = result.Stdout.Trim().Split('\n').Where(f => f.Length > 0).ToList();
          var filesArr = new JsonArray();
          foreach (var f in filesList) filesArr.Add(f);
          string? missNote = filesList.Count == 0 && pattern.Contains('/')
            ? $"\"{pattern}\" contains a \"/\", so it was matched against each file's PATH below {path} (a leading \"*/\" is implicit), not against the file name \u2014 no path matched it. list_files shows the real entries."
            : null;
          var notes = new[] { missingPrefix, missNote }.Where(n => !string.IsNullOrEmpty(n)).ToList();
          var outObj = new JsonObject { ["pattern"] = pattern, ["path"] = path, ["files"] = filesArr };
          if (notes.Count > 0) outObj["note"] = string.Join(' ', notes);
          return outObj;
        }
        catch (Exception ex)
        {
          if (IsCommandTimeout(ex))
          {
            return new JsonObject
            {
              ["error"] = SearchTimeoutError(
                "find_files",
                findRoot == path ? path : $"{findRoot} (under {path})",
                pattern,
                SearchTimeoutMs / 1000.0,
                $"Give `path` the directory you mean (a package's own folder rather than all of {path}) or use list_files on it, and keep the pattern narrow."),
            };
          }
          return new JsonObject { ["error"] = $"Find failed: {ex.Message}" };
        }
      },

      ["create_directory"] = async input =>
      {
        if (!TryGetString(input["path"], out var rawPath))
          throw new ToolInputError(MissingParamError(new NormalizableSchema { Name = "create_directory", Parameters = AiToolSchemas.ToolSchemas["create_directory"].Parameters }, input, ["path"]));
        var path = await ResolveWriteAsync(rawPath);
        var lastSlash = path.LastIndexOf('/');
        var parentPath = lastSlash > 0 ? path[..lastSlash] : root;
        var symlinkErr = await CheckSymlinkAsync(parentPath);
        if (symlinkErr is not null) return new JsonObject { ["error"] = symlinkErr };
        try
        {
          await backend.RunAsync($"mkdir -p {ShellQuote(path)}");
          onFileChange?.Invoke(new FileChangeEvent("created", path));
          return new JsonObject { ["path"] = path, ["ok"] = true };
        }
        catch (Exception ex)
        {
          return new JsonObject { ["error"] = $"Failed to create directory {path}: {ex.Message}" };
        }
      },

      ["rename_file"] = async input =>
      {
        if (!TryGetString(input["old_path"], out var rawOld) || !TryGetString(input["new_path"], out var rawNew))
          throw new ToolInputError(MissingParamError(new NormalizableSchema { Name = "rename_file", Parameters = AiToolSchemas.ToolSchemas["rename_file"].Parameters }, input, ["old_path", "new_path"]));
        var oldPath = await ResolveWriteAsync(rawOld);
        var newPath = await ResolveWriteAsync(rawNew);
        var oldSymlinkErr = await CheckSymlinkAsync(oldPath);
        if (oldSymlinkErr is not null) return new JsonObject { ["error"] = oldSymlinkErr };
        var lastSlash = newPath.LastIndexOf('/');
        var newParent = lastSlash > 0 ? newPath[..lastSlash] : root;
        var newSymlinkErr = await CheckSymlinkAsync(newParent);
        if (newSymlinkErr is not null) return new JsonObject { ["error"] = newSymlinkErr };
        try
        {
          var mkdirTarget = lastSlash >= 0 ? newPath[..lastSlash] : "";
          await backend.RunAsync($"mkdir -p {ShellQuote(mkdirTarget)}");
          await backend.RunAsync($"mv {ShellQuote(oldPath)} {ShellQuote(newPath)}");
          if (onFileChange is not null)
          {
            onFileChange(new FileChangeEvent("deleted", oldPath));
            onFileChange(new FileChangeEvent("created", newPath));
          }
          return new JsonObject { ["old_path"] = oldPath, ["new_path"] = newPath, ["ok"] = true };
        }
        catch (Exception ex)
        {
          return new JsonObject { ["error"] = $"Failed to rename {oldPath}: {ex.Message}" };
        }
      },

      ["delete_file"] = async input =>
      {
        if (!TryGetString(input["path"], out var rawPath))
          throw new ToolInputError(MissingParamError(new NormalizableSchema { Name = "delete_file", Parameters = AiToolSchemas.ToolSchemas["delete_file"].Parameters }, input, ["path"]));
        var path = await ResolveWriteAsync(rawPath);
        var symlinkErr = await CheckSymlinkAsync(path);
        if (symlinkErr is not null) return new JsonObject { ["error"] = symlinkErr };
        try
        {
          await backend.DeleteFileAsync(path);
          onFileChange?.Invoke(new FileChangeEvent("deleted", path));
          return new JsonObject { ["path"] = path, ["ok"] = true };
        }
        catch (Exception ex)
        {
          return new JsonObject { ["error"] = $"Failed to delete {path}: {ex.Message}" };
        }
      },

      ["exec_command"] = async input =>
      {
        var hasCommand = TryGetString(input["command"], out var rawCommand);
        var cwd = TryGetString(input["cwd"], out var cwdStr) && cwdStr.Length > 0
          ? ResolveExecCwd(cwdStr, hasCommand ? rawCommand : null)
          : root;
        if (!hasCommand || string.IsNullOrWhiteSpace(rawCommand))
        {
          return new JsonObject
          {
            ["error"] = MissingParamError(
              new NormalizableSchema { Name = "exec_command", Parameters = AiToolSchemas.ToolSchemas["exec_command"].Parameters },
              input, ["command"]),
          };
        }
        if (blockDangerousCommands)
        {
          var blocked = CheckBlockedCommand(rawCommand);
          if (blocked is not null) return new JsonObject { ["error"] = blocked };
        }
        if (blockCommand is not null)
        {
          var blocked = blockCommand(rawCommand, cwd);
          if (!string.IsNullOrEmpty(blocked)) return new JsonObject { ["error"] = blocked };
        }
        var runInBackground = TryGetBool(input["run_in_background"], out var rib) && rib;
        if (!runInBackground)
        {
          var server = await ForegroundServerCommandAsync(rawCommand, p => backend.ReadFileAsync(p));
          if (server is not null)
            return new JsonObject { ["error"] = ServerCommandRefusal(server, Math.Max(1, JsRound((commandBudgetMs ?? 290_000) / 1000.0))) };
          var browserProbe = await ForegroundBrowserProbeAsync(rawCommand, p => backend.ReadFileAsync(p));
          if (browserProbe is not null)
            return new JsonObject { ["error"] = BrowserProbeRefusal(browserProbe, Math.Max(1, JsRound((commandBudgetMs ?? 290_000) / 1000.0)), Regex.IsMatch(rawCommand, @"\|\s*(?:tail|head)\b")) };
        }

        var traced = await DiagnosisTraceCommandAsync(
          rawCommand, cwd, p => backend.ReadFileAsync(p), p => backend.ReadDirAsync(p), excludedTestTitles?.Invoke() ?? []);
        var requestScope = RequestScopedCommand(traced.Command, excludedTestTitles?.Invoke() ?? [], ShellQuote);
        var command = requestScope.Command;

        var sleepPeek = LeadingSleepPeek(command);
        var peekedTask = sleepPeek is not null ? await BackgroundTaskStateAsync(backend, command, sleepPeek.Seconds, waitCeilingMs) : null;
        var sleepNote = peekedTask?.Note;
        if (sleepPeek is not null && peekedTask is not null)
        {
          command = sleepPeek.Rest;
          if (command.Length == 0)
          {
            var res = new JsonObject { ["status"] = "task_state", ["note"] = peekedTask.Value.Note };
            if (peekedTask.Value.Slice.Trim().Length > 0) res["outputSoFar"] = SanitizeOutput(peekedTask.Value.Slice);
            return res;
          }
        }

        string? budgetNote = null;
        var budget = new SuiteBudgetOutcome();
        if (config?.SuiteBudget is not null && IsPlaywrightRunCommand(command))
        {
          try
          {
            var pin = await config.SuiteBudget(command, cwd);
            if (pin is not null)
            {
              budgetNote = pin.Note;
              if (pin.Flags.Count > 0)
              {
                var pinned = SuiteRunBudgetCommand(command, pin.Flags);
                command = pinned.Command;
                budget.Pinned = pinned.Placed.ToList();
              }
              if (!string.IsNullOrEmpty(pin.Config))
              {
                var configured = SuiteRunConfigCommand(command, pin.Config);
                if (configured.Placed)
                {
                  command = configured.Command;
                  budget.Config = pin.Config;
                }
              }
              budget.Values = pin.Values ?? new Dictionary<string, string>();
              budget.Drift = pin.Drift ?? new Dictionary<string, SuiteBudgetDrift>();
            }
          }
          catch { }
        }

        var ceilingSeconds = commandBudgetMs is > 0 ? Math.Max(1, JsRound(commandBudgetMs.Value / 1000.0)) : 0;
        var declaredSeconds = commandBudgetMs is > 0 ? DeclaredBudgetSeconds(command, input["timeout"]) : 0;
        var overCeiling = commandBudgetMs is not null && (
          (OutputIsWithheldUntilExit(command) && (declaredSeconds > ceilingSeconds || IsPlaywrightRunCommand(command))) ||
          (IsPlaywrightRunCommand(command) && OutputRedirectTarget(command) is not null));

        if (runInBackground || overCeiling)
        {
          var nowMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
          var rand = ToBase36(Random.Shared.NextInt64(1_000_000_000L, 2_176_782_336L));
          var id = $"mol-bg-{ToBase36(nowMs)}-{JsSlice(rand, 0, 6)}";
          var log = $"/tmp/{id}.log";
          var exitFile = $"/tmp/{id}.exit";
          var script = $"/tmp/{id}.sh";
          try
          {
            double? wholeRunMs = null;
            (string Command, double? Seconds) lifted = (command, null);
            if (overCeiling && !runInBackground)
            {
              lifted = WithoutSuiteTimeout(command);
            }
            else if (runInBackground && IsSuiteRunCommand(command))
            {
              var candidate = WithoutSuiteTimeout(command);
              if (candidate.Seconds is > 0)
              {
                double? measured = null;
                try { measured = suiteRunMs is not null ? await suiteRunMs(command, cwd) : null; }
                catch { measured = null; }
                var fitsCeiling = ceilingSeconds > 0 && candidate.Seconds.Value <= ceilingSeconds + CeilingFittedSlackSeconds;
                var shorterThanWalk = measured is > 0 && double.IsFinite(measured.Value) && candidate.Seconds.Value * 1000.0 < measured.Value;
                if (fitsCeiling || shorterThanWalk)
                {
                  lifted = candidate;
                  wholeRunMs = shorterThanWalk ? measured : null;
                }
              }
            }
            if (lifted.Seconds is not null) command = lifted.Command;

            var streaming = StreamingBackgroundCommand(
              command,
              new DiagnosisRunContext
              {
                ApprovedExclusions = excludedTestTitles?.Invoke() ?? [],
                PlatformProof = IsPlatformProofLaunch(input),
              },
              PlaywrightReportPathFor(id));
            if (streaming.Error is not null) return new JsonObject { ["error"] = streaming.Error };
            var streamCmd = streaming.Command;
            var streamChanges = streaming.Changes.ToList();
            if (streaming.ReportPath is not null)
            {
              lock (TaskStateLock) ReportByTask[id] = streaming.ReportPath;
            }
            if (EndsInBackground(streamCmd)) streamCmd += "\nwait \"$!\"";
            if (!string.IsNullOrEmpty(traced.Change)) streamChanges.Insert(0, traced.Change);
            if (!string.IsNullOrEmpty(requestScope.Note)) streamChanges.Insert(0, requestScope.Note);
            if (lifted.Seconds is not null)
            {
              streamChanges.Insert(0, wholeRunMs is not null
                ? $"Dropped your `timeout {FormatJsDouble(lifted.Seconds.Value)}` from the suite run: a whole walk takes " +
                  $"~{DurationText(wholeRunMs.Value)} and runs in the background, where it is bounded by " +
                  "`wait_for_task` and the turn\u2019s deadline \u2014 the bound would only have killed the walk."
                : $"Dropped your `timeout {FormatJsDouble(lifted.Seconds.Value)}` from the suite run: in the background it " +
                  "is bounded by `wait_for_task` and the turn\u2019s deadline, not by this tool\u2019s " +
                  "ceiling, so the bound you wrote would only have killed the walk.");
            }
            var prioritized = SuiteRunPriorityLaunch(
              streamCmd,
              $"{BackgroundScriptShell} {script} > {log} 2>&1; echo $? > {exitFile}");
            var ownTarget = OutputRedirectTarget(streamCmd);
            var ownFile = ownTarget is null ? null : PosixPath.Resolve(cwd, ownTarget);
            lock (TaskStateLock)
            {
              if (ownFile is not null) OutputFileByTask[id] = ownFile;
              RunByTask[id] = new TaskRunRecord { Command = streamCmd, Cwd = cwd };
              RunByTaskOrder.Add(id);
              var launchedSet = LaunchedByBackend.GetOrCreateValue(backend);
              launchedSet.Add(id);
            }
            await backend.WriteFileAsync(script, $"{streamCmd}\n");
            await backend.WriteFileAsync(TaskStopFile(id), TaskStopScript(id));
            if (prepareBackgroundScript is not null)
              await prepareBackgroundScript(script, $"{streamCmd}\n");
            var launchedAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            await backend.RunAsync(
              $"nohup sh -c {ShellQuote(prioritized.Launch)} > /dev/null 2>&1 & echo $! > /tmp/{id}.pid",
              new ExecRunOptions { Cwd = cwd, Timeout = 15_000 });

            if (overCeiling && !runInBackground)
            {
              var graceUntil = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + overCeilingGraceMs;
              while (DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() < graceUntil)
              {
                int? code;
                try { code = ExitCodeIn(await backend.ReadFileAsync(exitFile)); }
                catch { code = null; }
                if (code is not null)
                {
                  string output;
                  try { output = await backend.ReadFileAsync(log); }
                  catch { output = ""; }
                  var stdout = SanitizeOutput(TruncateMiddle(output, MaxOutputSize));
                  var cut = CommandCutRun(
                    command,
                    new JsonObject { ["exitCode"] = code.Value, ["stdout"] = stdout, ["stderr"] = "" },
                    DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() - launchedAt,
                    0,
                    output);
                  var graceReport = streaming.ReportPath is null
                    ? null
                    : await ReadPlaywrightRunReportAsync(backend, streaming.ReportPath, SanitizeOutput);
                  var causes = await FinishedFailureCausesAsync(output, new FailureRunContext
                  {
                    Command = streamCmd,
                    Cwd = cwd,
                    Log = ownFile ?? log,
                  });
                  if (cut is not null)
                  {
                    var cutObj = new JsonObject
                    {
                      ["stdout"] = stdout,
                      ["stderr"] = "",
                      ["status"] = CutAtBudget,
                      ["exitCode"] = cut.ExitCode is null ? null : JsonValue.Create(cut.ExitCode.Value),
                      ["cutRun"] = CutRunToJson(cut),
                      ["error"] =
                        (sleepNote is not null ? $"{sleepNote} " : "") +
                        (budgetNote is not null ? $"{budgetNote} " : "") +
                        CutRunSentence(cut) +
                        (cut.Background ? "" : $" {(IsSuiteRunCommand(command) ? SuiteOverBudgetAdvice : SplitWorkAdvice)}"),
                    };
                    if (output.Length > MaxOutputSize) { cutObj["truncated"] = true; cutObj["fullOutput"] = log; }
                    if (graceReport is not null) cutObj["runReport"] = PlaywrightReportToJson(graceReport);
                    if (causes is not null) cutObj["note"] = causes;
                    return cutObj;
                  }
                  var placement = SuiteRunPipelinePlacement(streamCmd);
                  var reported = SuiteRunExitCode(code, output, placement.Piped);
                  var exitNote = SuiteExitCodeNote(placement, reported);
                  var pipeNote = reported is null ? null : PipelineExitCodeNote(streamCmd, reported.Value, output);
                  var notes = new List<string?>();
                  if (sleepNote is not null) notes.Add(sleepNote);
                  if (budgetNote is not null) notes.Add(budgetNote);
                  notes.AddRange(streamChanges);
                  if (exitNote is not null) notes.Add(exitNote);
                  if (causes is not null) notes.Add(causes);
                  var resObj = new JsonObject
                  {
                    ["stdout"] = stdout,
                    ["stderr"] = "",
                    ["exitCode"] = reported is null ? null : JsonValue.Create(reported.Value),
                  };
                  if (pipeNote is not null) resObj["exitCodeNote"] = pipeNote;
                  if (output.Length > MaxOutputSize) { resObj["truncated"] = true; resObj["fullOutput"] = log; }
                  AddFinishedNotes(resObj, notes, causes);
                  var bf = SuiteBudgetField(budget);
                  if (bf is not null) resObj["suiteBudget"] = bf;
                  if (graceReport is not null) resObj["runReport"] = PlaywrightReportToJson(graceReport);
                  return resObj;
                }
                await Task.Delay(1_500);
              }
            }
            var bgRes = new JsonObject
            {
              ["taskId"] = id,
              ["log"] = log,
              ["exitFile"] = exitFile,
            };
            if (peekedTask is not null && peekedTask.Value.Slice.Trim().Length > 0)
              bgRes["outputSoFar"] = SanitizeOutput(peekedTask.Value.Slice);
            var bgBudgetField = SuiteBudgetField(budget);
            if (bgBudgetField is not null) bgRes["suiteBudget"] = bgBudgetField;
            bgRes["note"] =
              (sleepNote is not null ? $"{sleepNote} " : "") +
              (budgetNote is not null ? $"{budgetNote} " : "") +
              (overCeiling
                ? declaredSeconds > ceilingSeconds
                  ? $"This command asks for {FormatJsDouble(declaredSeconds)}s, more than this tool's {FormatJsDouble(ceilingSeconds)}s, and its " +
                    "output only appears when it ends \u2014 so it was started in the background instead. "
                  : $"A Playwright run can take longer than this tool's {FormatJsDouble(ceilingSeconds)}s, and behind a pipe its " +
                    "output only appears when it ends \u2014 so it was started in the background instead. "
                : "") +
              $"Started in the background. Its output is written to {log} and comes back as the " +
              "stdout of wait_for_task when the command finishes (read_file cannot reach /tmp). If " +
              "you have other work, do it and check back. If you need this result before you can " +
              "continue, call wait_for_task with this taskId: it returns the moment the command " +
              "ends, returns early when a failure cause repeats, and reports progress and the " +
              "failures so far \u2014 never sleep and read the log by hand." +
              (streamChanges.Count > 0 ? $" {string.Join(' ', streamChanges)}" : "") +
              (prioritized.Note.Length > 0 ? $" {prioritized.Note}" : "") +
              (ownFile is not null
                ? $" This command writes its own output to {ownFile}, so the task log stays empty: wait_for_task reads that file when the command ends and reports its progress while it runs \u2014 never sleep and tail it by hand."
                : "");
            return bgRes;
          }
          catch (Exception ex)
          {
            return new JsonObject { ["error"] = $"Could not start the background command: {ex.Message}" };
          }
        }

        try
        {
          var inlineScript = InlineLocalScriptCommand(command);
          int? toolCeilingMs = inlineScript is null
            ? commandBudgetMs
            : Math.Min(commandBudgetMs ?? InlineScriptBudgetMs, InlineScriptBudgetMs);
          var budgetSeconds = toolCeilingMs is > 0 ? Math.Max(1, JsRound(toolCeilingMs.Value / 1000.0)) : 0;
          double requestedMs = 0;
          var hasReqMs = input["timeout"] is not null && TryAsJsNumber(input["timeout"], out requestedMs) && requestedMs > 0;
          var wantsMore = inlineScript is null && hasReqMs && requestedMs > (toolCeilingMs ?? 0);
          int? effectiveBudgetMs = hasReqMs && toolCeilingMs is > 0
            ? (int)Math.Min(requestedMs, toolCeilingMs.Value)
            : toolCeilingMs;
          var startedAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
          var pwReportRand = ToBase36(Random.Shared.NextInt64(1_000_000_000L, 2_176_782_336L));
          var reported = WithPlaywrightRunReport(command, $"/tmp/mol-pw-{ToBase36(startedAt)}-{JsSlice(pwReportRand, 0, 6)}{PlaywrightReportSuffix}");
          var result = await backend.RunAsync(reported.Command, new ExecRunOptions
          {
            Cwd = cwd,
            Timeout = execTimeoutMs,
            BudgetMs = effectiveBudgetMs,
          });
          var elapsedMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() - startedAt;
          var runReport = reported.ReportPath is null
            ? null
            : await ReadPlaywrightRunReportAsync(backend, reported.ReportPath, SanitizeOutput);
          var ceilingNote = wantsMore && budgetSeconds > 0 && effectiveBudgetMs is > 0 && elapsedMs >= effectiveBudgetMs.Value * CeilingNoteMinUsed
            ? $"You asked for {(int)JsRound(requestedMs / 1000.0)}s; this tool's ceiling is {FormatJsDouble(budgetSeconds)}s. " +
              "Split the work into smaller commands (one test file, one build step) rather than re-running the same long one."
            : null;
          Func<string, string> grade = IsReadOnlyInspection(command)
            ? s => SanitizeFileContent(s, "printed.ts")
            : SanitizeOutput;
          var stdout = grade(TruncateMiddle(result.Stdout, MaxOutputSize));
          var stderr = SanitizeOutput(TruncateMiddle(result.Stderr, MaxOutputSize));
          var combinedRaw = $"{result.Stdout}\n{result.Stderr ?? ""}";
          var causes = IsSuiteRunCommand(command)
            ? await FinishedFailureCausesAsync(combinedRaw, new FailureRunContext { Command = command, Cwd = cwd })
            : null;
          var stdoutTruncated = result.Stdout.Length > MaxOutputSize;
          var cut = CommandCutRun(
            command,
            new JsonObject { ["exitCode"] = result.ExitCode, ["stdout"] = stdout, ["stderr"] = stderr },
            elapsedMs,
            budgetSeconds,
            combinedRaw);
          if (cut is not null)
          {
            var cutBrowserProbe = inlineScript is null && !StartsServerProgram(command) && !IsSuiteRunCommand(command)
              ? await ForegroundBrowserProbeAsync(command, p => backend.ReadFileAsync(p))
              : null;
            if (cutBrowserProbe is not null) cut = cut with { BrowserProbe = cutBrowserProbe.Variable };
            var cutLead = CutRunSentence(cut);
            var cutObj = new JsonObject
            {
              ["stdout"] = stdout,
              ["stderr"] = stderr,
              ["status"] = CutAtBudget,
              ["exitCode"] = cut.ExitCode is null ? null : JsonValue.Create(cut.ExitCode.Value),
              ["cutRun"] = CutRunToJson(cut),
              ["error"] =
                (sleepNote is not null ? $"{sleepNote} " : "") +
                (budgetNote is not null ? $"{budgetNote} " : "") +
                $"{cutLead} " +
                (cut.StoppedBy == "tool-budget"
                  ? $"The output above is everything it printed until then{(Regex.IsMatch(command, @"\|\s*(tail|head)\b") ? " \u2014 and a pipe through tail/head holds everything back until the command ends, so it printed nothing: run it without the pipe (use a line reporter and let the output stream)" : "")}. "
                  : "") +
                (inlineScript is not null
                  ? InlineScriptRunawaySentence(inlineScript, cut.Seconds)
                  : StartsServerProgram(command)
                    ? ServerOverBudgetAdvice
                    : cutBrowserProbe is not null
                      ? BrowserProbeOverBudgetAdvice(cutBrowserProbe)
                      : IsSuiteRunCommand(command)
                        ? SuiteOverBudgetAdvice
                        : SplitWorkAdvice),
            };
            if (runReport is not null) cutObj["runReport"] = PlaywrightReportToJson(runReport);
            if (stdoutTruncated) cutObj["stdoutTruncated"] = true;
            if (causes is not null) cutObj["note"] = causes;
            return cutObj;
          }
          var exitCodeNote = PipelineExitCodeNote(command, result.ExitCode, combinedRaw);
          var outObj = new JsonObject
          {
            ["stdout"] = stdout,
            ["stderr"] = stderr,
            ["exitCode"] = result.ExitCode,
          };
          if (exitCodeNote is not null) outObj["exitCodeNote"] = exitCodeNote;
          if (peekedTask is not null && peekedTask.Value.Slice.Trim().Length > 0)
            outObj["outputSoFar"] = SanitizeOutput(peekedTask.Value.Slice);
          var fgBudgetField = SuiteBudgetField(budget);
          if (fgBudgetField is not null) outObj["suiteBudget"] = fgBudgetField;
          AddFinishedNotes(outObj, [sleepNote, ceilingNote, traced.Change, requestScope.Note, budgetNote, causes], causes);
          if (runReport is not null) outObj["runReport"] = PlaywrightReportToJson(runReport);
          if (stdoutTruncated) outObj["stdoutTruncated"] = true;
          return outObj;
        }
        catch (Exception ex)
        {
          return new JsonObject { ["error"] = $"Command failed: {ex.Message}" };
        }
      },

      ["load_skill"] = async input =>
      {
        var name = TryGetString(input["name"], out var ns) ? ns : "";
        if (name.Length == 0) return new JsonObject { ["error"] = "Skill name is required." };
        if (name.Contains('/'))
        {
          var path = ResolveLocal(name);
          var symlinkErr = await CheckSymlinkAsync(path);
          if (symlinkErr is not null) return new JsonObject { ["error"] = symlinkErr };
          try
          {
            var content = await backend.ReadFileAsync(path);
            return new JsonObject { ["name"] = name, ["path"] = path, ["content"] = SanitizeFileContent(content, path) };
          }
          catch
          {
            return new JsonObject { ["error"] = $"Skill not found at path: {name}" };
          }
        }
        foreach (var dir in new[] { ".agents/skills", ".claude/skills" })
        {
          var skillPath = $"{root}/{dir}/{name}/SKILL.md";
          if (await CheckSymlinkAsync(skillPath) is not null) continue;
          try
          {
            var content = await backend.ReadFileAsync(skillPath);
            return new JsonObject { ["name"] = name, ["path"] = $"{dir}/{name}/SKILL.md", ["content"] = SanitizeFileContent(content, skillPath) };
          }
          catch { continue; }
        }
        return new JsonObject { ["error"] = $"Skill '{name}' not found. Searched .agents/skills/{name}/SKILL.md and .claude/skills/{name}/SKILL.md" };
      },

      ["wait_for_task"] = async input =>
      {
        var taskId = TryGetString(input["taskId"], out var tid) ? tid.Trim() : "";
        string? recoveredCommand = null;
        if (TaskIdRx.IsMatch(taskId))
        {
          var owned = await OwnedTaskIdsAsync(backend, [taskId]);
          if (owned is not null && !owned.Contains(taskId))
          {
            List<string> recent;
            lock (TaskStateLock) recent = RunByTaskOrder.Skip(Math.Max(0, RunByTaskOrder.Count - 64)).ToList();
            var mine = await OwnedTaskIdsAsync(backend, recent) ?? new HashSet<string>(StringComparer.Ordinal);
            var list = recent.Where(mine.Contains).Reverse().ToList();
            return new JsonObject
            {
              ["taskId"] = taskId,
              ["status"] = "unknown",
              ["note"] =
                $"No background task `{taskId}` was started in this project \u2014 " +
                (list.Count > 0
                  ? $"the ids this project launched are: {string.Join(", ", list.Select(id => $"`{id}`"))}."
                  : "this project has launched no background task."),
            };
          }
        }
        bool shouldProbe;
        lock (TaskStateLock)
        {
          shouldProbe = !OutputFileByTask.ContainsKey(taskId) && !OutputFileProbed.Contains(taskId) && TaskIdRx.IsMatch(taskId);
          if (shouldProbe) OutputFileProbed.Add(taskId);
        }
        if (shouldProbe)
        {
          try
          {
            var script = await backend.ReadFileAsync($"/tmp/{taskId}.sh");
            recoveredCommand = script;
            var target = OutputRedirectTarget(script);
            var expectedReport = PlaywrightReportPathFor(taskId);
            lock (TaskStateLock)
            {
              if (target is not null) OutputFileByTask[taskId] = PosixPath.Resolve(root, target);
              if (EndsInBackground(script)) DetachedByTask.Add(taskId);
              if (!ReportByTask.ContainsKey(taskId) && CommandWritesReportTo(script, expectedReport))
                ReportByTask[taskId] = expectedReport;
            }
          }
          catch { }
        }
        double waitedBefore;
        lock (TaskStateLock) WaitedByTask.TryGetValue(taskId, out waitedBefore);

        async Task<long?> LogBytesAsync()
        {
          if (!TaskIdRx.IsMatch(taskId)) return null;
          string? own;
          lock (TaskStateLock) OutputFileByTask.TryGetValue(taskId, out own);
          try
          {
            var r = await backend.RunAsync($"cat /tmp/{taskId}.log{(!string.IsNullOrEmpty(own) ? $" {ShellQuote(own)}" : "")} 2>/dev/null | wc -c", new ExecRunOptions { Timeout = 5_000 });
            return long.TryParse(r.Stdout.Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var n) ? n : null;
          }
          catch { return null; }
        }

        if (!TaskIdRx.IsMatch(taskId))
        {
          return new JsonObject
          {
            ["error"] = "taskId must be the id a run_in_background command returned (it looks like `mol-bg-\u2026`).",
          };
        }
        var log = $"/tmp/{taskId}.log";
        string readLog;
        bool detachedRun;
        TaskRunRecord? taskRecord;
        lock (TaskStateLock)
        {
          readLog = OutputFileByTask.TryGetValue(taskId, out var of) ? of : log;
          detachedRun = DetachedByTask.Contains(taskId);
          RunByTask.TryGetValue(taskId, out taskRecord);
        }
        var exitFile = $"/tmp/{taskId}.exit";
        var ceiling = waitCeilingMs;
        double requested = 0;
        var hasRequested = input["timeout"] is not null && TryAsJsNumber(input["timeout"], out requested) && requested > 0;
        var budgetMs = hasRequested ? Math.Min(requested, ceiling) : ceiling;
        var startedAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

        async Task<int?> ReadExitAsync()
        {
          if (detachedRun) return null;
          try { return ExitCodeIn(await backend.ReadFileAsync(exitFile)); }
          catch { return null; }
        }

        FailureRunContext? started = taskRecord?.Cwd is null
          ? null
          : new FailureRunContext { Command = LogicalCommandText(taskRecord.Command), Cwd = taskRecord.Cwd };
        var executedCommand = taskRecord?.Command ?? recoveredCommand ?? "";
        if (taskRecord is null && CommandPlan(executedCommand) is not null)
        {
          taskRecord = new TaskRunRecord { Command = executedCommand };
          lock (TaskStateLock)
          {
            RunByTask[taskId] = taskRecord;
            RunByTaskOrder.Add(taskId);
          }
        }
        string? diagnosticTarget = null;
        try
        {
          var target = config?.YieldOnFirstFailureFor?.Invoke(taskId);
          if (!string.IsNullOrEmpty(target) && Uri.TryCreate(target, UriKind.Absolute, out var uri) && uri.Scheme is "http" or "https")
            diagnosticTarget = uri.Authority.ToLowerInvariant();
        }
        catch { }

        string? midRunNote = null;
        var lastCauseLookAt = startedAt - RepeatingCauseLookMs();
        var lastEndLookAt = startedAt - TaskEndLookMs;
        var endedWithoutCode = false;
        var exitCode = await ReadExitAsync();

        while (exitCode is null && DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() - startedAt < budgetMs)
        {
          var remaining = budgetMs - (DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() - startedAt);
          if (remaining > 0) await Task.Delay((int)Math.Min(TaskPollMs, remaining));
          exitCode = await ReadExitAsync();
          if (exitCode is not null) break;
          var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
          if (now - lastEndLookAt >= TaskEndLookMs)
          {
            lastEndLookAt = now;
            var state = await TaskEndStateAsync(backend, taskId);
            if (state.Ended)
            {
              exitCode = state.ExitCode;
              endedWithoutCode = state.ExitCode is null;
              break;
            }
          }
          if (now - lastCauseLookAt < RepeatingCauseLookMs()) continue;
          lastCauseLookAt = now;
          string? ownForCause;
          lock (TaskStateLock) OutputFileByTask.TryGetValue(taskId, out ownForCause);
          string causeLog;
          try
          {
            var r = await backend.RunAsync(RunningCauseCommand(log, ownForCause, executedCommand), new ExecRunOptions { Timeout = 10_000 });
            causeLog = r.Stdout ?? "";
          }
          catch { continue; }
          var step = CommandStepView(executedCommand, causeLog);
          causeLog = step.Output;
          var stepIdentity = step.StepKey ?? step.Command;
          bool alreadyNotedRepeating;
          lock (TaskStateLock)
          {
            if (DiagnosticStepByTask.TryGetValue(taskId, out var prevStep) && prevStep != stepIdentity)
            {
              RepeatingCauseNoted.Remove(taskId);
              MidRunLeadNoted.Remove(taskId);
              InlineFailuresByTask.Remove(taskId);
              midRunNote = null;
              taskRecord?.DiagnosticCauses?.Clear();
            }
            DiagnosticStepByTask[taskId] = stepIdentity;
            alreadyNotedRepeating = RepeatingCauseNoted.Contains(taskId);
          }
          started = !string.IsNullOrEmpty(step.Command) && (taskRecord?.Cwd is not null || CommandPlan(executedCommand) is not null)
            ? new FailureRunContext { Command = step.Command, Cwd = taskRecord?.Cwd ?? root }
            : null;
          if ((CommandPlan(executedCommand) is not null && string.IsNullOrEmpty(step.Command)) || alreadyNotedRepeating)
            continue;
          var runTarget = SuiteCommandTarget(step.Command);
          var localDiagnostic = budgetMs > 30_000 && runTarget == "local" && NamesNoRetries(step.Command);
          var yieldDiagnostic = IsSuiteRunCommand(step.Command) && (localDiagnostic || (diagnosticTarget is not null && runTarget != "local" && runTarget == diagnosticTarget));
          if (yieldDiagnostic && taskRecord is null)
          {
            taskRecord = new TaskRunRecord { Command = executedCommand };
            lock (TaskStateLock)
            {
              RunByTask[taskId] = taskRecord;
              RunByTaskOrder.Add(taskId);
            }
          }
          bool hasInline;
          lock (TaskStateLock) hasInline = InlineFailuresByTask.Contains(taskId);
          if (!hasInline && LogShowsInlineFailureBodies(causeLog))
          {
            lock (TaskStateLock) InlineFailuresByTask.Add(taskId);
          }
          var found = RepeatingFailure(causeLog);
          var universal = step.Complete ? UniversalCause(causeLog, found, step.Command) : null;
          var stopCause = EarlyReturnCause(found, universal);
          if (stopCause is not null)
          {
            var noted = found ?? new RepeatingFailure(stopCause.Count, null, null, stopCause.Tests ?? []);
            var earlyMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() - startedAt;
            lock (TaskStateLock)
            {
              RepeatingCauseNoted.Add(taskId);
              WaitedByTask[taskId] = waitedBefore + earlyMs;
            }
            return new JsonObject
            {
              ["taskId"] = taskId,
              ["status"] = "repeating_failure",
              ["waitedMs"] = earlyMs,
              ["note"] = RepeatingFailureNote(noted, new RepeatingFailureNoteOptions
              {
                TaskId = taskId,
                Log = readLog,
                Stop = await TaskStopCommandAsync(backend, taskId),
                Universal = stopCause,
                Run = started,
              }),
            };
          }
          var finalCauses = new List<string>();
          if (yieldDiagnostic)
          {
            LogShowsInlineFailureBodies(causeLog, excludedTestTitles?.Invoke() ?? [], new LogInlineFailureOptions
            {
              FinalOnly = true,
              NoRetries = NamesNoRetries(step.Command),
              ExcludeTestBudget = !localDiagnostic,
              OnCause = c => finalCauses.Add(c),
            });
          }
          var rec = taskRecord;
          if (rec is not null && finalCauses.Any(c => rec.DiagnosticCauses is null || !rec.DiagnosticCauses.Contains(c)))
          {
            exitCode = await ReadExitAsync();
            if (exitCode is not null) break;
            List<string> fresh;
            lock (TaskStateLock)
            {
              var seen = rec.DiagnosticCauses ??= new HashSet<string>(StringComparer.Ordinal);
              fresh = finalCauses.Where(c => !seen.Contains(c)).ToList();
              foreach (var c in fresh) seen.Add(c);
            }
            if (fresh.Count == 0) continue;
            var earlyMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() - startedAt;
            lock (TaskStateLock) WaitedByTask[taskId] = waitedBefore + earlyMs;
            var freshArr = new JsonArray();
            foreach (var c in fresh) freshArr.Add(SanitizeOutput(c));
            return new JsonObject
            {
              ["taskId"] = taskId,
              ["status"] = "running",
              ["waitedMs"] = earlyMs,
              ["outputSoFar"] = SanitizeOutput(TruncateMiddle(causeLog, MaxOutputSize)),
              ["newFailureCauses"] = freshArr,
              ["note"] = localDiagnostic
                ? "A test in this local diagnostic has failed on its final attempt. This is partial " +
                  "output, not a completed result; the task is still running against mutable local source. " +
                  "While it runs, editing app/src or api/src now changes the code the run is testing, and its result no longer counts. " +
                  "Read the failure and plan its fix now. Before editing app source, either collect the " +
                  "completed run with `wait_for_task`, or stop this diagnostic and collect its stopped " +
                  $"result: `exec_command: {await TaskStopCommandAsync(backend, taskId)}`. " +
                  "A stopped diagnostic is not a passing suite proof. Do not start another test run " +
                  "against this app until this task ends." +
                  (found is not null
                    ? "\n" + RepeatingFailureNote(found, new RepeatingFailureNoteOptions
                    {
                      TaskId = taskId,
                      Log = readLog,
                      Stop = "",
                      Universal = null,
                      Run = started,
                      EditsInvalidateRun = true,
                    })
                    : "")
                : "A test in this run has failed on its final attempt, so this deployed run will not " +
                  "pass. This is partial log output, not a completed result: leave the task running while you fix " +
                  "and collect any new causes it exposes. Local edits do not change this deployed " +
                  "build, so start on this failure now: read the failing spec and the code it drives, " +
                  "and fix it while the run keeps walking. Once every known cause is fixed, deploy now. " +
                  "When a newer deployment of this project lands, the platform stops its own superseded proof, " +
                  "keeps its results as diagnosis, and starts the new proof. Collect the platform-started task with `wait_for_task`; " +
                  "do not stop it or start its replacement by hand. A user-started run or a run against another host is left running; " +
                  "collect that run before starting another browser walk. Do not start a second test run while this task is running. " +
                  "Its remaining tests stay unmeasured; hand-back still requires the full supplied suite against the new deployed build to pass with its own settings.",
            };
          }
          if (found is null) continue;
          bool shouldEmitLead;
          lock (TaskStateLock)
          {
            shouldEmitLead = !MidRunLeadNoted.Contains(taskId) || midRunNote is not null;
            if (shouldEmitLead) MidRunLeadNoted.Add(taskId);
          }
          if (shouldEmitLead)
          {
            var editsInvalidate = started is null || SuiteCommandTarget(started.Command) == "local";
            midRunNote = RepeatingFailureNote(found, new RepeatingFailureNoteOptions
            {
              TaskId = taskId,
              Log = readLog,
              Stop = "",
              Universal = null,
              Run = started,
              EditsInvalidateRun = editsInvalidate,
            });
          }
        }

        var waitedMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() - startedAt;
        lock (TaskStateLock) WaitedByTask[taskId] = waitedBefore + waitedMs;

        if (exitCode is null && !endedWithoutCode)
        {
          var grownTo = await LogBytesAsync();
          long? lastSize = null;
          string? own;
          lock (TaskStateLock)
          {
            if (LogBytesByTask.TryGetValue(taskId, out var ls)) lastSize = ls;
            if (grownTo is not null) LogBytesByTask[taskId] = grownTo.Value;
            OutputFileByTask.TryGetValue(taskId, out own);
          }
          var stillWriting = grownTo is not null && (lastSize is null ? grownTo.Value > 0 : grownTo.Value > lastSize.Value);
          var soFar = "";
          try
          {
            var r = await backend.RunAsync(RunningOutputSliceCommand(log, own), new ExecRunOptions { Timeout = 5_000 });
            soFar = r.Stdout ?? "";
          }
          catch { }
          bool hasInline;
          lock (TaskStateLock) hasInline = InlineFailuresByTask.Contains(taskId);
          if (!hasInline && LogShowsInlineFailureBodies(soFar))
          {
            lock (TaskStateLock) InlineFailuresByTask.Add(taskId);
            hasInline = true;
          }
          var progress = RunningNote(WaitProgressClauses(taskId, soFar, stillWriting, grownTo, ceiling, waitedBefore + waitedMs, Math.Min(budgetMs, waitedMs)));
          var midRun = midRunNote is not null ? $" {midRunNote}" : "";
          var runObj = new JsonObject
          {
            ["taskId"] = taskId,
            ["status"] = "running",
            ["waitedMs"] = waitedMs,
          };
          if (soFar.Trim().Length > 0) runObj["outputSoFar"] = SanitizeOutput(soFar);
          if (stillWriting && waitedBefore + waitedMs >= StuckAfterMs())
          {
            lock (TaskStateLock) WaitedByTask[taskId] = 0;
            runObj["note"] = $"{progress} Call wait_for_task again to keep waiting \u2014 it returns the moment the command ends and reports the failures as they appear.{midRun}";
            return runObj;
          }
          runObj["note"] =
            progress +
            " Call wait_for_task again to keep waiting \u2014 its result carries the log output. " +
            (soFar.Trim().Length > 0
              ? $"outputSoFar is the failure lines so far (up to {RunningFailureLines}) and then the end of " +
                $"the log, not the whole run \u2014 `grep -n '\u2718' {readLog} | head -40` lists every failure, " +
                $"`grep -n -A 20 '<test name>' {readLog}` reads one failure's error: " +
                (hasInline
                  ? "this run writes each failure's own report into the log as that test fails, right under its \u2718 line, not only in the summary at the end. "
                  : "this run prints each failure's error only in the summary at the end; until then the \u2718 rows are all there is. ")
              : $"Nothing has been printed yet \u2014 `grep -n '\u2718' {readLog} | head -40` lists failures as they appear. ") +
            (started is not null && SuiteCommandTarget(started.Command) != "local"
              ? "Meanwhile fix what it has already named: this run tests the deployed build, so editing app/src or api/src now does not change what it tests \u2014 fix the causes it has already named while it walks, run nothing against the app until it ends, then deploy once."
              : "Meanwhile do work that leaves the code under test alone (read the failures so far, plan the fixes): editing app/src or api/src now changes the code the run is testing, and its result no longer counts.") +
            midRun;
          return runObj;
        }

        string output;
        try { output = await backend.ReadFileAsync(log); }
        catch { output = ""; }
        string? ownFile;
        TaskRunRecord? record;
        string? reportPath;
        lock (TaskStateLock)
        {
          OutputFileByTask.TryGetValue(taskId, out ownFile);
          RunByTask.TryGetValue(taskId, out record);
          ReportByTask.TryGetValue(taskId, out reportPath);
        }
        if (ownFile is not null && output.Trim().Length < 2000)
        {
          try
          {
            var ownText = await backend.ReadFileAsync(ownFile);
            if (ownText.Trim().Length > 0)
              output = $"{(output.Trim().Length > 0 ? $"{output.TrimEnd()}\n" : "")}{ownText}";
          }
          catch { }
        }
        var run = record?.Cwd is null
          ? null
          : new FailureRunContext { Command = LogicalCommandText(record.Command), Cwd = record.Cwd, Log = ownFile ?? log };
        var runReport = reportPath is null ? null : await ReadPlaywrightRunReportAsync(backend, reportPath, SanitizeOutput);
        var causes = await FinishedFailureCausesAsync(output, run);
        var startedAtMs = TaskStartedAt(taskId);
        var cut = run is not null && startedAtMs is not null
          ? CommandCutRun(
              run.Command,
              new JsonObject
              {
                ["exitCode"] = exitCode is null ? null : JsonValue.Create(exitCode.Value),
                ["stdout"] = output,
                ["stderr"] = "",
              },
              DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() - startedAtMs.Value,
              0,
              output)
          : null;
        if (cut is not null)
        {
          var cutObj = new JsonObject
          {
            ["taskId"] = taskId,
            ["status"] = CutAtBudget,
            ["exitCode"] = cut.ExitCode is null ? null : JsonValue.Create(cut.ExitCode.Value),
            ["waitedMs"] = waitedMs,
            ["cutRun"] = CutRunToJson(cut),
          };
          AddFinishedNotes(cutObj, [CutRunSentence(cut), causes], causes);
          cutObj["stdout"] = SanitizeOutput(TruncateMiddle(output, MaxOutputSize));
          if (output.Length > MaxOutputSize) { cutObj["truncated"] = true; cutObj["fullOutput"] = log; }
          if (runReport is not null) cutObj["runReport"] = PlaywrightReportToJson(runReport);
          return cutObj;
        }
        var placement = run is not null ? SuiteRunPipelinePlacement(run.Command) : new SuiteRunPipelinePlacement(false, false);
        var reported = SuiteRunExitCode(exitCode, output, placement.Piped);
        var noCodeNote = endedWithoutCode ? null : SuiteExitCodeNote(placement, reported);
        var endedNote = endedWithoutCode
          ? "It ended without writing an exit code \u2014 its process is gone" +
            (ownFile is not null ? $", and its own output ({ownFile}) is the result below" : "") +
            ". Read that result; do not wait on this task again."
          : null;
        var doneObj = new JsonObject
        {
          ["taskId"] = taskId,
          ["status"] = "completed",
          ["exitCode"] = reported is null ? null : JsonValue.Create(reported.Value),
          ["waitedMs"] = waitedMs,
        };
        AddFinishedNotes(doneObj, [causes, noCodeNote, endedNote], causes);
        doneObj["stdout"] = SanitizeOutput(TruncateMiddle(output, MaxOutputSize));
        if (output.Length > MaxOutputSize) { doneObj["truncated"] = true; doneObj["fullOutput"] = log; }
        if (runReport is not null) doneObj["runReport"] = PlaywrightReportToJson(runReport);
        return doneObj;
      },

      ["save_plan"] = async input =>
      {
        var name = TryGetString(input["name"], out var ns) ? ns : "";
        var contentNode = input["content"] ?? input["body"] ?? input["plan"] ?? input["markdown"] ?? input["text"];
        var hasContent = TryGetString(contentNode, out var content);
        var packages = input["packages"] is JsonArray pkgArr ? (JsonArray)pkgArr.DeepClone() : new JsonArray();
        if (!hasContent || string.IsNullOrWhiteSpace(content))
        {
          return new JsonObject
          {
            ["error"] =
              "save_plan received no plan text. Put the full markdown plan in the `content` field \u2014 " +
              "a checklist with every actionable step as a `- [ ]` checkbox.",
          };
        }
        if (!Regex.IsMatch(content, @"^\s*[-*] \[[ xX]\]", RegexOptions.Multiline))
        {
          return new JsonObject
          {
            ["error"] =
              "Plan rejected: it must be a markdown checklist. Resend the SAME plan with every actionable step as a `- [ ]` checkbox line (grouped under short headings) so each step can be marked `- [x]` as it is completed.",
          };
        }
        var slug = JsSlice(Regex.Replace(name.ToLowerInvariant(), @"[^a-z0-9]+", "-"), 0, 60);
        var date = DateTimeOffset.UtcNow.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
        var plansDir = $"{root}/.agents/plans";
        try
        {
          await backend.RunAsync($"mkdir -p {ShellQuote(plansDir)}");
          var nextNum = 1;
          try
          {
            var entries = await backend.ReadDirAsync(plansDir);
            foreach (var e in entries)
            {
              var m = Regex.Match(e.Name, @"^(\d+)-");
              if (m.Success) nextNum = Math.Max(nextNum, int.Parse(m.Groups[1].Value, CultureInfo.InvariantCulture) + 1);
            }
          }
          catch { }
          var filename = $"{nextNum.ToString(CultureInfo.InvariantCulture).PadLeft(2, '0')}-{slug}-{date}.md";
          var planPath = $"{plansDir}/{filename}";
          await backend.WriteFileAsync(planPath, content);
          return new JsonObject
          {
            ["path"] = planPath,
            ["ok"] = true,
            ["content"] = content,
            ["name"] = name,
            ["packages"] = packages,
          };
        }
        catch (Exception ex)
        {
          return new JsonObject { ["error"] = $"Failed to save plan: {ex.Message}" };
        }
      },
    };

    var allTools = new List<AiTool>();
    foreach (var (name, schema) in AiToolSchemas.ToolSchemas)
    {
      if (include is not null && !include.Contains(name)) continue;
      if (exclude is not null && exclude.Contains(name)) continue;
      if (!toolImpls.TryGetValue(name, out var impl)) continue;
      var normSchema = new NormalizableSchema { Name = schema.Name, Parameters = schema.Parameters };
      allTools.Add(new AiTool(schema.Name, schema.Description, schema.Parameters, GuardToolExecute(normSchema, impl)));
    }
    return allTools;
  }

  private const string TraceArtifactsScriptBody = """"
    // The serialized failure snapshot is capped: a page whose DOM exceeds this is not replayed, and the
    // reading reports no readable snapshot instead of a partial page.
    const MAX_SNAPSHOT_HTML = 4000000
    // A locator.count() older than this before the failing assertion is not paired with it: the value
    // match in countMismatchOf() is the strong evidence, this only bounds a trace whose count recorded
    // no result.
    const COUNT_LOOKBACK_MS = 180000
    const MAX_URL = 200
    // A console line that is not an error but still has to reach the note (m148): one a molecule
    // package wrote — it names the package, the `[molecule/…]` prefix, or the `[scope]` prefix
    // molecule's own logger writes for a named module ([auth], [http], [i18n]) — or one that names a
    // session decision in the page's own words. `@molecule/app-auth` logged "Token refresh failed,
    // logging out" at WARNING level, and this reader kept error entries only, so every trace note
    // carried the browser's generic "Failed to load resource: 401" while the platform's own package was
    // saying, in words, that it had signed the user out.
    const MOLECULE_CONSOLE = /@molecule\/|\[molecule[:\/][^\]]*\]|^\s*\[[a-z][a-z0-9-]*\]/
    const SESSION_CONSOLE = /\b(?:auth(?:entication|enticated|orization|orized)?|session|token|sign(?:ed|ing)?[\s-]?out|log(?:ged|ging)?[\s-]?out|refresh(?:ed|ing)?\s+failed|no\s+provider)\b/i

    // Whether a console line belongs in the note even though it is not at error level.
    function consoleSignal(text) {
      return MOLECULE_CONSOLE.test(text) || SESSION_CONSOLE.test(text)
    }

    function walk(dir, depth, out) {
      if (depth < 0) return
      let entries
      try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch (e) { return }
      for (const entry of entries) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) { walk(full, depth - 1, out); continue }
        if (entry.name !== 'trace.zip') continue
        let mtime = 0
        try { mtime = fs.statSync(full).mtimeMs } catch (e) { mtime = 0 }
        out.push({ file: full, mtime: mtime })
      }
    }

    function zipEntries(buf) {
      let eocd = -1
      const floor = Math.max(0, buf.length - 66000)
      for (let i = buf.length - 22; i >= floor; i--) {
        if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
      }
      if (eocd === -1) return []
      const count = buf.readUInt16LE(eocd + 10)
      let at = buf.readUInt32LE(eocd + 16)
      const out = []
      for (let n = 0; n < count; n++) {
        if (at + 46 > buf.length || buf.readUInt32LE(at) !== 0x02014b50) break
        const nameLen = buf.readUInt16LE(at + 28)
        const extraLen = buf.readUInt16LE(at + 30)
        const commentLen = buf.readUInt16LE(at + 32)
        out.push({
          name: buf.toString('utf8', at + 46, at + 46 + nameLen),
          method: buf.readUInt16LE(at + 10),
          size: buf.readUInt32LE(at + 20),
          at: buf.readUInt32LE(at + 42),
        })
        at += 46 + nameLen + extraLen + commentLen
      }
      return out
    }

    function zipData(buf, entry) {
      const at = entry.at
      if (at + 30 > buf.length || buf.readUInt32LE(at) !== 0x04034b50) return null
      const start = at + 30 + buf.readUInt16LE(at + 26) + buf.readUInt16LE(at + 28)
      const raw = buf.subarray(start, start + entry.size)
      if (entry.method === 0) return raw
      if (entry.method === 8) { try { return zlib.inflateRawSync(raw) } catch (e) { return null } }
      return null
    }

    function ndjson(buf) {
      const out = []
      if (!buf) return out
      for (const line of buf.toString('utf8').split('\n')) {
        if (!line) continue
        try { out.push(JSON.parse(line)) } catch (e) { /* a partial final line */ }
      }
      return out
    }

    function messageOf(value) {
      let at = value
      for (let i = 0; i < 4 && at && typeof at === 'object'; i++) {
        if (typeof at.message === 'string') return at.message
        at = at.error
      }
      return null
    }

    // A fill/type/selectOption records what the test typed; the note compares it with the body the
    // page submitted (m173: the Settings form sent bio:"" although the test had just typed a value).
    // Only those actions keep it, so a click's selector does not ride every row.
    const FILLING_ACTION = /\.(?:fill|type|pressSequentially|selectOption)$/

    // The text a failing assertion waited for, named by its own error: a `has-text(…)` CSS
    // pseudo-class, a `getByText(…)` locator, or a `toContainText(…)` expectation — and only when
    // the failure IS an absence of that text. A strict-mode violation is not this shape (two elements
    // DID match), and neither is a wait on a selector with no text argument.
    //
    // A locator that RESOLVED is not an absent element either: Playwright names the element it matched
    // and then says why the action could not run (m194's disabled button carried the very title the
    // note called missing). A disabled, invisible, unstable, detached or intercepted control is a
    // control problem, not a rendering one, so none of those shapes may produce a missing-text reading.
    // The ANSI colouring Playwright leaves in the message is dropped before the read, or the quotes it
    // wraps around a locator would never parse.
    function waitedTextOf(message) {
      if (!message) return null
      const text = String(message).replace(/\u001b\[[0-9;]*m/g, '')
      if (text.indexOf('strict mode violation') !== -1) return null
      if (text.indexOf('locator resolved to') !== -1) return null
      if (/element is not (?:enabled|visible|stable|attached)/.test(text)) return null
      if (/intercepts? pointer events/.test(text)) return null
      // Playwright's own not-found marker is what an absence assertion leaves behind; a text
      // expectation that failed on an element it DID find is the other absence shape (its received
      // text lacks the expected one).
      const notFound = /element\(s\) not found|element is not found/.test(text)
      const quoted = function (pattern) {
        const m = pattern.exec(text)
        return m === null ? null : m[2]
      }
      const hasText = quoted(/has-text\(\s*(['"])((?:(?!\1).)*)\1/)
      if (hasText !== null) return notFound ? hasText : null
      const byText = quoted(/getByText\(\s*(['"])((?:(?!\1).)*)\1/)
      if (byText !== null) return notFound ? byText : null
      if (text.indexOf('toContainText') === -1) return null
      return quoted(/Expected(?: string)?:\s*(["'])((?:(?!\1).)*)\1/)
    }

    // Whether a response body CARRIES an awaited text as a value of its own rather than as a substring.
    // m208's pagination assertion waited for the page-link text "2", and that one character occurs
    // inside every tag name the tags response returned (`pag1792394785820`): the note led with
    // "The response GET /api/tags contained \"2\".", a fact with no lead in it, and the trace row that
    // did explain the failure (a page size of 20 where the suite paginates 10) came after it. A
    // response counts only when the text is a whole JSON string (or number) value it returned, or a
    // word with a non-alphanumeric on both sides. A text of 2 characters or fewer, or one made of
    // digits only, is not a word — it must be a whole JSON value, or no response is named at all and
    // the note leads with its next finding.
    function responseCarriesText(body, text) {
      if (!body || !text) return false
      if (jsonValueEquals(body, text)) return true
      if (text.length <= 2 || /^[0-9]+$/.test(text)) return false
      const alnum = function (ch) { return ch !== '' && /[A-Za-z0-9]/.test(ch) }
      let at = body.indexOf(text)
      while (at !== -1) {
        const before = at === 0 ? '' : body[at - 1]
        const after = at + text.length >= body.length ? '' : body[at + text.length]
        if (!alnum(before) && !alnum(after)) return true
        at = body.indexOf(text, at + 1)
      }
      return false
    }

    // Whether the body is JSON that holds `text` as a whole string value, or as a number whose written
    // form is `text` (`{"page":2}` carries "2"). A body the trace read cut short does not parse and so
    // proves nothing: only the word-bounded reading above is left, and a short text gets no match.
    function jsonValueEquals(body, text) {
      let parsed
      try { parsed = JSON.parse(body) } catch (e) { return false }
      const walk = function (value, depth) {
        if (depth > 8 || value === null || value === undefined) return false
        if (typeof value === 'string') return value === text
        if (typeof value === 'number') return String(value) === text
        if (Array.isArray(value)) {
          for (let i = 0; i < value.length; i++) if (walk(value[i], depth + 1)) return true
          return false
        }
        if (typeof value !== 'object') return false
        for (const key of Object.keys(value)) if (walk(value[key], depth + 1)) return true
        return false
      }
      return walk(parsed, 0)
    }

    // The attributes of one serialized element's opening tag (`class="a b" id="c"`). The trace's
    // snapshots carry them as an object already; the ASSERTION's error prints the tag as text.
    function attrsOf(source) {
      const out = {}
      const pattern = /([A-Za-z_:][-A-Za-z0-9_:.]*)\s*=\s*("([^"]*)"|'([^']*)')/g
      let match
      while ((match = pattern.exec(String(source || ''))) !== null)
        out[match[1].toLowerCase()] = match[3] !== undefined ? match[3] : match[4]
      return out
    }

    // Whether a serialized subtree carries text of its own. A text node is a string; an element is
    // `[tag, attrs, …children]`. A reference to an earlier snapshot is not followed here: the caller
    // only makes a claim when every child is readable in place.
    function subtreeText(node) {
      if (typeof node === 'string') return node.trim() !== ''
      if (!Array.isArray(node) || Array.isArray(node[0]) || typeof node[0] !== 'string') return false
      for (let i = 2; i < node.length; i++) if (subtreeText(node[i])) return true
      return false
    }

    // Whether any child is a REFERENCE to an earlier snapshot (`[[snapshotIndex, nodeIndex]]`).
    // Playwright stores an unchanged subtree that way, so an element with a reference child has
    // content this reader cannot see — and no "no text, no children" claim may be made about it.
    function hasReferenceChild(node) {
      if (!Array.isArray(node)) return false
      for (let i = 2; i < node.length; i++) {
        const child = node[i]
        if (Array.isArray(child) && Array.isArray(child[0])) return true
      }
      return false
    }

    // The serialized element children of a node, in document order (references skipped).
    function elementChildren(node) {
      const out = []
      if (!Array.isArray(node)) return out
      for (let i = 2; i < node.length; i++) {
        const child = node[i]
        if (typeof child === 'string' || !Array.isArray(child)) continue
        if (Array.isArray(child[0]) || typeof child[0] !== 'string') continue
        out.push(child)
      }
      return out
    }

    // The first element in a serialized DOM tree with this tag and (when given) id or first class.
    // Playwright's snapshot serializes elements as `[tag, attrs, …children]`.
    function findElement(node, tag, id, cls) {
      if (typeof node === 'string' || !Array.isArray(node)) return null
      if (Array.isArray(node[0]) || typeof node[0] !== 'string') return null
      if (node[0].toLowerCase() === tag) {
        const attrs = node[1] && typeof node[1] === 'object' ? node[1] : {}
        const idMatch = id === '' || String(attrs.id || '') === id
        const classes = String(attrs.class || attrs.className || '').split(/\s+/)
        const classMatch = id !== '' || cls === '' || classes.indexOf(cls) !== -1
        if (idMatch && classMatch) return node
      }
      for (let i = 2; i < node.length; i++) {
        const deeper = findElement(node[i], tag, id, cls)
        if (deeper !== null) return deeper
      }
      return null
    }

    // A locator that RESOLVED whose box Playwright calls hidden. Playwright reports "hidden" for an
    // element with a zero-size box even when it is painted, so the interesting question is why the
    // box is empty — and the trace's own frame snapshot carries the element's children, the only
    // evidence the run would otherwise have to probe for (xr-molecule-flash-m197: `a.navbar-brand`
    // was 0x4 px because its only child was an <img> with no CSS size, and the note said only that
    // "the cause is in the page"; the run spent 4.5 minutes rasterising an SVG to PNG).
    // Only what the snapshot proves is reported: an inline display:none/visibility:hidden, a lone
    // <img> child, or a textless element with no children. Anything else says nothing.
    function hiddenBoxOf(message, frames) {
      if (!message) return null
      const text = String(message).replace(/\u001b\[[0-9;]*m/g, '')
      if (text.indexOf('strict mode violation') !== -1) return null
      if (!/Received:\s*hidden/.test(text) && text.indexOf('element is not visible') === -1) return null
      const resolved = /locator resolved to <([A-Za-z][\w:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/.exec(text)
      if (resolved === null) return null
      const tag = resolved[1].toLowerCase()
      const attrs = attrsOf(resolved[2])
      const id = attrs.id || ''
      const cls = String(attrs.class || attrs.className || '').split(/\s+/).filter(Boolean)[0] || ''
      const named = /Locator:\s*([^\n]+)/.exec(text)
      const reading = {
        locator: named !== null ? named[1].trim() : cls ? tag + '.' + cls : tag,
        tag: tag,
      }
      const snapshot = frames.length > 0 ? frames[frames.length - 1].snapshot : null
      const node = snapshot === null || snapshot === undefined ? null : findElement(snapshot, tag, id, cls)
      if (node === null) return null
      const own = node[1] && typeof node[1] === 'object' ? node[1] : {}
      if (typeof own.style === 'string' && own.style) reading.style = own.style.slice(0, 160)
      if (!subtreeText(node) && !hasReferenceChild(node)) {
        const children = elementChildren(node)
        if (children.length === 1 && children[0][0].toLowerCase() === 'img') {
          const image = children[0][1] && typeof children[0][1] === 'object' ? children[0][1] : {}
          reading.image = {}
          for (const key of ['src', 'width', 'height', 'style', 'alt']) {
            if (typeof image[key] === 'string' && image[key])
              reading.image[key] = image[key].slice(0, 120)
          }
          if (typeof image.class === 'string' && image.class) reading.image.className = image.class.slice(0, 120)
        } else if (children.length === 0) {
          reading.empty = true
        }
      }
      const hiddenStyle = /(?:^|;)\s*display\s*:\s*none|(?:^|;)\s*visibility\s*:\s*hidden/.test(
        typeof own.style === 'string' ? own.style : '',
      )
      if (!reading.image && !reading.empty && !hiddenStyle) return null
      return reading
    }

    // --- count assertions (xr-molecule-flash-m321) -------------------------------
    // A count assertion reports only numbers ("Expected: 3 / Received: 4"). The trace holds the rest:
    // `locator.count()` is a Frame.queryCount entry carrying params.selector and the result value,
    // `expect(locator).toHaveCount(n)` is a Frame.expect entry carrying the selector and the expected
    // number, and the failure snapshot is the page's DOM at that moment. Two things name the matched
    // elements: the `__playwright_target__` marks Playwright leaves on an assertion's own matches, and
    // a replay of the recorded selector in the browser's own DOM against the snapshot (resolved from
    // the project's Playwright; no hand-written CSS grammar). Everything else fails closed — a selector
    // the browser rejects, a missing browser, an unreadable snapshot, or a replay whose count disagrees
    // with the recorded one names no elements rather than inventing them.

    function stripAnsi(text) {
      return String(text || '').replace(/\u001b\[[0-9;]*m/g, '')
    }

    // The two numbers a count assertion prints, when the failure is one. A string assertion's
    // `Expected: "…"` and a comparison's `Expected: > 3` both parse to null.
    function countNumbersOf(message) {
      const text = stripAnsi(message)
      const expected = /Expected:\s*(\d+)\s*(?:\n|$)/.exec(text)
      const received = /Received:\s*(\d+)\s*(?:\n|$)/.exec(text)
      if (expected === null || received === null) return null
      return { expected: Number(expected[1]), received: Number(received[1]) }
    }

    // The locator a count assertion printed (`Locator:  locator('.card…')`), and its inner selector.
    function locatorInError(message) {
      const text = stripAnsi(message)
      const named = /Locator:\s*(locator\([^\n]*?\))\s*(?:\n|$)/.exec(text)
      if (named === null) return null
      const inner = /^locator\(\s*(['"`])([\s\S]*)\1\s*\)$/.exec(named[1])
      if (inner === null) return { locator: named[1], selector: null }
      return { locator: named[1], selector: inner[2] }
    }

    function cssClassesOf(node) {
      return String(node.attrs.class || '').split(/\s+/).filter(Boolean)
    }

    // The post-order node list Playwright's own `snapshotNodes` builds: text nodes in place, each
    // element pushed after its children. A subtree reference is not a node and is not followed here.
    function snapshotNodesOf(value) {
      const nodes = []
      const visit = function (n) {
        if (typeof n === 'string') { nodes.push(n); return }
        if (!Array.isArray(n) || typeof n[0] !== 'string') return
        for (let i = 2; i < n.length; i++) visit(n[i])
        nodes.push(n)
      }
      visit(value)
      return nodes
    }

    // The frame's own snapshots, in recording order — the list Playwright's subtree references index
    // into. Main frames only (the reader drops subframe snapshots), matched by frameId when present.
    function frameSnapshotsOf(frame, allFrames) {
      if (typeof frame.frameId === 'string' && frame.frameId !== '') {
        const same = allFrames.filter(function (f) { return f.frameId === frame.frameId })
        if (same.length > 0) return same
      }
      return allFrames.filter(function (f) { return f.context === frame.context && f.pageId === frame.pageId })
    }

    // One snapshot's DOM as { tag, attrs, children, parent } nodes, with subtree references expanded
    // against the frame's earlier snapshots (reference `[delta, nodeIndex]` = the snapshot `at - delta`,
    // exactly as the trace viewer resolves it). Null when any reference cannot be resolved or the tree
    // is too large: an incomplete snapshot is not evidence about the page.
    function resolvedSnapshotTree(frame, allFrames) {
      if (frame === undefined || frame === null) return null
      const tree = frame.snapshot
      if (tree === undefined || tree === null) return null
      const shown = frameSnapshotsOf(frame, allFrames)
      const index = shown.indexOf(frame)
      if (index < 0) return null
      let budget = 60000
      let readable = true
      const build = function (value, at, depth) {
        if (!readable) return null
        if (budget-- < 0 || depth > 80) { readable = false; return null }
        if (typeof value === 'string') return { tag: null, text: value, attrs: {}, children: [], parent: null }
        if (!Array.isArray(value)) { readable = false; return null }
        if (Array.isArray(value[0])) {
          const delta = typeof value[0][0] === 'number' ? value[0][0] : -1
          const nodeIndex = typeof value[0][1] === 'number' ? value[0][1] : -1
          const refAt = at - delta
          if (delta < 0 || refAt < 0 || refAt >= shown.length || nodeIndex < 0) { readable = false; return null }
          const earlier = shown[refAt].snapshot
          const nodes = earlier === undefined || earlier === null ? [] : snapshotNodesOf(earlier)
          if (nodeIndex >= nodes.length) { readable = false; return null }
          return build(nodes[nodeIndex], refAt, depth + 1)
        }
        if (typeof value[0] !== 'string') { readable = false; return null }
        const node = {
          tag: String(value[0]).toLowerCase(),
          attrs: value[1] && typeof value[1] === 'object' ? value[1] : {},
          children: [],
          parent: null,
        }
        for (let i = 2; i < value.length; i++) {
          const child = build(value[i], at, depth + 1)
          if (child === null) { readable = false; return null }
          child.parent = node
          node.children.push(child)
        }
        return node
      }
      const root = build(tree, index, 0)
      return readable ? root : null
    }

    // An element's own text, whitespace-collapsed and bounded. Script and style bodies are skipped, as
    // the trace viewer skips them: code is not what the page showed.
    function elementTextOf(node) {
      let out = ''
      const visit = function (n) {
        if (out.length > MAX_COUNT_TEXT) return
        if (typeof n.text === 'string') { out += n.text; return }
        if (n.tag === 'script' || n.tag === 'style') return
        for (const child of n.children) visit(child)
      }
      visit(node)
      return out.replace(/\s+/g, ' ').trim().slice(0, MAX_COUNT_TEXT)
    }

    // The element's ancestors, outermost first, for the row's "where it sits" (`body >
    // section.comments > div.card`).
    function elementPathOf(node) {
      const parts = []
      let at = node.parent
      while (at !== null && at.tag !== null && parts.length < MAX_COUNT_PATH_DEPTH) {
        const classes = cssClassesOf(at)
        parts.unshift(at.tag + (classes.length > 0 ? '.' + classes[0] : ''))
        at = at.parent
      }
      return parts.join(' > ').slice(0, 160)
    }

    function elementInForm(node) {
      let at = node.parent
      while (at !== null) {
        if (at.tag === 'form') return true
        at = at.parent
      }
      return false
    }

    function countMatchOf(node) {
      const match = { tag: node.tag }
      const classes = String(node.attrs.class || '').trim()
      if (classes) match.classes = classes.slice(0, 120)
      const text = elementTextOf(node)
      if (text) match.text = text
      const path = elementPathOf(node)
      if (path) match.path = path
      if (elementInForm(node)) match.inForm = true
      return match
    }

    // Every element carrying Playwright's own assertion-target mark, in document order.
    function targetElementsOf(root) {
      const out = []
      const visit = function (node) {
        if (node.tag === null) return
        if (Object.prototype.hasOwnProperty.call(node.attrs, '__playwright_target__')) out.push(node)
        for (const child of node.children) visit(child)
      }
      visit(root)
      return out
    }

    // The failure snapshot as HTML, so a real browser can parse it and answer the selector with the
    // standard DOMParser/querySelectorAll instead of a hand-written grammar. Each element carries its
    // node index, so a match maps back to the RECORDED element (text, classes, ancestors) rather than a
    // re-derivation. Bounded, and every unsupported shape fails the serialization instead of producing
    // a partial page: an incomplete DOM is not evidence about the page.
    const SNAPSHOT_NODE_ATTR = 'data-mol-snapshot-node'
    const SNAPSHOT_TAG = /^[a-z][a-z0-9-]*$/i
    const SNAPSHOT_ATTR = /^[-_A-Za-z][-_A-Za-z0-9:.]*$/
    const SNAPSHOT_VOID = {
      area: 1, base: 1, br: 1, col: 1, embed: 1, hr: 1, img: 1, input: 1, link: 1,
      meta: 1, param: 1, source: 1, track: 1, wbr: 1
    }
    function snapshotHtmlOf(root) {
      const nodes = []
      let html = ''
      let failed = false
      function append(text) {
        if (failed) return
        if (html.length + text.length > MAX_SNAPSHOT_HTML) { failed = true; return }
        html += text
      }
      function escapeText(text) {
        return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      }
      function escapeAttr(text) {
        return String(text).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')
      }
      function visit(node) {
        if (failed) return
        if (node.tag === null) { append(escapeText(node.text === undefined ? '' : node.text)); return }
        if (!SNAPSHOT_TAG.test(node.tag)) { failed = true; return }
        const index = nodes.length
        nodes.push(node)
        append('<' + node.tag)
        for (const name of Object.keys(node.attrs)) {
          if (!SNAPSHOT_ATTR.test(name) || name.toLowerCase() === SNAPSHOT_NODE_ATTR) continue
          const value = node.attrs[name]
          if (typeof value !== 'string') continue
          // A meta refresh is a navigation, not rendered content. The replay only needs the DOM the
          // failure snapshot shows, so it is dropped and the isolated context stays inert.
          if (node.tag === 'meta' && name.toLowerCase() === 'http-equiv' && /refresh/i.test(value)) continue
          append(' ' + name + '="' + escapeAttr(value) + '"')
        }
        append(' ' + SNAPSHOT_NODE_ATTR + '="' + index + '">')
        if (SNAPSHOT_VOID[node.tag]) {
          if (node.children.length > 0) { failed = true; return }
          return
        }
        for (const child of node.children) visit(child)
        append('</' + node.tag + '>')
      }
      visit(root)
      if (failed || html === '') return null
      // A snapshot rooted at <html> IS the document; anything else is body content.
      const documentHtml =
        root.tag === 'html' ? '<!doctype html>' + html
          : '<!doctype html><html><head></head><body>' + html + '</body></html>'
      return { nodes: nodes, documentHtml: documentHtml }
    }

    // Playwright, resolved from the project whose traces these are (the sandbox installs it for the e2e
    // run the trace came from). The trace reader itself stays dependency-free: when the module or the
    // recorded browser's executable cannot be resolved, the replay says so and names no elements.
    let playwrightModulePromise = null
    function playwrightModule() {
      if (playwrightModulePromise === null) {
        playwrightModulePromise = Promise.resolve().then(function () {
          const paths = []
          if (ROOT) paths.push(ROOT)
          paths.push(process.cwd())
          for (const name of ['playwright', '@playwright/test']) {
            try {
              return require(require.resolve(name, { paths: paths }))
            } catch (_error) {
              // Not installed under this name at the project root: try the next module.
            }
          }
          return null
        })
      }
      return playwrightModulePromise
    }

    // One browser per recorded engine, launched on the first selector replay and reused. A resolution
    // or launch failure is cached as null, so a project without the browser does not pay for it once per
    // trace.
    const replayBrowsers = {}
    function replayBrowserFor(name) {
      const engineName = name || 'chromium'
      if (replayBrowsers[engineName] === undefined) {
        replayBrowsers[engineName] = playwrightModule().then(function (pw) {
          if (pw === null) return null
          const engine = pw[engineName]
          if (!engine || typeof engine.launch !== 'function') return null
          try {
            return engine.launch({ headless: true, timeout: 10000 }).catch(function (_error) {
              // No executable for this engine: the replay reports unavailable, never a guess.
              return null
            })
          } catch (_error) {
            return null
          }
        })
      }
      return replayBrowsers[engineName]
    }
    function closeReplayBrowsers() {
      return Promise.all(Object.keys(replayBrowsers).map(function (name) {
        return replayBrowsers[name].then(function (browser) {
          if (browser === null) return null
          return browser.close().catch(function (_error) { return null })
        })
      }))
    }

    // Replay one selector against the recorded snapshot with the browser's own DOM. The context is
    // isolated and has JavaScript disabled (nothing in the snapshot can execute), is offline, and
    // aborts every request (nothing it references can be fetched). null = no browser available;
    // { unsupported: true } = the browser rejected the selector (a Playwright engine, chaining).
    async function replaySelector(selector, snapshot, browserName) {
      const browser = await replayBrowserFor(browserName)
      if (browser === null) return null
      let context = null
      try {
        context = await browser.newContext({
          javaScriptEnabled: false,
          offline: true,
          serviceWorkers: 'block',
        })
        await context.route('**/*', function (route) { return route.abort() })
        const page = await context.newPage()
        await page.setContent(snapshot.documentHtml, { waitUntil: 'domcontentloaded', timeout: 10000 })
        const found = await page.evaluate(function (args) {
          try {
            const elements = document.querySelectorAll(args.selector)
            const indices = []
            for (let i = 0; i < elements.length; i++) {
              indices.push(elements[i].getAttribute(args.marker))
            }
            return { ok: true, indices: indices }
          } catch (_error) {
            return { ok: false }
          }
        }, { selector: selector, marker: SNAPSHOT_NODE_ATTR })
        if (found === null || found === undefined || found.ok !== true || !Array.isArray(found.indices))
          return { unsupported: true }
        return { indices: found.indices }
      } catch (_error) {
        // The context could not hold the snapshot (launch failure, a malformed serialization): the
        // replay is unavailable for this assertion, and no element is named.
        return null
      } finally {
        if (context !== null) await context.close().catch(function (_error) { return null })
      }
    }

    // The count assertion this failure is, with the locator the trace recorded and the elements its
    // failure snapshot matched. Null when the failure is not a count, when no locator can be attributed
    // to it, or when both numbers cannot be read.
    async function countMismatchOf(failedError, frames, allFrames, queryCounts, frameExpects, failedStep, browserName) {
      const numbers = countNumbersOf(failedError)
      if (numbers === null) return null
      const assertionStart =
        failedStep && typeof failedStep.startTime === 'number' ? failedStep.startTime : null
      const recent = function (entry) {
        if (assertionStart === null) return true
        return entry.start <= assertionStart + 1000 && assertionStart - entry.start <= COUNT_LOOKBACK_MS
      }
      const named = locatorInError(failedError)
      let locator = null
      let selector = null
      let source = null
      if (named !== null && named.selector !== null) {
        locator = named.locator
        selector = named.selector
        source = 'assertion'
      }
      // expect(locator).toHaveCount(n): the trace records the selector and the expected number.
      if (locator === null) {
        const wanted = frameExpects
          .filter(function (entry) { return entry.expected === numbers.expected && recent(entry) })
          .sort(function (a, b) { return b.start - a.start })[0]
        if (wanted !== undefined) {
          locator = wanted.locator
          selector = wanted.selector
          source = 'assertion'
        }
      }
      // locator.count() then expect(count).toBe(n): the value the trace recorded IS the received one.
      if (locator === null) {
        const wanted = queryCounts
          .filter(function (entry) { return entry.value === numbers.received && recent(entry) })
          .sort(function (a, b) { return b.start - a.start })[0]
        if (wanted !== undefined) {
          locator = wanted.locator
          selector = wanted.selector
          source = 'locator-count'
        }
      }
      if (locator === null || source === null) return null
      const reading = {
        locator: locator.slice(0, 200),
        ...(selector === null ? {} : { selector: selector.slice(0, 200) }),
        expected: numbers.expected,
        received: numbers.received,
        source: source,
      }
      const tree = resolvedSnapshotTree(frames.length > 0 ? frames[frames.length - 1] : null, allFrames)
      if (tree === null) {
        reading.unreadable = 'no-snapshot'
        return reading
      }
      // Playwright marks an assertion's own matches in the snapshot recorded with it. Only a mark set
      // whose count IS the received count belongs to this assertion.
      const targets = targetElementsOf(tree)
      if (targets.length === numbers.received) {
        reading.matched = targets.slice(0, MAX_COUNT_MATCHES).map(countMatchOf)
        reading.matchedTotal = targets.length
        reading.matchedFrom = 'snapshot-targets'
        return reading
      }
      if (selector === null) {
        reading.unreadable = 'unsupported-selector'
        return reading
      }
      // The recorded selector is replayed against the recorded snapshot by the browser's own DOM: no
      // hand-written CSS grammar, and every standard selector the engine the test ran in supports.
      const snapshot = snapshotHtmlOf(tree)
      if (snapshot === null) {
        reading.unreadable = 'no-snapshot'
        return reading
      }
      const replay = await replaySelector(selector, snapshot, browserName)
      if (replay === null) {
        reading.unreadable = 'browser-unavailable'
        return reading
      }
      if (replay.unsupported) {
        reading.unreadable = 'unsupported-selector'
        return reading
      }
      const elements = []
      let broken = false
      for (const index of replay.indices) {
        const at = typeof index === 'string' ? Number(index) : NaN
        const node =
          Number.isInteger(at) && at >= 0 && at < snapshot.nodes.length ? snapshot.nodes[at] : null
        if (node === null || node.tag === null) { broken = true; break }
        elements.push(node)
      }
      // The replay is evidence only when it agrees, element for element, with the count the run
      // recorded; a stale or partial snapshot names nothing.
      if (broken || elements.length !== numbers.received) {
        reading.unreadable = 'count-mismatch'
        return reading
      }
      reading.matched = elements.slice(0, MAX_COUNT_MATCHES).map(countMatchOf)
      reading.matchedTotal = elements.length
      reading.matchedFrom = 'selector-replay'
      return reading
    }

    // A request/response body exactly as Playwright stored it: inline on the value, or in a resource
    // entry the value names. Bounded, and binary is dropped — a JSON body is what this is for, and a
    // multipart upload would print bytes.
    function bodyText(buf, entries, value, max) {
      if (!value || typeof value !== 'object') return ''
      const inline = typeof value.text === 'string' ? value.text : ''
      if (inline) return inline.slice(0, max)
      if (typeof value._file !== 'string') return ''
      const entry = entries.find(function (e) { return e.name === value._file })
      if (!entry) return ''
      const data = zipData(buf, entry)
      if (!data) return ''
      const text = data.toString('utf8').slice(0, max)
      return text.indexOf('\u0000') === -1 ? text : ''
    }

    // A websocket's content is a JSONL stream of frames (`{type, time, opcode, data}`), and the data
    // is the page's own message. The envelope is ~35 characters on every frame, so cutting the raw
    // stream lands inside it and never reaches the text that names a cause: xr-molecule-flash-m157's
    // Vite HMR error frame was `{"type":"receive","time":…,"opcode":1,"data":"{\"type\":\"error\",
    // \"err\":{\"message\":\"Cannot import non-asset file /styles.css which is inside /public …` and
    // every note stopped at `{"type":"error","err":{"message":"Cannot…`. Read the frames and print
    // what they carry — a Vite error's message, id and loc, or the JSON a frame sends — so the cut
    // lands in the message itself.
    function websocketText(raw) {
      const errors = []
      const others = []
      for (const line of String(raw).split('\n')) {
        if (!line.trim()) continue
        let frame
        try { frame = JSON.parse(line) } catch (e) { continue }
        if (!frame || typeof frame.data !== 'string') continue
        let data = frame.data
        try { data = JSON.parse(frame.data) } catch (e) { /* a text frame: print the data as it is */ }
        const err = data && typeof data === 'object' && data.type === 'error' ? data.err : null
        if (err && typeof err.message === 'string') {
          let text = 'vite error: ' + err.message
          if (err.id !== undefined && err.id !== null && err.id !== '')
            text += ' (id: ' + String(err.id) + ')'
          const loc = err.loc
          if (loc && typeof loc === 'object') {
            const file = typeof loc.file === 'string' && loc.file ? loc.file : String(err.id || '')
            text += ' (loc: ' + file +
              (typeof loc.line === 'number' ? ':' + loc.line + ':' + (typeof loc.column === 'number' ? loc.column : 0) : '') +
              ')'
          } else if (typeof loc === 'string' && loc) text += ' (loc: ' + loc + ')'
          errors.push(text)
        } else if (typeof data === 'string') others.push(data)
        else others.push(JSON.stringify(data))
      }
      return errors.concat(others).join(' ')
    }

    // What a request got back, as the note reads it: a websocket's frames are read as the messages
    // they carry (m157), every other request's body as stored.
    function gotText(buf, entries, r) {
      if (r.type !== 'websocket') return bodyText(buf, entries, r.content, MAX_BODY)
      const raw = bodyText(buf, entries, r.content, 8000)
      return (websocketText(raw) || raw).slice(0, MAX_WS)
    }

    // The boolean-valued fields a response body carries, however deeply its entity is wrapped
    // ({"profile":{…,"following":true}}) — what a read of the same field can contradict.
    // A body that does not parse (the trace read bounds what it keeps) names no field.
    function booleanFieldsOf(text) {
      let parsed
      try { parsed = JSON.parse(text) } catch (e) { return null }
      const out = {}
      function walk(value, depth) {
        if (depth > 4 || value === null || typeof value !== 'object') return
        if (Array.isArray(value)) {
          for (let i = 0; i < value.length; i++) walk(value[i], depth + 1)
          return
        }
        for (const key of Object.keys(value)) {
          const item = value[key]
          if (typeof item === 'boolean') {
            if (!Object.prototype.hasOwnProperty.call(out, key)) out[key] = item
          } else walk(item, depth + 1)
        }
      }
      walk(parsed, 0)
      return Object.keys(out).length > 0 ? out : null
    }

    // The resource a write acts on: its last path segment is the action (follow, favorite), so
    // /api/profiles/alice/follow is the resource a GET /api/profiles/alice reads.
    function resourceBaseOf(path) {
      const clean = String(path).split(/[?#]/)[0]
      const parts = clean.split('/').filter(function (segment) { return segment !== '' })
      if (parts.length === 0) return clean
      parts.pop()
      return '/' + parts.join('/')
    }

    let origin = ''
    function pathOf(url) {
      try {
        const parsed = new URL(url)
        return parsed.origin === origin ? parsed.pathname + parsed.search : url
      } catch (e) { return url }
    }
    function originOf(url) {
      try { return new URL(url).origin } catch (e) { return '' }
    }
    const SUITE_DIRS = ['e2e', 'specs', 'tests', 'test', '__tests__']
    function specPathOf(file) {
      const parts = file.split('/')
      for (let i = 0; i < parts.length - 1; i++) {
        if (SUITE_DIRS.indexOf(parts[i]) !== -1) return parts.slice(i).join('/')
      }
      const rel = path.relative(ROOT, file)
      return rel && rel.slice(0, 2) !== '..' ? rel : file
    }

    const found = []
    walk(ROOT, 5, found)
    found.sort(function (a, b) { return b.mtime - a.mtime })

    // A trace.zip holds ONE trace member per browser context the test used (1-trace.trace,
    // 3-trace.trace, …) beside the test runner's own test.trace. The archive ORDER of those members
    // is not the test's chronology: xr-molecule-flash-m160's helper context was written after the
    // primary page's, so the concatenation's last user action was the helper's editor click and the
    // last frame snapshot was /editor, while the assertion had failed on the primary page at
    // /profile/:username. Each member is read as its own context, and everything below attributes a
    // request, an action and a frame snapshot to the page and context that recorded it.
    function traceContextOf(name) {
      if (name === 'test.trace') return 'test'
      if (name === 'trace.trace') return '0'
      const m = /^(.+)-trace\.trace$/.exec(name)
      return m === null ? null : m[1]
    }
    function networkContextOf(name) {
      if (name === 'trace.network') return '0'
      const m = /^(.+)-trace\.network$/.exec(name)
      return m === null ? null : m[1]
    }

    // The reading is async only for the browser selector replay; every other fact is plain Node.
    async function main() {
    for (const one of found.slice(0, MAX_TRACES)) {
      let buf
      try { buf = fs.readFileSync(one.file) } catch (e) { continue }
      let entries
      try { entries = zipEntries(buf) } catch (e) { continue }
      const runner = []
      const contexts = []
      const contextById = {}
      function contextFor(id) {
        let ctx = contextById[id]
        if (!ctx) {
          ctx = { id: id, trace: [], network: [], requests: [], actions: [], frames: [] }
          contextById[id] = ctx
          contexts.push(ctx)
        }
        return ctx
      }
      for (const entry of entries) {
        const traceContext = traceContextOf(entry.name)
        if (traceContext === 'test') {
          runner.push.apply(runner, ndjson(zipData(buf, entry)))
          continue
        }
        if (traceContext !== null) {
          const ctx = contextFor(traceContext)
          ctx.trace.push.apply(ctx.trace, ndjson(zipData(buf, entry)))
          continue
        }
        const networkContext = networkContextOf(entry.name)
        if (networkContext !== null) {
          const ctx = contextFor(networkContext)
          ctx.network.push.apply(ctx.network, ndjson(zipData(buf, entry)))
        }
      }
      // The browser the test ran in, from the trace's own context-options: a selector replay uses the
      // same engine's DOM rather than assuming one. A trace that records none defaults to chromium.
      let browserName = ''
      for (const ctx of contexts) {
        for (const entry of ctx.trace) {
          if (entry && entry.type === 'context-options' && typeof entry.browserName === 'string' &&
            entry.browserName) {
            browserName = entry.browserName
            break
          }
        }
        if (browserName) break
      }
      const requestsAll = []
      for (const ctx of contexts) {
        for (const line of ctx.network) {
          if (!line || line.type !== 'resource-snapshot') continue
          const snapshot = line.snapshot || {}
          const request = snapshot.request || {}
          if (!request.url || !request.method) continue
          const response = snapshot.response || {}
          const type = String(snapshot._resourceType || '')
          if (!origin) origin = type === 'document' ? originOf(String(request.url)) : ''
        // What the request carried for CREDENTIALS — never the secret itself. A 401 on the app's own
        // API cannot be read without this: m148's favorite POST answered 401 with no Authorization
        // header at all, so the client never attached the token, and the note sent the run to the
        // API handler instead (xr-molecule-flash-m148 +29:18). Presence is recorded as a boolean and
        // only the scheme WORD (`Bearer`, `Token`) is kept; the value is a live credential and never
        // leaves the trace. A first word that does not parse as a scheme (`Authorization: <raw jwt>`)
        // is recorded as presence only, so a pasted token can never ride along as a "scheme".
        const headerList = Array.isArray(request.headers) ? request.headers : []
        const authHeader = headerList.find(function (h) {
          return h && typeof h.name === 'string' && /^authorization$/i.test(h.name)
        })
        const authValue =
          authHeader && typeof authHeader.value === 'string' ? String(authHeader.value).trim() : ''
        const authSpace = authValue.search(/\s/)
        const authWord = authSpace > 0 ? authValue.slice(0, authSpace) : ''
        const authScheme = /^[A-Za-z][A-Za-z0-9._~+/-]{0,23}$/.test(authWord) ? authWord : undefined
          const sentCookie = headerList.some(function (h) {
            return h && typeof h.name === 'string' && /^cookie$/i.test(h.name)
          })
          const parsed = {
            method: String(request.method).toUpperCase(),
            path: String(request.url).slice(0, MAX_URL),
            status: Number(response.status) || 0,
            failure: typeof response._failureText === 'string' ? response._failureText : undefined,
            type: type,
            sentAuthorization: authHeader !== undefined,
            authorization: authScheme,
            sentCookie: sentCookie,
            // The HAR entry carries the monotonic clock the trace's action entries use, so a request
            // can be attributed to the action that caused it (see `lastAction` below).
            startedAt: typeof snapshot._monotonicTime === 'number' ? snapshot._monotonicTime : undefined,
            durationMs: snapshot.time,
            responseWaitMs: snapshot.timings && snapshot.timings.wait,
            // HAR ssl is included in connect. Unknown phases (-1) are not added as negative time.
            waitOffsetMs: ['blocked', 'dns', 'connect', 'send'].reduce(function (sum, phase) {
              const ms = snapshot.timings && snapshot.timings[phase]
              return sum + (typeof ms === 'number' && ms > 0 ? ms : 0)
            }, 0),
            // The context member and the page ref the HAR entry records: a request made by the test's
            // helper context is not the failing page's, however late the archive wrote it (m160).
            context: ctx.id,
            pageId: typeof snapshot.pageref === 'string' ? snapshot.pageref : undefined,
            postData: request.postData,
            content: response.content,
          }
          ctx.requests.push(parsed)
          requestsAll.push(parsed)
        }
      }
      if (!origin) {
        const first = requestsAll.find(function (r) { return r.type === 'document' }) || requestsAll[0]
        origin = first ? originOf(first.path) : ''
      }
      for (const r of requestsAll) r.path = pathOf(r.path).slice(0, MAX_URL)
      // The page's own actions, timed. before/after pair on the call id, and only the LIBRARY
      // traces carry a class and a method (Frame.goto, Locator.fill); the test runner's own
      // trace times its hooks and fixtures with class Test, which is not a page action. Each action
      // keeps the context it came from and the page/frame its frame snapshot names, so the failing
      // assertion's own page can be selected below (m160).
      const actionsAll = []
      const framesAll = []
      // The count entries a failing assertion can be paired with (m321): `locator.count()` and
      // `expect(locator).toHaveCount(n)` are the two ways a test compares a selector's match count.
      const queryCounts = []
      const frameExpects = []
      // The readable locator a runner step names (`getByRole('button', { name: 'Post Comment' })`),
      // keyed by the step id the library trace repeats on the entry it recorded for that step.
      const locatorByStep = {}
      for (const entry of runner) {
        if (!entry || entry.type !== 'before') continue
        const params = entry.params && typeof entry.params === 'object' ? entry.params : {}
        if (typeof entry.stepId === 'string' && typeof params.locator === 'string' && params.locator)
          locatorByStep[entry.stepId] = params.locator
      }
      for (const ctx of contexts) {
        const ended = {}
        const callValues = {}
        for (const entry of ctx.trace) {
          if (entry && entry.type === 'after' && typeof entry.callId === 'string' && typeof entry.endTime === 'number')
            ended[entry.callId] = entry.endTime
          // A count's own answer, on the trace's clock: the `locator.count()` entry records
          // `result.value`, and that number is the "Received:" the failing assertion printed.
          if (entry && entry.type === 'after' && typeof entry.callId === 'string' &&
            entry.result && typeof entry.result.value === 'number')
            callValues[entry.callId] = entry.result.value
        }
        const pageByCall = {}
        for (const entry of ctx.trace) {
          if (!entry || entry.type !== 'frame-snapshot') continue
          const snap = entry.snapshot || {}
          if (typeof snap.callId === 'string' && typeof snap.pageId === 'string' && pageByCall[snap.callId] === undefined)
            pageByCall[snap.callId] = snap.pageId
          if (snap.isMainFrame === false) continue
          if (typeof snap.frameUrl !== 'string' || typeof snap.timestamp !== 'number') continue
          ctx.frames.push({
            url: pathOf(snap.frameUrl).slice(0, MAX_URL),
            at: snap.timestamp,
            context: ctx.id,
            pageId: typeof snap.pageId === 'string' ? snap.pageId : undefined,
            frameId: typeof snap.frameId === 'string' ? snap.frameId : undefined,
            // The snapshot's own DOM tree, kept by reference (the trace line already holds it). The
            // note reads its text only when it has to prove an awaited value was absent from the page
            // (m194's false "dropped before rendering" lead). Playwright serializes text nodes as
            // strings and elements as [tag, attrs, ...children].
            snapshot: snap.html,
          })
        }
        for (const entry of ctx.trace) {
          if (!entry || entry.type !== 'before') continue
          if (typeof entry.class !== 'string' || typeof entry.method !== 'string') continue
          if (entry.class === 'Test' || typeof entry.startTime !== 'number') continue
          const api = entry.class + '.' + entry.method
          const params = entry.params && typeof entry.params === 'object' ? entry.params : {}
          const filling = FILLING_ACTION.test(api)
          const action = {
            api: api,
            start: entry.startTime,
            end: typeof ended[entry.callId] === 'number' ? ended[entry.callId] : null,
            context: ctx.id,
            pageId: typeof entry.callId === 'string' ? pageByCall[entry.callId] : undefined,
            frameId: undefined,
            stepId: typeof entry.stepId === 'string' ? entry.stepId : undefined,
            ...(filling && typeof params.selector === 'string' ? { selector: params.selector } : {}),
            ...(filling && typeof params.value === 'string' ? { value: params.value } : {}),
          }
          if (action.pageId !== undefined) {
            for (const frame of ctx.frames) {
              if (frame.pageId !== action.pageId) continue
              action.frameId = frame.frameId
              break
            }
          }
          ctx.actions.push(action)
          // The entries a count assertion can be attributed to (m321). A `getByRole`-style locator is
          // readable only through the runner step's own `params.locator`; the library entry's
          // `params.selector` is the internal engine string, kept for the CSS replay.
          const locator =
            (typeof entry.stepId === 'string' ? locatorByStep[entry.stepId] : undefined) ||
            'locator(' + JSON.stringify(params.selector) + ')'
          const end = typeof ended[entry.callId] === 'number' ? ended[entry.callId] : null
          if (api === 'Frame.queryCount' && typeof params.selector === 'string') {
            queryCounts.push({
              start: entry.startTime,
              end: end,
              selector: params.selector,
              value: typeof callValues[entry.callId] === 'number' ? callValues[entry.callId] : undefined,
              locator: locator,
              pageId: action.pageId,
              stepId: action.stepId,
            })
          }
          if (
            api === 'Frame.expect' &&
            /count/i.test(String(params.expression || '')) &&
            typeof params.selector === 'string'
          ) {
            frameExpects.push({
              start: entry.startTime,
              end: end,
              selector: params.selector,
              expected: typeof params.expectedNumber === 'number' ? params.expectedNumber : undefined,
              locator: locator,
              pageId: action.pageId,
              stepId: action.stepId,
            })
          }
        }
        // Monotonic time, not archive order: two contexts interleave in the zip, and one context's
        // own actions still have to be read in the order the page performed them.
        ctx.actions.sort(function (a, b) { return a.start - b.start })
        ctx.frames.sort(function (a, b) { return a.at - b.at })
        for (const action of ctx.actions) actionsAll.push(action)
        for (const frame of ctx.frames) framesAll.push(frame)
      }
      // The step the runner itself reports as failed, and the location it names. The runner writes
      // the error on the failed step's `after` entry; taking the LAST step with a spec stack instead
      // named the afterEach's `context.close()` (m160's social.spec.ts:13) rather than the strict-mode
      // assertion at :90. The first error is the test's own failure — an afterEach that also fails
      // runs after it.
      let failedStepId = null
      let failedStep = null
      let failedEnd = null
      let failedError = ''
      let failureSpec = null
      let failureLine = 0
      let lastSpec = null
      let lastSpecLine = 0
      for (const entry of runner) {
        if (!entry) continue
        if (entry.type === 'after' && entry.error && typeof entry.callId === 'string' && failedStepId === null) {
          failedStepId = entry.callId
          failedEnd = typeof entry.endTime === 'number' ? entry.endTime : null
          failedError = messageOf(entry.error) || ''
        }
      }
      // The fallback location — the last step that names a spec — is read from every member, runner
      // and library alike: a trace written without a test.trace (a synthetic fixture, an older
      // Playwright) still names its spec on the library entries, and dropping that would leave the
      // row placeless.
      for (const traceEntries of [runner].concat(contexts.map(function (ctx) { return ctx.trace }))) {
        for (const entry of traceEntries) {
          if (!entry || entry.type !== 'before' || !Array.isArray(entry.stack)) continue
          for (const frame of entry.stack) {
            if (typeof frame.file !== 'string' || !/\.(?:spec|test)\.[cm]?[jt]sx?$/.test(frame.file)) continue
            lastSpec = specPathOf(frame.file)
            lastSpecLine = Number(frame.line) || 0
            break
          }
        }
      }
      if (failedStepId !== null) {
        for (const entry of runner) {
          if (!entry || entry.type !== 'before' || entry.callId !== failedStepId) continue
          failedStep = entry
          if (!Array.isArray(entry.stack)) break
          for (const frame of entry.stack) {
            if (typeof frame.file !== 'string' || !/\.(?:spec|test)\.[cm]?[jt]sx?$/.test(frame.file)) continue
            failureSpec = specPathOf(frame.file)
            failureLine = Number(frame.line) || 0
            break
          }
          break
        }
      }
      const spec = failureSpec !== null ? failureSpec : lastSpec
      const line = failureSpec !== null ? failureLine : lastSpecLine
      // The page the failing step ran on. The library trace records the runner's step id on every
      // action it performed for that step, and each action's frame snapshot carries its pageId — so
      // the failing assertion's page is the step's own page, never the last page any context left
      // behind (m160: the helper context's /editor won because its member came later in the zip).
      let failedPageIds = []
      if (failedStepId !== null) {
        for (const action of actionsAll) {
          if (action.stepId !== failedStepId || action.pageId === undefined) continue
          if (failedPageIds.indexOf(action.pageId) === -1) failedPageIds.push(action.pageId)
        }
        // A step with no library action of its own (a plain `page.waitForTimeout`, a runner-only
        // step) falls back to the actions that ran inside its own interval.
        if (failedPageIds.length === 0 && failedStep !== null && typeof failedStep.startTime === 'number') {
          for (const action of actionsAll) {
            if (action.pageId === undefined) continue
            if (action.start < failedStep.startTime - 1) continue
            if (failedEnd !== null && action.start > failedEnd + 1) continue
            if (failedPageIds.indexOf(action.pageId) === -1) failedPageIds.push(action.pageId)
          }
        }
      }
      let failedPage = failedPageIds.length === 1 ? failedPageIds[0] : null
      // A member with no action, request or frame is not a context the test used: Playwright writes
      // a trace entry for a context it opened and closed without a page, and counting that as a
      // second context would make every ordinary trace unattributable.
      const usedContexts = contexts.filter(function (ctx) {
        return ctx.actions.length > 0 || ctx.requests.length > 0 || ctx.frames.length > 0
      })
      // One context, one page: nothing to attribute, and no second context to merge.
      if (failedPage === null && usedContexts.length === 1) {
        const pages = []
        for (const frame of framesAll) {
          if (frame.pageId !== undefined && pages.indexOf(frame.pageId) === -1) pages.push(frame.pageId)
        }
        if (pages.length === 1) failedPage = pages[0]
      }
      let failedContext = null
      if (failedPage !== null) {
        for (const frame of framesAll) {
          if (frame.pageId !== failedPage) continue
          failedContext = frame.context
          break
        }
        if (failedContext === null) {
          for (const action of actionsAll) {
            if (action.pageId !== failedPage) continue
            failedContext = action.context
            break
          }
        }
        if (failedContext === null) {
          for (const r of requestsAll) {
            if (r.pageId !== failedPage) continue
            failedContext = r.context
            break
          }
        }
      }
      // Two used contexts and no identified page: the note makes no causal claim rather than
      // merging them (m160's rule). With one used context everything in it belongs to the test's page.
      const unattributed = failedPage === null && usedContexts.length > 1
      const actions = failedPage === null ? actionsAll : actionsAll.filter(function (a) { return a.pageId === failedPage })
      const frames = failedPage === null ? (usedContexts.length === 1 ? framesAll : []) : framesAll.filter(function (f) { return f.pageId === failedPage })
      let requests = failedPage === null ? requestsAll : requestsAll.filter(function (r) { return r.pageId === failedPage })
      // A trace whose HAR entries carry no page ref: the failing context's own requests are still
      // its page's, because a context in a test with one page has nowhere else to send them.
      if (failedPage !== null && requests.length === 0 && failedContext !== null)
        requests = requestsAll.filter(function (r) { return r.context === failedContext })
      // A `page.goto` that has no end time: the page never finished loading. When that is the
      // failure, a document subresource with no response is the reason — the navigation waits for
      // its stylesheets and scripts — and it is evidence, not the aborted noise a finished
      // navigation leaves behind (xr-molecule-flash-m135: three goto timeouts on a deployed app
      // where one 88 KB stylesheet fetch stalled 27 s, and the trace of each held the pending CSS).
      const navigationOpen = actions.some(function (a) { return /\.goto$/.test(a.api) && a.end === null })
      // The page shell's own requests (a service worker probe, a manifest, a font) are not the
      // failing step's dependencies: a 404 on one, or no response at all, is not a cause and takes
      // no row (xr-molecule-flash-m125 +29:33 — "GET /sw.js; GET /fonts/ionicons.woff" sent the
      // model to write a caching service worker into the app). A document's OWN stylesheet or
      // script is not shell noise: the navigation blocks on it.
      const SHELL_TYPE = { font: 1, image: 1, stylesheet: 1, script: 1, manifest: 1 }
      // The PWA worker's own hashed script (`/workbox-d8ed3718.js`), the manifest's touch icons
      // (`/icons/splash-*.svg`), the favicons and fonts: the shell's files. They are typed `other` or
      // `fetch` by the worker and the shell rather than `script`/`image`, so the type alone never
      // caught them — on xr-molecule-flash-m148 they took three of the note's four slots on every
      // failing test and pushed the register `POST /api/users` out.
      function shellPath(path) {
        var p = path
        try { p = new URL(path, 'http://trace.local').pathname } catch (e) { p = String(path).split(/[?#]/)[0] }
        return /^\/(?:sw|service-worker)\.js(?:[?#]|$)|\/manifest\.webmanifest(?:[?#]|$)|\/favicon[^/]*(?:[?#]|$)|\/fonts?\//.test(p) ||
          /^\/(?:assets|@vite|__mol)\//.test(p) ||
          /^\/workbox-[^/]*\.js(?:[?#]|$)/.test(p) ||
          /^\/icons\//.test(p) ||
          /^\/(?:apple-touch-icon|og-image|splash)[^/]*(?:[?#]|$)/.test(p)
      }
      function shellRequest(r) {
        if (r.type === 'document') return false
        return SHELL_TYPE[r.type] === 1 || shellPath(r.path)
      }
      // The shell requests that stay noise even when they never finished: the PWA worker, the
      // manifest, a favicon, a font, the worker's own script and the manifest's icons. A pending
      // `/assets/*.css` is NOT one of these — the navigation blocks on it (m135).
      function incidentalShell(r) {
        if (r.type === 'document') return false
        if (r.type === 'font' || r.type === 'manifest') return true
        var p = r.path
        try { p = new URL(r.path, 'http://trace.local').pathname } catch (e) { p = String(r.path).split(/[?#]/)[0] }
        return /^\/(?:sw|service-worker)\.js(?:[?#]|$)|\/manifest\.webmanifest(?:[?#]|$)|\/favicon[^/]*(?:[?#]|$)|\/fonts?\//.test(p) ||
          /^\/workbox-[^/]*\.js(?:[?#]|$)/.test(p) ||
          /^\/icons\//.test(p) ||
          /^\/(?:apple-touch-icon|og-image|splash)[^/]*(?:[?#]|$)/.test(p)
      }
      // The request's identity for the loop count and the action's own list: the path without its
      // query, so 2,106 GETs of the same article are ONE group.
      function requestPathOf(r) {
        return String(r.path).split(/[?#]/)[0]
      }
      // Method+path repeated at least LOOP_REPEATS times by ONE page: a render loop, not a retry
      // (m215). Counted over every network entry of the failing page, BEFORE the per-trace cap and
      // dedupe, so the note can name the real number instead of the four copies the cap kept.
      function repeatedOf(list) {
        const groups = {}
        const order = []
        for (const r of list) {
          if (shellRequest(r)) continue
          const p = requestPathOf(r)
          const key = r.method + ' ' + p
          let group = groups[key]
          if (group === undefined) {
            group = { method: r.method, path: p, count: 0, status: r.status, type: r.type || undefined, first: undefined, last: undefined }
            groups[key] = group
            order.push(key)
          }
          group.count += 1
          group.status = r.status
          if (typeof r.startedAt === 'number') {
            if (group.first === undefined || r.startedAt < group.first) group.first = r.startedAt
            if (group.last === undefined || r.startedAt > group.last) group.last = r.startedAt
          }
        }
        const out = []
        for (const key of order) {
          const group = groups[key]
          if (group.count < LOOP_REPEATS) continue
          out.push({
            method: group.method,
            path: group.path,
            count: group.count,
            ...(group.status > 0 ? { status: group.status } : {}),
            ...(group.type ? { type: group.type } : {}),
            ...(group.first !== undefined && group.last !== undefined
              ? { ms: Math.max(0, Math.round(group.last - group.first)) }
              : {}),
          })
        }
        out.sort(function (a, b) { return b.count - a.count })
        return out.slice(0, 3)
      }
      // One entry per method+path, in recording order: a loop's four copies are one line in the row.
      function dedupeByPath(list) {
        const seen = {}
        const out = []
        for (const r of list) {
          const key = r.method + ' ' + requestPathOf(r)
          if (seen[key] === true) continue
          seen[key] = true
          out.push(r)
        }
        return out
      }
      // A failed request: a 4xx/5xx, or no response at all WITH Playwright's error text (a refused
      // connection). No response and no text is an aborted/pending request, not a failure. A 404 on
      // the page shell is excepted, for the reason above.
      function failedRequest(r) {
        if (shellRequest(r) && r.status === 404) return false
        return r.status >= 400 || (r.status <= 0 && typeof r.failure === 'string')
      }
      // No response and no error text at all — still in flight when the test ended.
      function neverFinished(r) {
        return r.status <= 0 && typeof r.failure !== 'string'
      }
      // Whether a request can lead a row: it got an answer (or failed for its own recorded reason),
      // and it is the app's own call — a fetch/xhr of the page, or its document — never the page
      // shell's own probe (a refused `/sw.js` is not the step's request — m125 +29:33).
      //
      // It ranks the requests the test's last action caused (see `lastAction` below), and it is the
      // whole rule on a trace with no action clock (the fallback lead: the page's LAST call to the
      // app's own origin, else the document load). That fallback is right for a click that changed
      // nothing — xr-molecule-flash-m135 clicked Follow and sent a DELETE (its `following` state was
      // stale) — and wrong for an assertion after a navigation (m148), which is why the action's
      // clock, when the trace has one, decides.
      //
      // Never a request that is still in flight (no response, no error text): it says nothing about
      // what came back, and the note has its own honest row for it (m112 +30:45).
      function leadCandidate(r) {
        if (r.status <= 0 && typeof r.failure !== 'string') return false
        if (r.type === 'document') return true
        if (r.type !== 'fetch' && r.type !== 'xhr') return false
        // The request the page makes for its own shell is not the step's (m125 +29:33). The recorded
        // path can be an absolute URL when the probe's origin differs from the document's, so judge
        // its pathname.
        var p = r.path
        try { p = new URL(r.path, 'http://trace.local').pathname } catch (e) { p = String(r.path).split(/[?#]/)[0] }
        return !shellPath(p)
      }
      // The test's LAST user action before the failing assertion, and the requests it caused.
      //
      // The old lead was "the page's LAST call to the app's own origin", which is right for a click
      // that changed nothing (m135) and wrong for an assertion after a navigation: the last call
      // belongs to the page the app landed on (xr-molecule-flash-m148's `GET /api/tags` on Home),
      // not to the action the test took. The trace records both clocks — the action's `startTime`
      // and each HAR entry's `_monotonicTime` — so the requests that started after the last action
      // are exactly the ones it caused, and the register `POST /api/users` (answered 201, the page
      // then rendering signed-out) leads instead of the Home page's own fetch.
      const USER_ACTION = /\.(?:click|dblclick|tap|fill|press|pressSequentially|selectOption|check|uncheck|setInputFiles|goto|type)$/
      const userActions = actions.filter(function (a) { return USER_ACTION.test(a.api) })
      // With two contexts and no identified page there is no causal claim to make: the last action
      // of the concatenation could belong to the helper's page (m160).
      const lastAction = unattributed || userActions.length === 0 ? null : userActions[userActions.length - 1]
      // A request the action caused started after it (a millisecond of clock slack) and before the
      // assertion — which is everything later in the trace. A request that started before it is the
      // page's own load, not the action's; the page shell's files are never the step's, except a
      // document subresource the open navigation is waiting on (m135).
      function causedIndexes(action) {
        const out = []
        for (let i = 0; i < requests.length; i++) {
          const r = requests[i]
          if (typeof r.startedAt !== 'number' || r.startedAt < action.start - 1) continue
          if (shellRequest(r) && !(navigationOpen && neverFinished(r) && !incidentalShell(r))) continue
          out.push(i)
        }
        return out
      }
      // API requests first, then the navigation the page made; a stalled asset outranks both when the
      // navigation it belongs to never finished (m135's goto timeout was waiting on the CSS).
      function causedOrder(indexes) {
        const stalled = []
        const apiCalls = []
        const documents = []
        const other = []
        for (const i of indexes) {
          const r = requests[i]
          if (r.type === 'document') documents.push(i)
          else if (navigationOpen && neverFinished(r) && !incidentalShell(r)) stalled.push(i)
          else if (r.type === 'fetch' || r.type === 'xhr') apiCalls.push(i)
          else other.push(i)
        }
        return stalled.concat(apiCalls, documents, other)
      }
      const actionIndexes = lastAction === null ? [] : causedOrder(causedIndexes(lastAction))
      // Both the action's own requests and a 4xx from the app's own API keep what the page sent and
      // what came back. The action's requests keep the RESPONSE whatever its status — an answered
      // `POST /api/users → 201` and its body is the fact that explains a signed-out page.
      for (const i of actionIndexes) {
        const r = requests[i]
        const sent = bodyText(buf, entries, r.postData, MAX_BODY)
        const got = gotText(buf, entries, r)
        if (sent) r.sent = sent
        if (got) r.got = got
      }
      for (const r of requests) {
        if (r.status < 400 || r.status >= 500) continue
        if (/^https?:/i.test(r.path)) continue
        const sent = bodyText(buf, entries, r.postData, MAX_BODY)
        const got = gotText(buf, entries, r)
        if (sent) r.sent = sent
        if (got) r.got = got
      }
      // The text a frame snapshot SHOWED, so a page that still carried the awaited value is never
      // described as having dropped it. Playwright serializes the DOM as strings (text nodes) and
      // [tag, attrs, ...children] elements, with a subtree reference ([delta, nodeIndex]) to a node an
      // EARLIER snapshot of the same frame carried — the reference is relative to this snapshot's own
      // index in the frame's list, which is how the trace viewer resolves it (`snapshotIndex - delta`).
      // `script`/`style` bodies are skipped, as the trace viewer skips them: code is not what the page
      // showed. Null when the snapshot is absent or a reference cannot be resolved — an unreadable
      // snapshot proves nothing.
      function snapshotShowed(frame) {
        const tree = frame.snapshot
        if (tree === undefined || tree === null) return null
        const shown = frameSnapshotsOf(frame, framesAll)
        const index = shown.indexOf(frame)
        const out = []
        let visited = 0
        let readable = true
        const visit = function (n) {
          if (++visited > 400000) { readable = false; return }
          if (typeof n === 'string') { out.push(n); return }
          if (!Array.isArray(n)) return
          if (Array.isArray(n[0])) {
            const ref = n[0]
            const at = Array.isArray(ref) && typeof ref[0] === 'number' ? ref[0] : -1
            const node = Array.isArray(ref) && typeof ref[1] === 'number' ? ref[1] : -1
            const refAt = index - at
            const earlier = at >= 0 && refAt >= 0 && refAt < shown.length && shown[refAt].snapshot != null ? shown[refAt].snapshot : null
            const nodes = earlier === null ? [] : snapshotNodesOf(earlier)
            if (node < 0 || node >= nodes.length) { readable = false; return }
            visit(nodes[node])
            return
          }
          if (typeof n[0] !== 'string') return
          const name = n[0].toUpperCase()
          if (name === 'SCRIPT' || name === 'STYLE') return
          for (let i = 2; i < n.length; i++) visit(n[i])
        }
        visit(tree)
        return readable ? out.join('') : null
      }
      // The text the failing assertion waited for, and a response the SAME page received that carried
      // it (m169). The assertion's own error names the text; the network log says whether it ever
      // reached the browser. Only an answered fetch/xhr can say the API returned it — a 4xx body is an
      // error message, not data. The most focused response wins (smallest body): an articles list also
      // carries tag names in its `tagList`, while the tags response is the collection whose membership
      // the assertion tests.
      //
      // The text must be a VALUE the response held, not a substring of one (m208): a one-character
      // awaited text ("2", the page link the pagination assertion waits for) occurs inside every
      // `pag…` tag name, and the note led with "The response GET /api/tags contained \"2\"." while the
      // row that explained the failure said the page size was 20. {@link responseCarriesText} decides,
      // and when no response holds it that way no response is named.
      //
      // The "page drops it before rendering" claim is made only when the trace PROVES it: a successful
      // GET of the collection that STARTED AFTER the last navigation, and the awaited text absent from
      // the page's own failure snapshot. A creation POST says nothing about what a collection render
      // drops — m194's button failure was labelled missing while its title was on the page and the
      // only carrier was `POST /api/articles` — and a snapshot that still shows the text says the
      // opposite. Without that proof the note only says a response contained the text.
      const waitedText = waitedTextOf(failedError)
      let missingText = null
      if (waitedText !== null && !unattributed) {
        let lastNavigation = null
        for (const a of actions) {
          if (!/\.(?:goto|reload|goBack|goForward)$/.test(a.api)) continue
          if (lastNavigation === null || a.start > lastNavigation) lastNavigation = a.start
        }
        let best = null
        let bestGet = null
        for (const r of requests) {
          if (r.type !== 'fetch' && r.type !== 'xhr') continue
          if (r.status < 200 || r.status >= 400) continue
          const got = gotText(buf, entries, r)
          if (!got || !responseCarriesText(got, waitedText)) continue
          if (best === null || got.length < best.got.length) best = { request: r, got: got }
          // The collection read the claim may rest on: a GET that started after the last navigation
          // (a request that started before it belongs to the page load, not to the failure).
          if (r.method !== 'GET') continue
          if (lastNavigation === null || typeof r.startedAt !== 'number' || r.startedAt <= lastNavigation) continue
          if (bestGet === null || got.length < bestGet.got.length) bestGet = { request: r, got: got }
        }
        if (best !== null) {
          const named = bestGet === null ? best : bestGet
          let dropped = false
          if (bestGet !== null && frames.length > 0) {
            const shown = snapshotShowed(frames[frames.length - 1])
            dropped = shown !== null && shown.indexOf(waitedText) === -1
          }
          missingText = {
            text: waitedText,
            method: named.request.method,
            path: named.request.path,
            ...(dropped ? { dropped: true } : {}),
          }
        }
      }
      // A visibility failure whose element RESOLVED but has an empty box: the snapshot's own DOM says
      // what the element is made of, so the note names the cause instead of sending the run at the
      // selector (m197 — an <img> with no CSS size collapsed inside its link).
      const hiddenBox = hiddenBoxOf(failedError, frames)
      // A count assertion whose locator and matched elements the trace itself holds (m321): the
      // locator from `locator.count()`/`toHaveCount`, the elements from the failure snapshot.
      const countMismatch = await countMismatchOf(
        failedError, frames, framesAll, queryCounts, frameExpects, failedStep, browserName
      )
      function wire(r) {
        return {
          method: r.method,
          path: r.path,
          status: r.status,
          failure: r.failure,
          ...(r.sent ? { sent: r.sent } : {}),
          ...(r.got ? { got: r.got } : {}),
          type: r.type || undefined,
          // The trace's own clock, so the note can tell a request the navigation was waiting on from
          // one that was already pending before it started (m135/m153).
          ...(typeof r.startedAt === 'number' ? { startedAt: r.startedAt } : {}),
          ...(r.sentAuthorization ? { sentAuthorization: true } : {}),
          ...(r.authorization ? { authorization: r.authorization } : {}),
          ...(r.sentCookie ? { sentCookie: true } : {}),
          ...(r.context ? { context: r.context } : {}),
          ...(r.pageId ? { pageId: r.pageId } : {}),
        }
      }
      // The failing page's own frame snapshots, timed: what the page showed when the action ran, and
      // where it ended up. They are the snapshots of the assertion's page only — another context's
      // editor page is not where this page went (m160) — and they are ordered by the trace's clock.
      let last = null
      if (lastAction !== null) {
        let pageBefore
        for (const frame of frames) { if (frame.at <= lastAction.start) pageBefore = frame.url }
        if (pageBefore === undefined && frames.length > 0) pageBefore = frames[0].url
        const pageAfter = frames.length > 0 ? frames[frames.length - 1].url : undefined
        last = {
          api: lastAction.api,
          start: lastAction.start,
          end: lastAction.end,
          requests: dedupeByPath(actionIndexes.map(function (i) { return requests[i] })).slice(0, MAX_NOTE).map(function (r) { return wire(r) }),
          ...(pageBefore === undefined ? {} : { pageBefore: pageBefore }),
          ...(pageAfter === undefined ? {} : { pageAfter: pageAfter }),
        }
      }
      // The lead stays for traces that carry no action clock: the last answered fetch/xhr, else the
      // document. With an action, its first answered request is the lead.
      let lead = null
      for (const i of actionIndexes) {
        if (leadCandidate(requests[i])) { lead = wire(requests[i]); break }
      }
      // The fallback lead stays for traces with no action clock. With an action, only a request it
      // caused is the lead; an action that sent none leaves the page's own load to the row's
      // "also answered" bucket, not to a lead that would hide it. With two contexts and no identified
      // page there is no causal lead at all (m160).
      if (!unattributed && lead === null && lastAction === null) {
        let leadIndex = -1
        for (let i = requests.length - 1; i >= 0; i--) {
          const r = requests[i]
          if ((r.type === 'fetch' || r.type === 'xhr') && leadCandidate(r)) { leadIndex = i; break }
        }
        if (leadIndex === -1) {
          for (let i = requests.length - 1; i >= 0; i--) {
            if (requests[i].type === 'document' && leadCandidate(requests[i])) { leadIndex = i; break }
          }
        }
        if (leadIndex !== -1) {
          const r = requests[leadIndex]
          const sent = bodyText(buf, entries, r.postData, MAX_BODY)
          const got = gotText(buf, entries, r)
          lead = wire(r)
          if (sent) lead.sent = sent
          if (got) lead.got = got
        }
      }
      // A write that answered a boolean field and a LATER GET of the same resource that answered the
      // opposite — the read route never saw the viewer (m181's follow: the write answered
      // {"following":true}, the next profile GET answered false). Both bodies are the trace's own
      // facts; the note leads with them and sends the run to the route's middleware, not the page.
      function readContradictionOf() {
        const writes = []
        for (let i = 0; i < requests.length; i++) {
          const r = requests[i]
          if (!/^(?:POST|PUT|PATCH|DELETE)$/.test(r.method)) continue
          if (r.status < 200 || r.status >= 300) continue
          if (r.type !== 'fetch' && r.type !== 'xhr') continue
          writes.push({ index: i, request: r })
        }
        for (let w = 0; w < writes.length; w++) {
          const write = writes[w].request
          const writeGot = gotText(buf, entries, write)
          const writeFields = writeGot ? booleanFieldsOf(writeGot) : null
          if (!writeFields) continue
          const base = resourceBaseOf(write.path)
          let read = null
          let readFields = null
          for (let j = writes[w].index + 1; j < requests.length; j++) {
            const candidate = requests[j]
            if (candidate.method !== 'GET') continue
            if (candidate.status < 200 || candidate.status >= 300) continue
            if (candidate.type !== 'fetch' && candidate.type !== 'xhr') continue
            // The same page only: another context's read is not this page's answer.
            if (candidate.pageId !== undefined && write.pageId !== undefined &&
              candidate.pageId !== write.pageId) continue
            if (candidate.context !== undefined && write.context !== undefined &&
              candidate.context !== write.context) continue
            // LATER, on the trace's own clock when it recorded one.
            if (typeof candidate.startedAt === 'number' && typeof write.startedAt === 'number' &&
              candidate.startedAt <= write.startedAt) continue
            if (String(candidate.path).split(/[?#]/)[0] !== base) continue
            const got = gotText(buf, entries, candidate)
            const fields = got ? booleanFieldsOf(got) : null
            if (!fields) continue
            read = candidate
            readFields = fields
            break
          }
          if (read === null || readFields === null) continue
          for (const key of Object.keys(writeFields)) {
            if (!Object.prototype.hasOwnProperty.call(readFields, key)) continue
            if (readFields[key] === writeFields[key]) continue
            write.got = writeGot
            read.got = gotText(buf, entries, read)
            return {
              field: key,
              writeValue: writeFields[key],
              readValue: readFields[key],
              write: wire(write),
              read: wire(read),
            }
          }
        }
        return null
      }
      const readContradiction = readContradictionOf()
      const failing = []
      const api = []
      const pending = []
      const rest = []
      for (let i = 0; i < requests.length; i++) {
        const r = requests[i]
        // An answered/aborted shell request is no evidence at all — do not spend a kept row on it.
        // The exception is a document subresource that never finished while the navigation was
        // still open: that IS what the timeout waited on.
        if (shellRequest(r) && !failedRequest(r) && !(navigationOpen && neverFinished(r) && !incidentalShell(r))) continue
        if (failedRequest(r)) failing.push(i)
        else if (r.type === 'fetch' || r.type === 'xhr' || r.type === 'document') api.push(i)
        else if (navigationOpen && neverFinished(r)) pending.push(i)
        else rest.push(i)
      }
      // The action's own requests are kept whatever the cap: they are the row's first line.
      const actionSet = new Set(actionIndexes)
      const keep = failing.slice(-MAX_REQUESTS).concat(actionIndexes.slice(0, MAX_NOTE))
        .concat(api.slice(-MAX_REQUESTS))
        .concat(pending.slice(-MAX_REQUESTS)).concat(rest.slice(-2))
      const chosen = []
      const seen = new Set()
      for (const i of keep.sort(function (a, b) {
        function rank(index) {
          if (failedRequest(requests[index])) return 0
          return actionSet.has(index) ? 1 : 2
        }
        const left = rank(a)
        const right = rank(b)
        return left === right ? a - b : left - right
      })) {
        const r = requests[i]
        const key = r.method + ' ' + r.path + ' ' + r.status
        if (seen.has(key)) continue
        seen.add(key)
        chosen.push(wire(r))
      }
      const consoleErrors = []
      const consoleSignals = []
      const consoleWarnings = []
      // The console lines of the page the assertion ran on; with no identified page, of every context.
      const consoleTraces =
        failedContext === null
          ? contexts.map(function (ctx) { return ctx.trace })
          : contexts.filter(function (ctx) { return ctx.id === failedContext }).map(function (ctx) { return ctx.trace })
      for (const traceEntries of consoleTraces) {
        for (const entry of traceEntries) {
          if (!entry) continue
          if (entry.type === 'console' && typeof entry.text === 'string') {
            if (entry.messageType === 'error') consoleErrors.push(entry.text)
            else if (consoleSignal(entry.text)) consoleSignals.push(entry.text)
            else if (entry.messageType === 'warning' || entry.messageType === 'warn')
              consoleWarnings.push(entry.text)
          } else if (entry.type === 'event' && entry.method === 'pageError') {
            const message = messageOf(entry.params)
            if (message) consoleErrors.push(message)
          }
        }
      }
      // Evidence from the OTHER browser contexts the test opened — kept apart from the failing page's
      // requests and labelled as set-up work, never as the failing action's effect (m160).
      const otherContexts = []
      if (failedContext !== null) {
        for (const ctx of usedContexts) {
          if (ctx.id === failedContext) continue
          const picked = []
          for (const r of ctx.requests) {
            if (shellRequest(r)) continue
            const sent = bodyText(buf, entries, r.postData, MAX_BODY)
            const got = gotText(buf, entries, r)
            if (sent) r.sent = sent
            if (got) r.got = got
            picked.push(r)
          }
          if (picked.length === 0 && ctx.actions.length === 0) continue
          // Failures first, then by the trace's clock: a 401 from the helper context is worth naming
          // even when its later answered calls would fill the bound.
          picked.sort(function (a, b) {
            const left = failedRequest(a) ? 0 : 1
            const right = failedRequest(b) ? 0 : 1
            return left === right ? (a.startedAt || 0) - (b.startedAt || 0) : left - right
          })
          otherContexts.push({ context: ctx.id, requests: picked.slice(0, MAX_NOTE).map(wire) })
        }
      }
      // Chromium reports every failed request as a console error too; where the page logged something
      // of its own about it, that is the line worth reading. Errors lead, then the lines that name a
      // session decision or come from a molecule package (m148), then any other warning — the browser's
      // resource error is last, because it is evidence of a failed request, not of a cause, and the
      // platform's own package saying "logging out" must not be ranked below it.
      const specific = consoleErrors.filter(function (text) { return !/^Failed to load resource/.test(text) })
      const keptConsole = specific.concat(consoleSignals, consoleWarnings)
      if (specific.length === 0) keptConsole.push.apply(keptConsole, consoleErrors)
      if (
        chosen.length === 0 &&
        keptConsole.length === 0 &&
        actions.length === 0 &&
        hiddenBox === null &&
        countMismatch === null
      )
        continue
      // Counted over the page's EVERY network entry, before the cap and dedupe above (m215).
      const repeated = repeatedOf(requests)
      // Only an actual whole-test timeout pays for attribution. The runner and HAR entries are
      // from THIS archive, never a later retry, another test, source text or a suite's title.
      function timeoutTimingOf() {
        const timeout = runner.map(function (entry) {
          return entry && entry.type === 'error' ? /Test timeout of (\d+)ms exceeded/.exec(messageOf(entry) || '') : null
        }).find(Boolean)
        if (!timeout) return null
        const budget = Number(timeout[1])
        const clock = runner.find(function (entry) {
          return entry && entry.type === 'context-options' && Number.isFinite(entry.monotonicTime)
        })
        if (!clock || !(budget > 0)) return null
        const start = clock.monotonicTime, end = start + budget
        const browserActions = actionsAll.filter(function (action) {
          return /^(?:Frame|Page|Locator)\./.test(action.api) && action.start >= start && action.start < end
        })
        const last = browserActions.sort(function (a, b) { return b.start - a.start })[0]
        // A locator waiting through a large part of the budget is still an app/test diagnosis.
        if (!last || last.start < end - budget * 0.2 || repeated.length) return null
        if (requestsAll.some(failedRequest) || contexts.some(function (ctx) {
          return ctx.trace.some(function (entry) { return entry && entry.type === 'event' && entry.method === 'pageError' })
        })) return null
        const measured = requestsAll.filter(function (r) {
          return (r.type === 'fetch' || r.type === 'xhr' || r.type === 'document') &&
            r.status >= 200 && r.status < 400 && Number.isFinite(r.startedAt) &&
            typeof r.responseWaitMs === 'number' && Number.isFinite(r.responseWaitMs) && r.responseWaitMs >= 0 &&
            typeof r.durationMs === 'number' && Number.isFinite(r.durationMs) && r.durationMs >= r.responseWaitMs &&
            r.waitOffsetMs + r.responseWaitMs <= r.durationMs + 1 &&
            r.startedAt >= start && r.startedAt + r.durationMs <= end
        })
        const intervals = measured.map(function (r) {
          return [r.startedAt + r.waitOffsetMs, Math.min(end, r.startedAt + r.waitOffsetMs + r.responseWaitMs)]
        }).filter(function (span) { return span[1] > span[0] }).sort(function (a, b) { return a[0] - b[0] })
        let total = 0, through = start
        for (const span of intervals) {
          total += Math.max(0, span[1] - Math.max(through, span[0]))
          through = Math.max(through, span[1])
        }
        const slowest = measured.sort(function (a, b) { return b.responseWaitMs - a.responseWaitMs }).slice(0, 3)
        if (total < budget * 0.5 || !slowest.length || slowest[0].responseWaitMs < 1000) return null
        return {
          budgetMs: budget,
          responseWaitMs: Math.round(total),
          slowest: slowest.map(function (r) {
            return { method: r.method, path: r.path.split(/[?#]/)[0], status: r.status,
              waitMs: Math.round(r.responseWaitMs), totalMs: Math.round(r.durationMs) }
          }),
        }
      }
      const timeoutTiming = timeoutTimingOf()
      process.stdout.write('TRACE ' + JSON.stringify({
        dir: path.relative(ROOT, path.dirname(one.file)),
        spec: spec,
        line: line,
        lead: lead,
        lastAction: last,
        // Failures first, per the sort above; the keep-window is the HEAD of that order. Taking the
        // tail here dropped every failed request as soon as a page made more than MAX_REQUESTS of them
        // plus the answered ones (xr-molecule-flash-m112's note listed only -1s and 200s).
        requests: chosen.slice(0, MAX_REQUESTS),
        ...(timeoutTiming === null ? {} : { timeoutTiming: timeoutTiming }),
        ...(repeated.length === 0 ? {} : { repeated: repeated }),
        ...(missingText === null ? {} : { missingText: missingText }),
        ...(readContradiction === null ? {} : { readContradiction: readContradiction }),
        ...(hiddenBox === null ? {} : { hiddenBox: hiddenBox }),
        ...(countMismatch === null ? {} : { countMismatch: countMismatch }),
        console: keptConsole.slice(0, MAX_CONSOLE).map(function (text) { return text.slice(0, 300) }),
        actions: actions.slice(-MAX_ACTIONS),
        ...(unattributed ? { unattributed: true } : {}),
        ...(otherContexts.length > 0 ? { otherContexts: otherContexts } : {}),
      }) + '\n')
    }
    }

    main().catch(function (error) {
      process.stderr.write('trace read failed: ' +
        String(error && error.message ? error.message : error) + '\n')
    }).then(closeReplayBrowsers)

    """";
}
