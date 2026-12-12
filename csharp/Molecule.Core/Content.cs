using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using Molecule.Core.Delegates;
using YamlDotNet.Core;
using YamlDotNet.RepresentationModel;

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
  public static JsonObject ParseFrontMatter(string yaml, string path)
  {
    if (string.IsNullOrWhiteSpace(yaml)) return new();
    int remaining = 10000;
    JsonNode? ConvertNode(YamlNode node, int depth)
    {
      if (depth > 64 || --remaining < 0) throw new ContentValidationError(path, "front matter is too complex");
      if (node is YamlMappingNode map)
      {
        var result = new JsonObject();
        foreach (var pair in map.Children) result.Add(pair.Key.ToString(), ConvertNode(pair.Value, depth + 1));
        return result;
      }
      if (node is YamlSequenceNode list) return new JsonArray(list.Children.Select(child => ConvertNode(child, depth + 1)).ToArray());
      var scalar = (YamlScalarNode)node;
      string value = scalar.Value ?? "";
      if (scalar.Style != ScalarStyle.Plain) return value;
      if (value is "" or "null" or "Null" or "NULL" or "~") return null;
      if (bool.TryParse(value, out bool boolean)) return boolean;
      if (double.TryParse(value, NumberStyles.Float, CultureInfo.InvariantCulture, out double number) && double.IsFinite(number)) return number;
      return value;
    }
    try
    {
      var stream = new YamlStream();
      stream.Load(new StringReader(yaml));
      if (stream.Documents.Count != 1 || stream.Documents[0].RootNode is not YamlMappingNode root)
        throw new ContentValidationError(path, "front matter must be a YAML mapping (key: value lines)", 2);
      return ConvertNode(root, 0)!.AsObject();
    }
    catch (YamlException error) { throw new ContentValidationError(path, "front matter is not valid YAML: " + error.Message.Split('\n')[0], (int)error.Start.Line + 1); }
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
    if (!Regex.IsMatch(slug, @"\A[a-z0-9][a-z0-9-]*\z")) throw new ContentValidationError(path, $"slug \"{slug}\" is not lowercase letters, digits and hyphens starting with a letter or digit");
    if (fields.ContainsKey(draftField) && fields[draftField]?.GetValueKind() is not (JsonValueKind.True or JsonValueKind.False)) throw new ContentValidationError(path, $"{draftField} must be true or false");
    string? date = null;
    if (fields[dateField] is { } raw && raw.ToString() != "")
    {
      if (!DateTimeOffset.TryParse(raw.ToString(), CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var stamp))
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
