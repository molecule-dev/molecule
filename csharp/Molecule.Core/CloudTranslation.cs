using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Core;

public sealed record TranslationServiceOptions(string ApiKey, string? BaseUrl = null, string DefaultFormality = "default", string DefaultModelType = "latency_optimized");
public sealed class TranslationServiceError(string message, int status) : Exception(message) { public int Status => status; }

public sealed class CloudTranslation(HttpClient client, bool google, TranslationServiceOptions config, Func<int, CancellationToken, Task>? delay = null) : ILanguageTranslation
{
  readonly string origin = config.BaseUrl ?? (google ? "https://translation.googleapis.com" : config.ApiKey.EndsWith(":fx", StringComparison.Ordinal) ? "https://api-free.deepl.com" : "https://api.deepl.com");
  long characters;
  static string Escape(string text) => text.Replace("&", "&amp;").Replace("<", "&lt;").Replace(">", "&gt;");
  static string Decode(string text) => Regex.Replace(text, @"&(#\d+|#x[0-9a-f]+|amp|lt|gt|quot|apos|nbsp);", m =>
  {
    var entity = m.Groups[1].Value.ToLowerInvariant();
    return entity switch { "amp" => "&", "lt" => "<", "gt" => ">", "quot" => "\"", "apos" => "'", "nbsp" => "\u00a0", _ => char.ConvertFromUtf32(entity[1] == 'x' ? Convert.ToInt32(entity[2..], 16) : int.Parse(entity[1..], System.Globalization.CultureInfo.InvariantCulture)) };
  }, RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  MaskedText Protect(string text, string[] tokens, bool markup)
  {
    var pattern = string.Join('|', tokens.Where(x => x.Length > 0).Distinct().Select(x => markup ? x : Escape(x)).OrderByDescending(x => x.Length).Select(Regex.Escape));
    string source = markup ? text : Escape(text);
    List<string> originals = [];
    string masked = pattern.Length == 0 ? source : Regex.Replace(source, pattern, m =>
    {
      var index = originals.Count;
      originals.Add(markup ? m.Value : Decode(m.Value));
      return google ? $"<span translate=\"no\">{index}</span>" : $"<x>{index}</x>";
    });
    return new(masked, originals.ToArray());
  }
  string Restore(string translated, string[] originals, bool markup)
  {
    string pattern = google ? """<span translate="no">(\s*)([0-9]+)(\s*)</span>""" : @"<x>(\s*)([0-9]+)(\s*)</x>";
    return Regex.Replace(markup ? translated : Decode(translated), pattern, m => int.TryParse(m.Groups[2].Value, out int i) && i < originals.Length ? m.Groups[1].Value + originals[i] + m.Groups[3].Value : m.Value);
  }
  async Task<JsonNode> Send(string endpoint, string url, JsonObject? body, CancellationToken cancel)
  {
    for (int attempt = 0; ; attempt++)
    {
      using var request = new HttpRequestMessage(body == null ? HttpMethod.Get : HttpMethod.Post, url);
      if (google) request.Headers.Add("X-goog-api-key", config.ApiKey);
      else request.Headers.Authorization = new("DeepL-Auth-Key", config.ApiKey);
      if (body != null) { request.Content = JsonContent.Create(body); request.Content.Headers.ContentType = new("application/json"); }
      using var response = await client.SendAsync(request, cancel);
      var text = await response.Content.ReadAsStringAsync(cancel);
      if (response.IsSuccessStatusCode) return JsonNode.Parse(text)!;
      int status = (int)response.StatusCode;
      bool retry = status is 429 or 500 or 502 or 503 or 504 || (google ? status == 403 && Regex.IsMatch(text, "rate ?limit", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant) : status == 529);
      if (retry && attempt < (google ? 5 : 3))
      {
        int ms = 1000 << attempt;
        if (!google && response.Headers.TryGetValues("Retry-After", out var values) && values.FirstOrDefault() is { Length: > 0 } seconds)
        {
          var prefix = Regex.Match(seconds, @"^\s*[+-]?[0-9]+").Value;
          ms = int.TryParse(prefix, out int n) ? Math.Clamp(n, 0, 60) * 1000 : 0;
        }
        await (delay ?? Task.Delay)(ms, cancel);
        continue;
      }
      string detail = "HTTP " + status;
      try
      {
        var parsed = JsonNode.Parse(text) as JsonObject;
        if ((google ? (parsed?["error"] as JsonObject)?["message"] : parsed?["message"])?.ToString() is { Length: > 0 } msg) detail = msg;
      }
      catch (JsonException) { if (text.Length is > 0 and < 200) detail = text; }
      throw new TranslationServiceError($"{(google ? "Google Translate" : "DeepL")} {endpoint} API error ({status}): {detail}", status);
    }
  }
  public async Task<JsonArray> GetSupportedLanguagesAsync(string? type = null, CancellationToken cancel = default)
  {
    var url = new Uri(new Uri(origin), google ? "/language/translate/v2/languages?target=en" : "/v2/languages" + (string.IsNullOrEmpty(type) ? "" : "?type=" + Uri.EscapeDataString(type)));
    var response = await Send("languages", url.AbsoluteUri, null, cancel);
    JsonArray languages = [];
    foreach (var item in (google ? response["data"]!["languages"]! : response).AsArray())
    {
      var lang = new JsonObject { ["language"] = item!["language"]!.ToString() };
      if (google || item.AsObject().ContainsKey("name")) lang["name"] = item["name"]?.ToString() ?? item["language"]!.ToString();
      if (!google && item.AsObject().ContainsKey("supports_formality")) lang["supportsFormality"] = item["supports_formality"]?.DeepClone();
      languages.Add(lang);
    }
    return languages;
  }
  public async Task<(long CharacterCount, double CharacterLimit)> GetUsageAsync(CancellationToken cancel = default)
  {
    if (google) return (Interlocked.Read(ref characters), double.PositiveInfinity);
    var response = await Send("usage", origin + "/v2/usage", null, cancel);
    return (response["character_count"]!.GetValue<long>(), response["character_limit"]!.GetValue<double>());
  }
  public async Task<JsonObject> Translate(JsonObject input, CancellationToken cancel = default)
  {
    string[] texts = input["text"] is JsonArray list ? list.Deserialize<string[]>()! : [input["text"]!.ToString()];
    var tokens = input["protect"]?.Deserialize<string[]>() ?? [];
    bool markup = input.ContainsKey("tagHandling");
    JsonArray translations = [];
    for (int start = 0; start < texts.Length;)
    {
      int end = start, chars = 0;
      while (end < texts.Length && end - start < (google ? 128 : 50) && (!google || end == start || chars + texts[end].Length <= 25000)) chars += texts[end++].Length;
      var batch = texts[start..end];
      start = end;
      var masked = google || tokens.Length > 0 ? batch.Select(t => Protect(t, tokens, markup)).ToArray() : null;
      var body = new JsonObject
      {
        [google ? "q" : "text"] = JsonSerializer.SerializeToNode(masked?.Select(m => m.Masked).ToArray() ?? batch),
        [google ? "target" : "target_lang"] = input["targetLang"]!.ToString()
      };
      string? source = input["sourceLang"]?.ToString();
      if (!string.IsNullOrEmpty(source)) body[google ? "source" : "source_lang"] = source;
      if (google) body["format"] = "html";
      else
      {
        var formality = input["formality"]?.ToString() ?? config.DefaultFormality;
        var model = input["modelType"]?.ToString() ?? config.DefaultModelType;
        if (formality != "default") body["formality"] = formality;
        if (model != "latency_optimized") body["model_type"] = model;
        if (input.ContainsKey("preserveFormatting")) body["preserve_formatting"] = input["preserveFormatting"]?.DeepClone();
        if (input["glossaryId"]?.ToString() is { Length: > 0 } glossary) body["glossary_id"] = glossary;
        if (input["tagHandling"]?.ToString() is { Length: > 0 } tag) body["tag_handling"] = tag;
        if (masked != null) { body["tag_handling"] = input["tagHandling"]?.ToString() ?? "xml"; body["ignore_tags"] = new JsonArray("x"); }
        if (input["context"]?.ToString() is { Length: > 0 } context) body["context"] = context;
      }
      var response = await Send("translate", google ? new Uri(new Uri(origin), "/language/translate/v2").AbsoluteUri : origin + "/v2/translate", body, cancel);
      if (google) Interlocked.Add(ref characters, chars);
      int i = 0;
      foreach (var row in (google ? response["data"]! : response)["translations"]!.AsArray())
      {
        string text = row![google ? "translatedText" : "text"]!.ToString();
        var result = new JsonObject { ["text"] = masked == null ? text : Restore(text, masked[i].Originals, markup) };
        if (google) result["detectedSourceLang"] = row["detectedSourceLanguage"]?.ToString() ?? source ?? "";
        else if (row.AsObject().ContainsKey("detected_source_language")) result["detectedSourceLang"] = row["detected_source_language"]?.DeepClone();
        translations.Add(result); i++;
      }
    }
    return new() { ["translations"] = translations };
  }
}
