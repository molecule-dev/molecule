using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

namespace Molecule.Utilities;

public sealed record StackFrame(
  string Function,
  string File,
  int? Line,
  int? Column,
  bool IsEval,
  bool IsNative,
  string Raw);

public sealed record NormalizedFrame(string Function, string File);

public sealed record FingerprintInput(string? Type = null, string? Message = null, string? Stack = null);

public sealed record FingerprintOptions(
  int? TopFrames = null,
  bool? IncludeType = null,
  bool? IncludeMessage = null,
  Func<string, string>[]? PathNormalizers = null);

public sealed record ErrorGroup<T>(string Fingerprint, int Count, T SampleError);

public static class StackFingerprint
{
  private const int DefaultTopFrames = 5;
  private static readonly Regex V8Frame = new(@"^\s*at\s+(?:(.+?)\s+\()?(.*?)\)?$", RegexOptions.CultureInvariant);
  private static readonly Regex MozFrame = new(@"^(.*?)@(.+?)$", RegexOptions.CultureInvariant);
  private static readonly Regex Location = new(@"^(.*?)(?::(\d+))?(?::(\d+))?$", RegexOptions.CultureInvariant);
  private static readonly Regex TrailingLoc = new(@"^(.*?)(?::(\d+))(?::(\d+))?$", RegexOptions.CultureInvariant);
  private static readonly Regex InnerEval = new(@"eval at .+?, (.+)$", RegexOptions.CultureInvariant);
  private static readonly Regex AliasSuffix = new(@"\s+\[as\s+[^\]]+\]\s*$", RegexOptions.CultureInvariant);
  private static readonly Regex MozEval = new(@">\s*(?:eval|Function)(?:\s+|:)(.+)$", RegexOptions.CultureInvariant);
  private static readonly Regex LeadingAtWord = new(@"^\s*at\b", RegexOptions.CultureInvariant);
  private static readonly Regex EvalAt = new(@"\beval at\b", RegexOptions.CultureInvariant);
  private static readonly Regex ParenNative = new(@"\(native\)", RegexOptions.CultureInvariant);
  private static readonly Regex FileScheme = new(@"^file://", RegexOptions.CultureInvariant);
  private static readonly Regex DrivePrefix = new(@"^[A-Za-z]:/", RegexOptions.CultureInvariant);
  private static readonly Regex MacPrivateTmp = new(@"^/private/var/folders/[^/]+/[^/]+/T/", RegexOptions.CultureInvariant);
  private static readonly Regex MacTmp = new(@"^/var/folders/[^/]+/[^/]+/T/", RegexOptions.CultureInvariant);
  private static readonly Regex DotHash = new(@"\.[a-f0-9]{6,32}(\.[a-z]+)$", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);
  private static readonly Regex DashHash = new(@"-[a-f0-9]{6,32}(\.[a-z]+)$", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);
  private static readonly Regex QuerySuffix = new(@"\?.*$", RegexOptions.CultureInvariant);
  private static readonly Regex PkgVersion = new(@"(@[a-z0-9-]+/[a-z0-9-]+|[a-z0-9-]+)@[\w.+-]+/", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);
  private static readonly Regex WrapperPrefix = new(@"^(?:Object|Module)\.(?=\S)", RegexOptions.CultureInvariant);

  public static StackFrame[] ParseStackFrames(string? stack)
  {
    if (string.IsNullOrEmpty(stack)) return [];
    var lines = stack.Replace("\r\n", "\n", StringComparison.Ordinal).Split('\n')
      .Select(l => l.Trim())
      .Where(l => l.Length > 0)
      .ToArray();
    if (lines.Length == 0) return [];
    var firstIsHeader = !lines[0].StartsWith("at ", StringComparison.Ordinal)
      && !lines[0].Contains('@')
      && !LeadingAtWord.IsMatch(lines[0]);
    var start = firstIsHeader ? 1 : 0;
    List<StackFrame> frames = [];
    for (var i = start; i < lines.Length; i++)
    {
      var line = lines[i];
      frames.Add(ParseV8Frame(line) ?? ParseMozFrame(line) ?? new StackFrame("<unknown>", line, null, null, false, false, line));
    }
    return frames.ToArray();
  }

  private static StackFrame? ParseV8Frame(string raw)
  {
    if (!raw.StartsWith("at ", StringComparison.Ordinal)) return null;
    if (raw == "at <anonymous>") return new("<anonymous>", "", null, null, false, false, raw);
    var m = V8Frame.Match(raw);
    if (!m.Success) return null;
    var fn = m.Groups[1].Success ? m.Groups[1].Value.Trim() : "<anonymous>";
    var location = m.Groups[2].Success ? m.Groups[2].Value.Trim() : "";
    if (location.StartsWith('(')) location = location[1..];
    var isEval = false;
    if (fn == "eval" || EvalAt.IsMatch(location))
    {
      isEval = true;
      var inner = InnerEval.Match(location);
      if (inner.Success) location = inner.Groups[1].Value;
    }
    fn = AliasSuffix.Replace(fn, "");
    if (location.Length == 0 && fn.Contains(':'))
    {
      location = fn;
      fn = "<anonymous>";
    }
    if (fn == "<anonymous>" || fn.EndsWith(".<anonymous>", StringComparison.Ordinal))
      fn = "<anonymous>";
    var (file, line, column) = SplitLocation(location);
    var isNative = file.StartsWith("node:", StringComparison.Ordinal) || file == "native" || ParenNative.IsMatch(raw);
    return new(fn, file, line, column, isEval, isNative, raw);
  }

  private static StackFrame? ParseMozFrame(string raw)
  {
    if (!raw.Contains('@')) return null;
    var m = MozFrame.Match(raw);
    if (!m.Success) return null;
    var fn = m.Groups[1].Value.Trim();
    var rest = m.Groups[2].Value.Trim();
    var isEval = false;
    var location = rest;
    var em = MozEval.Match(rest);
    if (em.Success)
    {
      isEval = true;
      location = em.Groups[1].Value;
    }
    if (fn.Length == 0) fn = "<anonymous>";
    var (file, line, column) = SplitLocation(location);
    var isNative = file.StartsWith("node:", StringComparison.Ordinal) || file == "native";
    return new(fn, file, line, column, isEval, isNative, raw);
  }

  private static (string File, int? Line, int? Column) SplitLocation(string location)
  {
    var trimmed = location.Trim();
    if (trimmed.Length == 0) return ("", null, null);
    var trailing = TrailingLoc.Match(trimmed);
    if (trailing.Success)
    {
      return (
        trailing.Groups[1].Value,
        int.Parse(trailing.Groups[2].Value, System.Globalization.CultureInfo.InvariantCulture),
        trailing.Groups[3].Success ? int.Parse(trailing.Groups[3].Value, System.Globalization.CultureInfo.InvariantCulture) : null);
    }
    var single = Location.Match(trimmed);
    if (single.Success)
    {
      return (
        single.Groups[1].Success ? single.Groups[1].Value : trimmed,
        single.Groups[2].Success ? int.Parse(single.Groups[2].Value, System.Globalization.CultureInfo.InvariantCulture) : null,
        single.Groups[3].Success ? int.Parse(single.Groups[3].Value, System.Globalization.CultureInfo.InvariantCulture) : null);
    }
    return (trimmed, null, null);
  }

  private static string ApplyNormalizers(string path, FingerprintOptions? options)
  {
    var current = path;
    current = FileScheme.Replace(current, "");
    current = current.Replace('\\', '/');
    current = DrivePrefix.Replace(current, "/");
    current = MacPrivateTmp.Replace(current, "/tmp/");
    current = MacTmp.Replace(current, "/tmp/");
    var nm = current.LastIndexOf("/node_modules/", StringComparison.Ordinal);
    if (nm != -1)
    {
      current = current[(nm + 1)..];
    }
    else
    {
      foreach (var marker in new[] { "/src/", "/dist/", "/lib/", "/build/", "/app/" })
      {
        var idx = current.LastIndexOf(marker, StringComparison.Ordinal);
        if (idx != -1)
        {
          current = current[(idx + 1)..];
          break;
        }
      }
    }
    current = DotHash.Replace(current, "$1");
    current = DashHash.Replace(current, "$1");
    current = QuerySuffix.Replace(current, "");
    current = PkgVersion.Replace(current, "$1/");
    if (options?.PathNormalizers is not null)
    {
      foreach (var fn in options.PathNormalizers) current = fn(current);
    }
    return current;
  }

  private static string NormalizeFunctionName(string fn)
  {
    var name = AliasSuffix.Replace(fn.Trim(), "");
    name = WrapperPrefix.Replace(name, "");
    return name.Length == 0 ? "<anonymous>" : name;
  }

  public static NormalizedFrame NormalizeFrame(StackFrame frame, FingerprintOptions? options = null)
  {
    if (frame.IsEval) return new("<eval>", "<eval>");
    if (frame.Function == "<unknown>") return new("<unknown>", ApplyNormalizers(frame.Raw, options));
    return new(NormalizeFunctionName(frame.Function), ApplyNormalizers(frame.File, options));
  }

  public static string FingerprintError(FingerprintInput input, FingerprintOptions? options = null)
  {
    var topFrames = options?.TopFrames ?? DefaultTopFrames;
    var includeType = options?.IncludeType ?? true;
    var includeMessage = options?.IncludeMessage ?? false;
    List<string> parts = [];
    if (includeType && !string.IsNullOrEmpty(input.Type)) parts.Add("type:" + input.Type);
    if (includeMessage && !string.IsNullOrEmpty(input.Message)) parts.Add("message:" + input.Message);
    var frames = ParseStackFrames(input.Stack).Take(topFrames).ToArray();
    if (frames.Length == 0)
    {
      parts.Add($"bare:{input.Type ?? ""}:{input.Message ?? ""}");
    }
    else
    {
      foreach (var frame in frames)
      {
        var normalized = NormalizeFrame(frame, options);
        parts.Add($"frame:{normalized.Function}|{normalized.File}");
      }
    }
    var hash = SHA1.HashData(Encoding.UTF8.GetBytes(string.Join('\n', parts)));
    return Convert.ToHexStringLower(hash);
  }

  public static ErrorGroup<T>[] GroupErrors<T>(IEnumerable<T> errors, Func<T, FingerprintInput> selector, FingerprintOptions? options = null)
  {
    Dictionary<string, (int Count, T Sample, int FirstIndex)> groups = [];
    var index = 0;
    foreach (var error in errors)
    {
      var fp = FingerprintError(selector(error), options);
      if (groups.TryGetValue(fp, out var existing))
        groups[fp] = (existing.Count + 1, existing.Sample, existing.FirstIndex);
      else
        groups[fp] = (1, error, index);
      index++;
    }
    return groups
      .OrderByDescending(g => g.Value.Count)
      .ThenBy(g => g.Value.FirstIndex)
      .Select(g => new ErrorGroup<T>(g.Key, g.Value.Count, g.Value.Sample))
      .ToArray();
  }

  public static ErrorGroup<FingerprintInput>[] GroupErrors(IEnumerable<FingerprintInput> errors, FingerprintOptions? options = null) =>
    GroupErrors(errors, x => x, options);
}
