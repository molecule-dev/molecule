using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Core;

public sealed class SummaryCache
{
  public string FilePath { get; }
  readonly JsonObject entries;
  readonly object gate = new();
  public SummaryCache(string file)
  {
    FilePath = file;
    try { entries = (JsonNode.Parse(File.ReadAllText(file)) as JsonObject)?["entries"] as JsonObject ?? new(); }
    catch (Exception e) when (e is IOException or UnauthorizedAccessException or JsonException) { entries = new(); }
  }
  public JsonObject? Get(string key) { lock (gate) return entries[key]?.DeepClone().AsObject(); }
  public void Set(string key, JsonObject value) { lock (gate) entries[key] = value.DeepClone(); }
  public JsonObject Entries() { lock (gate) return entries.DeepClone().AsObject(); }
  public void Save()
  {
    var data = new JsonObject { ["version"] = 1, ["entries"] = Entries() };
    Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(FilePath))!);
    File.WriteAllText(FilePath, data.ToJsonString(new JsonSerializerOptions { WriteIndented = true, Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping }) + "\n");
  }
  public static string SummaryKey(JsonObject input)
  {
    var basis = new JsonArray(Regex.Replace(input["text"]!.ToString(), @"\s+", " ").Trim());
    foreach (string field in new[] { "maxWords", "sentences", "maxLength", "format", "focus", "model" }) basis.Add(input[field]?.DeepClone());
    string json = basis.ToJsonString(new JsonSerializerOptions { Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping });
    return Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(json)));
  }
  public async Task<JsonObject> SummarizeCached(JsonObject input, ISummarizer summarizer, CancellationToken cancel = default)
  {
    var key = SummaryKey(input);
    var hit = Get(key);
    var result = hit ?? await summarizer.Summarize(input, cancel);
    if (hit == null && result["withinCap"]?.GetValue<bool>() != false && result["summary"]?.ToString() is { Length: > 0 } text)
    {
      var stored = new JsonObject { ["summary"] = text };
      if (result["withinCap"] != null) stored["withinCap"] = result["withinCap"]!.DeepClone();
      Set(key, stored);
    }
    result["cached"] = hit != null; result["key"] = key;
    return result;
  }
}
