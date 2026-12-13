using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using Molecule.Core.Delegates;
using YamlDotNet.Core;
using YamlDotNet.Core.Events;

namespace Molecule.Core;

public sealed record ContentRecord(string Slug, string Path, JsonObject FrontMatter, string Body, bool Draft,
  [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Date = null,
  [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Title = null);
public sealed record ContentReadOptions(bool IncludeDrafts = false, string[]? RequiredFields = null);
public sealed record ContentSource(string Source, string Path);
public sealed record FrontMatterSplit(string? Yaml, string Body, int BodyLine);
public sealed class ContentValidationError(string path, string reason, int? line = null) : Exception((line == null ? path : $"{path}:{line}") + ": " + reason)
{
  public string Code => "CONTENT_VALIDATION";
  public string Path => path;
  public string Reason => reason;
  public int? Line => line;
}
public interface IContentProvider
{
  string Name { get; }
  ContentRecord Parse(ContentSource input, ContentReadOptions? options = null);
  Task<ContentRecord[]> ReadDirectory(string dir, ContentReadOptions? options = null);
}
public sealed class ContentApi(Bonds registry) : ProviderFacade<IContentProvider>(registry, "content", "Content provider not configured. Bond one first using bond('content', provider).")
{
  public ContentRecord ParseContent(ContentSource input, ContentReadOptions? options = null) => GetProvider().Parse(input, options);
  public Task<ContentRecord[]> ReadContentDirectory(string dir, ContentReadOptions? options = null) => GetProvider().ReadDirectory(dir, options);
  public static bool IsContentValidationError(object? error) => error is ContentValidationError ||
    error is JsonObject obj && obj["code"]?.ToString() == "CONTENT_VALIDATION" && obj["path"]?.GetValueKind() == JsonValueKind.String;
}

public sealed class MarkdownContent(string[]? extensions = null, bool recursive = true, string slugFrom = "frontMatter", string draftField = "draft", string dateField = "date") : IContentProvider
{
  public static readonly Regex SlugRegex = new(@"\A[a-z0-9][a-z0-9-]*\z", RegexOptions.Compiled);
  public string Name => "markdown";
  private readonly HashSet<string> allowed = new(extensions ?? [".md", ".markdown"], StringComparer.OrdinalIgnoreCase);

  public static FrontMatterSplit SplitFrontMatter(string source, string path)
  {
    var text = source.StartsWith('\uFEFF') ? source[1..] : source;
    var lines = text.Replace("\r\n", "\n").Split('\n');
    if (lines[0].Trim() != "---") return new(null, text, 1);
    var end = Array.FindIndex(lines, 1, s => s.Trim() == "---");
    if (end < 0) throw new ContentValidationError(path, "front matter opened with --- but never closed", 1);
    var start = end + 1;
    if (start < lines.Length && lines[start] == "") start++;
    return new(string.Join('\n', lines[1..end]), string.Join('\n', lines[start..]), start + 1);
  }

  private static JsonNode ParseRadix(string digits, int radix)
  {
    if (radix == 16 && long.TryParse(digits, NumberStyles.AllowHexSpecifier, CultureInfo.InvariantCulture, out var hex)) return hex;
    try { return Convert.ToInt64(digits, radix); }
    catch (OverflowException)
    {
      double result = 0;
      foreach (var ch in digits)
      {
        var digit = ch <= '9' ? ch - '0' : char.ToLowerInvariant(ch) - 'a' + 10;
        result = result * radix + digit;
      }
      return result;
    }
  }

  private static JsonNode? ConvertScalar(Scalar scalar)
  {
    var value = scalar.Value ?? "";
    if (scalar.Style != ScalarStyle.Plain) return value;
    if (value is "" or "null" or "Null" or "NULL" or "~") return null;
    if (value is "true" or "True" or "TRUE") return true;
    if (value is "false" or "False" or "FALSE") return false;
    if (Regex.IsMatch(value, @"\A0x[0-9a-fA-F]+\z")) return ParseRadix(value[2..], 16);
    if (Regex.IsMatch(value, @"\A0o[0-7]+\z")) return ParseRadix(value[2..], 8);
    if (Regex.IsMatch(value, @"\A[+-]?[0-9]+\z") && long.TryParse(value, NumberStyles.Integer, CultureInfo.InvariantCulture, out var integer)) return integer;
    if (Regex.IsMatch(value, @"\A[+-]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][+-]?[0-9]+)?\z") && double.TryParse(value, NumberStyles.Float, CultureInfo.InvariantCulture, out var number) && double.IsFinite(number)) return number;
    return value;
  }

  public static JsonObject ParseFrontMatter(string yaml, string path)
  {
    if (string.IsNullOrWhiteSpace(yaml)) return new();
    var yamlLines = yaml.Split('\n').Length;
    int remaining = 10000;
    Dictionary<string, JsonNode?> anchors = [];

    JsonNode? ReadNode(Parser parser, int depth)
    {
      if (depth > 64 || --remaining < 0) throw new ContentValidationError(path, "front matter is too complex");
      switch (parser.Current)
      {
        case MappingStart mappingStart:
          var map = ReadMapping(parser, depth);
          if (!mappingStart.Anchor.IsEmpty) anchors[mappingStart.Anchor.Value] = map;
          return map;
        case SequenceStart sequenceStart:
          var list = ReadSequence(parser, depth);
          if (!sequenceStart.Anchor.IsEmpty) anchors[sequenceStart.Anchor.Value] = list;
          return list;
        case Scalar scalar:
          var converted = ConvertScalar(scalar);
          if (!scalar.Anchor.IsEmpty) anchors[scalar.Anchor.Value] = converted;
          return converted;
        case AnchorAlias alias:
          if (!anchors.TryGetValue(alias.Value.Value, out var target))
            throw new ContentValidationError(path, $"front matter is not valid YAML: unknown alias *{alias.Value.Value}", Math.Clamp((int)alias.Start.Line, 1, yamlLines) + 1);
          return target?.DeepClone();
        default:
          throw new ContentValidationError(path, "front matter is not valid YAML: unexpected token", 2);
      }
    }

    JsonObject ReadMapping(Parser parser, int depth)
    {
      var result = new JsonObject();
      while (parser.MoveNext() && parser.Current is not MappingEnd)
      {
        var keyEvent = parser.Current!;
        var keyLine = Math.Clamp((int)keyEvent.Start.Line, 1, yamlLines);
        var keyCol = (int)keyEvent.Start.Column;
        string key;
        if (keyEvent is Scalar keyScalar)
        {
          key = keyScalar.Value ?? "";
          if (!keyScalar.Anchor.IsEmpty) anchors[keyScalar.Anchor.Value] = ConvertScalar(keyScalar);
        }
        else
        {
          var keyNode = ReadNode(parser, depth + 1);
          key = keyNode?.ToJsonString() ?? "";
        }
        if (!parser.MoveNext())
          throw new ContentValidationError(path, "front matter is not valid YAML: unexpected end of mapping", keyLine + 1);
        var value = ReadNode(parser, depth + 1);
        if (result.ContainsKey(key))
          throw new ContentValidationError(path, $"front matter is not valid YAML: Map keys must be unique at line {keyLine}, column {keyCol}:", keyLine + 1);
        result.Add(key, value);
      }
      return result;
    }

    JsonArray ReadSequence(Parser parser, int depth)
    {
      var list = new JsonArray();
      while (parser.MoveNext() && parser.Current is not SequenceEnd)
        list.Add(ReadNode(parser, depth + 1));
      return list;
    }

    try
    {
      var parser = new Parser(new StringReader(yaml + "\n"));
      if (!parser.MoveNext() || parser.Current is not StreamStart) return new();
      if (!parser.MoveNext() || parser.Current is StreamEnd) return new();
      if (parser.Current is not DocumentStart)
        throw new ContentValidationError(path, "front matter must be a YAML mapping (key: value lines)", 2);
      if (!parser.MoveNext() || parser.Current is not MappingStart)
        throw new ContentValidationError(path, "front matter must be a YAML mapping (key: value lines)", 2);
      var root = ReadMapping(parser, 0);
      if (!parser.MoveNext() || parser.Current is not DocumentEnd || !parser.MoveNext() || parser.Current is not StreamEnd)
        throw new ContentValidationError(path, "front matter must be a YAML mapping (key: value lines)", 2);
      return root;
    }
    catch (YamlException error)
    {
      var errLine = Math.Clamp((int)error.Start.Line, 1, yamlLines);
      throw new ContentValidationError(path, "front matter is not valid YAML: " + error.Message.Split('\n')[0], errLine + 1);
    }
  }

  public ContentRecord Parse(ContentSource input, ContentReadOptions? options = null)
  {
    var (source, path) = input;
    var split = SplitFrontMatter(source, path);
    var fields = split.Yaml == null ? new JsonObject() : ParseFrontMatter(split.Yaml, path);
    foreach (var field in options?.RequiredFields ?? [])
      if (fields[field] == null || fields[field]?.GetValueKind() == JsonValueKind.String && string.IsNullOrWhiteSpace(fields[field]!.ToString()))
        throw new ContentValidationError(path, $"required front-matter field \"{field}\" is missing or empty");
    string slug = Path.GetFileNameWithoutExtension(path).ToLowerInvariant();
    if (slugFrom == "frontMatter" && fields.ContainsKey("slug"))
    {
      if (fields["slug"]?.GetValueKind() != JsonValueKind.String) throw new ContentValidationError(path, "slug must be a string");
      slug = fields["slug"]!.ToString();
    }
    if (!SlugRegex.IsMatch(slug)) throw new ContentValidationError(path, $"slug \"{slug}\" is not lowercase letters, digits and hyphens starting with a letter or digit");
    if (fields.ContainsKey(draftField) && fields[draftField]?.GetValueKind() is not (JsonValueKind.True or JsonValueKind.False)) throw new ContentValidationError(path, $"{draftField} must be true or false");
    string? date = null;
    if (fields[dateField] is { } raw && raw.ToString() != "")
    {
      var dateText = raw.ToString().Trim();
      if (Regex.IsMatch(dateText, @"\A\d{4}\z")) dateText += "-01-01";
      else if (Regex.IsMatch(dateText, @"\A\d{4}-\d{2}\z")) dateText += "-01";
      if (!DateTimeOffset.TryParse(dateText, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var stamp))
        throw new ContentValidationError(path, $"{dateField} is not a date: {raw.ToJsonString()}");
      date = stamp.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);
    }
    return new(slug, path, fields, split.Body, fields[draftField]?.GetValue<bool>() ?? false, date, fields["title"]?.GetValueKind() == JsonValueKind.String ? fields["title"]!.ToString() : null);
  }

  public async Task<ContentRecord[]> ReadDirectory(string dir, ContentReadOptions? options = null)
  {
    if (File.Exists(dir)) throw new ContentValidationError(dir, "content path is not a directory");
    if (!Directory.Exists(dir)) throw new ContentValidationError(dir, $"content directory cannot be read: ENOENT: no such file or directory, stat '{dir}'");
    List<ContentRecord> rows = [];
    Dictionary<string, string> seen = [];
    var files = Directory.EnumerateFiles(dir, "*", new EnumerationOptions { RecurseSubdirectories = recursive, AttributesToSkip = FileAttributes.ReparsePoint, IgnoreInaccessible = false });
    foreach (string file in files.Where(f => allowed.Contains(Path.GetExtension(f))).Order(StringComparer.Ordinal))
    {
      var row = Parse(new(await File.ReadAllTextAsync(file), file), options);
      if (!seen.TryAdd(row.Slug, file)) throw new ContentValidationError(file, $"slug \"{row.Slug}\" is already used by {seen[row.Slug]}");
      if (!row.Draft || options?.IncludeDrafts == true) rows.Add(row);
    }
    return rows.OrderByDescending(row => row.Date, StringComparer.Ordinal).ThenBy(row => row.Slug, StringComparer.Ordinal).ToArray();
  }
}
