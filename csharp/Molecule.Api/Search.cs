using System.Diagnostics;
using System.Net;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Molecule.Core;
using Molecule.Core.Delegates;

namespace Molecule.Api;

public sealed class Meilisearch(HttpClient client) : SearchTransport(client, true);
public sealed class Typesense(HttpClient client) : SearchTransport(client, false);

public abstract class SearchTransport(HttpClient client, bool meili) : ISearchProvider, ISearch
{
  private string PathFor(string index) => (meili ? "indexes/" : "collections/") + Uri.EscapeDataString(index);
  private static JsonObject Object(JsonElement element) => JsonNode.Parse(element.GetRawText())!.AsObject();
  private static JsonElement Json(object value) => JsonSerializer.SerializeToElement(value, JsonSerializerOptions.Web);
  private static string[] Values(JsonNode? node) => node?.Deserialize<string[]>() ?? [];
  private static JsonObject Document(string id, JsonElement value)
  {
    var doc = new JsonObject { ["id"] = id };
    foreach (var field in value.EnumerateObject()) doc[field.Name] = JsonNode.Parse(field.Value.GetRawText());
    return doc;
  }
  private async Task Commit(HttpResponseMessage response, bool allowExisting = false)
  {
    using (response)
    {
      if (allowExisting && response.StatusCode == HttpStatusCode.Conflict) return;
      response.EnsureSuccessStatusCode();
      if (!meili) return;
      var job = (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("taskUid").GetInt64();
      using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(30));
      while (true)
      {
        var task = await client.GetFromJsonAsync<JsonObject>($"tasks/{job}", timeout.Token);
        switch (task!["status"]!.ToString())
        {
          case "succeeded": return;
          case "failed" when (allowExisting && task["error"]?["code"]?.ToString() == "index_already_exists"): return;
          case "failed" or "canceled": throw new InvalidOperationException($"Meilisearch task {job} did not complete.");
          default: await Task.Delay(50, timeout.Token); break;
        }
      }
    }
  }
  public async Task CreateIndex(string name, JsonElement? schema = null)
  {
    var config = schema.HasValue ? Object(schema.Value) : null;
    if (meili)
    {
      await Commit(await client.PostAsJsonAsync("indexes", new { uid = name, primaryKey = "id" }), true);
      foreach (var key in new[] { "searchable", "filterable", "sortable" })
      {
        var values = Values(config?[key + "Fields"]);
        if (values.Length > 0) await Commit(await client.PutAsJsonAsync(PathFor(name) + "/settings/" + key + "-attributes", values));
      }
      return;
    }
    var fields = new JsonArray();
    if (config == null) fields.Add(new JsonObject { ["name"] = ".*", ["type"] = "auto" });
    else foreach (var (key, value) in config["fields"]!.AsObject())
    {
      var type = value!.ToString() switch { "text" => "string*", "number" => "float", "boolean" => "bool", "date" => "int64", "geo" => "geopoint", _ => "string" };
      var field = new JsonObject { ["name"] = key, ["type"] = type, ["facet"] = Values(config["filterableFields"]).Contains(key), ["sort"] = Values(config["sortableFields"]).Contains(key) };
      if (type == "string*") field["optional"] = true;
      fields.Add(field);
    }
    await Commit(await client.PostAsJsonAsync("collections", new { name, fields, enable_nested_fields = true }), true);
  }
  public async Task DeleteIndex(string name) => await Commit(await client.DeleteAsync(PathFor(name)));
  public async Task Index(string indexName, string id, JsonElement document)
  {
    var doc = Document(id, document);
    var path = PathFor(indexName) + "/documents";
    await Commit(meili ? await client.PostAsJsonAsync(path + "?primaryKey=id", new[] { doc }) : await client.PostAsJsonAsync(path + "?action=upsert", doc));
  }
  public async Task Delete(string indexName, string id) => await Commit(await client.DeleteAsync(PathFor(indexName) + "/documents/" + Uri.EscapeDataString(id)));
  public async Task<JsonElement?> GetDocument(string indexName, string id)
  {
    using var response = await client.GetAsync(PathFor(indexName) + "/documents/" + Uri.EscapeDataString(id));
    if (response.StatusCode == HttpStatusCode.NotFound && (!meili || (await response.Content.ReadFromJsonAsync<JsonObject>())?["code"]?.ToString() == "document_not_found")) return null;
    response.EnsureSuccessStatusCode();
    var doc = await response.Content.ReadFromJsonAsync<JsonObject>();
    doc!.Remove("id");
    return Json(doc);
  }
  public async Task<JsonElement> BulkIndex(string indexName, JsonElement[] documents)
  {
    var errors = new Dictionary<string, string>();
    if (documents.Length == 0) return Json(new { indexed = 0, failed = 0, errors });
    var docs = documents.Select(d => Document(d.GetProperty("id").ToString(), d.GetProperty("document"))).ToArray();
    var path = PathFor(indexName) + "/documents";
    int failed = 0;
    if (meili)
    {
      try { await Commit(await client.PostAsJsonAsync(path + "?primaryKey=id", docs)); }
      catch (Exception error) when (error is HttpRequestException or InvalidOperationException or OperationCanceledException)
      {
        failed = documents.Length;
        foreach (var doc in documents) errors[doc.GetProperty("id").ToString()] = error.Message;
      }
    }
    else
    {
      using var body = new StringContent(string.Join('\n', docs.Select(doc => doc.ToJsonString())), Encoding.UTF8, "text/plain");
      using var response = await client.PostAsync(path + "/import?action=upsert", body);
      response.EnsureSuccessStatusCode();
      var lines = (await response.Content.ReadAsStringAsync()).Split('\n', StringSplitOptions.RemoveEmptyEntries);
      if (lines.Length != docs.Length) throw new InvalidDataException("Typesense returned an incomplete import response.");
      for (int i = 0; i < lines.Length; i++)
        if (JsonNode.Parse(lines[i])!["success"]!.GetValue<bool>() == false)
        {
          errors[documents[i].GetProperty("id").ToString()] = "Typesense rejected the document.";
          failed++;
        }
    }
    return Json(new { indexed = documents.Length - failed, failed, errors });
  }
  private string Filter(string field, JsonNode? value)
  {
    if (!Regex.IsMatch(field, @"^[\p{L}\p{N}_.-]+\z")) throw new ArgumentException(meili ? "Invalid Meilisearch filter field" : "Invalid Typesense filter field");
    var text = value?.ToString() ?? "null";
    if (meili) return field + " = " + '"' + text.Replace("\\", "\\\\").Replace("\"", "\\\"") + '"';
    if (value?.GetValueKind() != JsonValueKind.String) return field + ":=" + text;
    if (text.Contains('`')) throw new ArgumentException("Typesense string filters cannot contain backticks");
    return field + ":=`" + text + "`";
  }
  private async Task<JsonObject> Query(string index, JsonObject args)
  {
    var path = PathFor(index) + (meili ? "/search" : "/documents/search");
    using var response = meili ? await client.PostAsJsonAsync(path, args) : await client.GetAsync(path + QueryString.Create(args.Select(pair => new KeyValuePair<string, string?>(pair.Key, pair.Value?.ToString()))));
    response.EnsureSuccessStatusCode();
    return (await response.Content.ReadFromJsonAsync<JsonObject>())!;
  }
  private JsonObject Hit(JsonNode hit, string? marker)
  {
    var doc = (meili ? hit : hit["document"]!).DeepClone().AsObject();
    var result = new JsonObject { ["id"] = doc["id"]?.ToString() ?? "", ["document"] = doc, ["score"] = hit[meili ? "_rankingScore" : "text_match"]?.GetValue<double>() ?? 0 };
    if (meili) foreach (var key in new[] { "_formatted", "_matchesPosition", "_rankingScore", "_rankingScoreDetails", "_federation" }) doc.Remove(key);
    else doc.Remove("id");
    if (marker == null) return result;
    var highlights = new JsonObject();
    void Add(string field, string snippet) => highlights[field] = new JsonArray(JsonValue.Create(snippet.Replace("&", "&amp;").Replace("<", "&lt;").Replace(">", "&gt;").Replace(marker + "[", "<em>").Replace(marker + "]", "</em>")));
    if (meili && hit["_formatted"] is JsonObject formatted)
    {
      foreach (var (field, node) in formatted)
        if (node?.GetValueKind() == JsonValueKind.String && node.ToString().Contains(marker + "[")) Add(field, node.ToString());
    }
    else if (!meili && hit["highlights"] is JsonArray snippets)
      foreach (var item in snippets) if (item!["snippet"]?.GetValueKind() == JsonValueKind.String) Add(item["field"]!.ToString(), item["snippet"]!.ToString());
    if (highlights.Count > 0) result["highlights"] = highlights;
    return result;
  }
  public async Task<JsonElement> Search(string indexName, JsonElement query)
  {
    var options = Object(query);
    var page = options["page"]?.GetValue<double>() ?? 1;
    var size = options["perPage"]?.GetValue<double>() ?? 20;
    if (!double.IsInteger(page) || !double.IsInteger(size) || page < 1 || size < 0) throw new ArgumentException("Invalid search page or perPage");
    var offset = (page - 1) * size;
    var timer = Stopwatch.StartNew();
    var text = options["text"]!.ToString();
    var args = new JsonObject { ["q"] = !meili && string.IsNullOrWhiteSpace(text) ? "*" : text };
    if (meili) { args["showRankingScore"] = true; args["limit"] = size; args["offset"] = offset; }
    else
    {
      args["query_by"] = "*";
      if (size > 250) { args["limit"] = 250; args["offset"] = offset; }
      else { args["page"] = page; args["per_page"] = size; }
    }
    if (options["filters"] is JsonObject filters)
    {
      var parts = filters.Select(pair => Filter(pair.Key, pair.Value)).ToArray();
      if (meili) args["filter"] = JsonSerializer.SerializeToNode(parts);
      else args["filter_by"] = string.Join(" && ", parts);
    }
    if (options["sort"] is JsonArray { Count: > 0 } sort)
    {
      var fields = sort.Select(item => item!["field"] + ":" + item["direction"]).ToArray();
      if (meili) args["sort"] = JsonSerializer.SerializeToNode(fields);
      else args["sort_by"] = string.Join(',', fields);
    }
    if (options["facets"] is JsonArray { Count: > 0 } requested)
    {
      if (meili) args["facets"] = requested.DeepClone();
      else args["facet_by"] = string.Join(',', Values(requested));
    }
    string? marker = null;
    if (options["highlight"]?.GetValue<bool>() == true)
    {
      marker = Guid.NewGuid().ToString("N");
      if (meili) args["attributesToHighlight"] = new JsonArray(JsonValue.Create("*"));
      else args["highlight_full_fields"] = "*";
      args[meili ? "highlightPreTag" : "highlight_start_tag"] = marker + "[";
      args[meili ? "highlightPostTag" : "highlight_end_tag"] = marker + "]";
    }
    var response = await Query(indexName, args);
    var raw = response["hits"]!.AsArray().ToList();
    var total = response[meili ? "estimatedTotalHits" : "found"]?.GetValue<long>() ?? raw.Count;
    if (!meili) for (int start = 250; start < size && offset + start < total && raw.Count == start; start += 250)
    {
      args["offset"] = offset + start;
      args["limit"] = Math.Min(250, size - start);
      raw.AddRange((await Query(indexName, args))["hits"]!.AsArray());
    }
    var result = new JsonObject { ["hits"] = new JsonArray(raw.Select(hit => Hit(hit!, marker)).ToArray()), ["total"] = total, ["page"] = page, ["perPage"] = size, ["processingTimeMs"] = timer.ElapsedMilliseconds };
    var facets = new JsonObject();
    if (response["facetDistribution"] is JsonObject distribution)
      foreach (var (field, counts) in distribution) facets[field] = JsonSerializer.SerializeToNode(counts!.AsObject().Select(pair => new { value = pair.Key, count = pair.Value }));
    if (response["facet_counts"] is JsonArray groups)
      foreach (var group in groups) facets[group!["field_name"]!.ToString()] = JsonSerializer.SerializeToNode(group["counts"]!.AsArray().Select(c => new { value = c!["value"], count = c["count"] }));
    if (facets.Count > 0 || response["facetDistribution"] != null) result["facets"] = facets;
    return Json(result);
  }
  public async Task<JsonElement[]> Suggest(string indexName, string query, JsonElement? options = null)
  {
    var config = options.HasValue ? Object(options.Value) : null;
    var args = new JsonObject { ["q"] = query, [meili ? "limit" : "per_page"] = config?["limit"]?.GetValue<int>() ?? 10 };
    if (meili)
    {
      args["showRankingScore"] = true;
      if (config?["fields"] != null) args["attributesToSearchOn"] = config["fields"]!.DeepClone();
    }
    else
    {
      args["query_by"] = config?["fields"] == null ? "*" : string.Join(',', Values(config["fields"]));
      args["prefix"] = "true";
      if (config?["fuzzy"]?.GetValue<bool>() == true) args["num_typos"] = 2;
    }
    var response = await Query(indexName, args);
    return response["hits"]!.AsArray().Select(item =>
    {
      var doc = (meili ? item : item!["document"])!.AsObject();
      var first = doc.FirstOrDefault(p => p.Key != "id" && (!meili || !p.Key.StartsWith('_')) && p.Value?.GetValueKind() == JsonValueKind.String);
      return Json(new { text = first.Value?.ToString() ?? "", score = item![meili ? "_rankingScore" : "text_match"]?.GetValue<double>() ?? 0 });
    }).ToArray();
  }
  public Task CreateAsync(string index) => CreateIndex(index, Json(new { fields = new { title = "text" } }));
  public Task IndexAsync(string index, SearchDocument document) => Index(index, document.Id, Json(new { title = document.Title }));
  public async Task<IReadOnlyList<SearchDocument>> SearchAsync(string index, string query) =>
    (await Search(index, Json(new { text = query }))).GetProperty("hits").EnumerateArray().Select(hit => new SearchDocument(hit.GetProperty("id").ToString(), hit.GetProperty("document").GetProperty("title").ToString())).ToArray();
  public Task DropAsync(string index) => DeleteIndex(index);
}
