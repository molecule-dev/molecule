using System.Diagnostics;
using System.Net;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Molecule.Core;
using Molecule.Core.Delegates;

namespace Molecule.Api;

public sealed record MeilisearchOptions(string? Host = null, string? ApiKey = null, int TaskTimeoutMs = 30_000);

public sealed record TypesenseNode(string Host, int Port, string Protocol = "http")
{
  public Uri ToBaseUri() => new($"{Protocol}://{Host}:{Port}/");
}

public sealed record TypesenseOptions(
  IReadOnlyList<TypesenseNode>? Nodes = null,
  string? ApiKey = null,
  double ConnectionTimeoutSeconds = 5,
  int NumRetries = 3);

public sealed class Meilisearch : SearchTransport
{
  public Meilisearch(HttpClient client, MeilisearchOptions? options = null)
    : base(client, true, ValidateTimeout(options?.TaskTimeoutMs ?? 30_000), options, null)
  {
  }

  public Meilisearch(HttpClient client, int taskTimeoutMs)
    : this(client, new MeilisearchOptions(TaskTimeoutMs: taskTimeoutMs))
  {
  }

  private static int ValidateTimeout(int taskTimeoutMs) =>
    taskTimeoutMs < 0
      ? throw new ArgumentOutOfRangeException(null, "Meilisearch task timeout cannot be negative")
      : taskTimeoutMs;
}

public sealed class Typesense : SearchTransport
{
  public Typesense(HttpClient client, TypesenseOptions? options = null)
    : base(client, false, 30_000, null, options)
  {
  }
}

public abstract class SearchTransport : ISearchProvider, ISearch
{
  private sealed class NodeState(Uri baseUri)
  {
    public Uri BaseUri { get; } = baseUri;
    public bool Healthy { get; set; } = true;
    public long LastCheckedMs { get; set; }
  }

  private readonly HttpClient client;
  private readonly bool meili;
  private readonly int taskTimeoutMs;
  private readonly Uri? meiliBaseUri;
  private readonly string? meiliApiKey;
  private readonly NodeState[] typesenseNodes;
  private readonly string? typesenseApiKey;
  private readonly double connectionTimeoutSeconds;
  private readonly int numRetries;
  private readonly Lock nodeGate = new();
  private int currentNodeIndex = -1;

  protected SearchTransport(HttpClient client, bool meili)
    : this(client, meili, 30_000, null, null)
  {
  }

  private protected SearchTransport(HttpClient client, bool meili, int taskTimeoutMs, MeilisearchOptions? meiliOptions, TypesenseOptions? typesenseOptions)
  {
    this.client = client;
    this.meili = meili;
    this.taskTimeoutMs = taskTimeoutMs;
    meiliBaseUri = meiliOptions?.Host is { Length: > 0 } host
      ? new Uri(host.TrimEnd('/') + "/")
      : client.BaseAddress != null ? new Uri(client.BaseAddress.ToString().TrimEnd('/') + "/") : null;
    meiliApiKey = meiliOptions?.ApiKey;
    typesenseApiKey = typesenseOptions?.ApiKey;
    connectionTimeoutSeconds = typesenseOptions?.ConnectionTimeoutSeconds ?? 5;
    numRetries = Math.Max(0, typesenseOptions?.NumRetries ?? 3);
    if (!meili)
    {
      if (typesenseOptions?.Nodes is { Count: > 0 } configured)
      {
        typesenseNodes = configured.Select(n => new NodeState(n.ToBaseUri())).ToArray();
      }
      else
      {
        typesenseNodes = [new NodeState(client.BaseAddress != null ? new Uri(client.BaseAddress.ToString().TrimEnd('/') + "/") : new Uri("http://localhost:8108/"))];
      }
    }
    else
    {
      typesenseNodes = [];
    }
  }

  private string PathFor(string index) => (meili ? "indexes/" : "collections/") + Uri.EscapeDataString(index);
  private static JsonObject Object(JsonElement element) => JsonNode.Parse(element.GetRawText())!.AsObject();
  private static JsonElement Json(object value) => JsonSerializer.SerializeToElement(value, JsonSerializerOptions.Web);
  private static string[] Values(JsonNode? node) => node?.Deserialize<string[]>() ?? [];

  private static string FormatScalar(JsonNode? value) => value?.GetValueKind() switch
  {
    null or JsonValueKind.Null => "null",
    JsonValueKind.True => "true",
    JsonValueKind.False => "false",
    JsonValueKind.String => value.GetValue<string>(),
    JsonValueKind.Number => value.ToJsonString(),
    _ => value.ToJsonString()
  };

  private static JsonObject Document(string id, JsonElement value)
  {
    var doc = new JsonObject { ["id"] = id };
    foreach (var field in value.EnumerateObject()) doc[field.Name] = JsonNode.Parse(field.Value.GetRawText());
    return doc;
  }

  private NodeState NextNode()
  {
    lock (nodeGate)
    {
      var now = Environment.TickCount64;
      for (int i = 0; i < typesenseNodes.Length; i++)
      {
        currentNodeIndex = (currentNodeIndex + 1) % typesenseNodes.Length;
        var candidate = typesenseNodes[currentNodeIndex];
        if (candidate.Healthy || now - candidate.LastCheckedMs > 60_000)
          return candidate;
      }
      currentNodeIndex = (currentNodeIndex + 1) % typesenseNodes.Length;
      return typesenseNodes[currentNodeIndex];
    }
  }

  private void MarkNode(NodeState node, bool healthy)
  {
    lock (nodeGate)
    {
      node.Healthy = healthy;
      node.LastCheckedMs = Environment.TickCount64;
    }
  }

  private async Task<HttpResponseMessage> SendAsync(HttpMethod method, string relativePath, Func<HttpContent?>? contentFactory = null, CancellationToken cancel = default)
  {
    if (meili)
    {
      var uri = meiliBaseUri != null ? new Uri(meiliBaseUri, relativePath) : new Uri(relativePath, UriKind.Relative);
      using var request = new HttpRequestMessage(method, uri);
      if (contentFactory != null) request.Content = contentFactory();
      if (meiliApiKey is { Length: > 0 } key && client.DefaultRequestHeaders.Authorization == null)
        request.Headers.Authorization = new("Bearer", key);
      return await client.SendAsync(request, cancel);
    }

    Exception? lastError = null;
    for (int attempt = 0; attempt <= numRetries; attempt++)
    {
      var node = NextNode();
      using var request = new HttpRequestMessage(method, new Uri(node.BaseUri, relativePath));
      if (contentFactory != null) request.Content = contentFactory();
      if (typesenseApiKey != null)
        request.Headers.TryAddWithoutValidation("X-TYPESENSE-API-KEY", typesenseApiKey);
      else if (!client.DefaultRequestHeaders.Contains("X-TYPESENSE-API-KEY"))
        request.Headers.TryAddWithoutValidation("X-TYPESENSE-API-KEY", "");

      using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(cancel);
      if (connectionTimeoutSeconds > 0)
        timeoutCts.CancelAfter(TimeSpan.FromSeconds(connectionTimeoutSeconds));

      try
      {
        var response = await client.SendAsync(request, timeoutCts.Token);
        var code = (int)response.StatusCode;
        if (code is >= 1 and < 500)
        {
          MarkNode(node, true);
          return response;
        }
        MarkNode(node, false);
        if (attempt == numRetries) return response;
        response.Dispose();
      }
      catch (Exception ex) when (ex is HttpRequestException || (ex is OperationCanceledException && !cancel.IsCancellationRequested))
      {
        MarkNode(node, false);
        lastError = ex;
        if (attempt == numRetries) throw;
      }

      await Task.Delay(100, cancel);
    }
    throw lastError ?? new HttpRequestException("Typesense request failed.");
  }

  private async Task Commit(Func<Task<HttpResponseMessage>> send, bool allowExisting = false)
  {
    if (!meili)
    {
      using var response = await send();
      if (allowExisting && response.StatusCode == HttpStatusCode.Conflict) return;
      response.EnsureSuccessStatusCode();
      return;
    }

    JsonObject? task;
    try
    {
      using var response = await send();
      if (allowExisting && response.StatusCode == HttpStatusCode.Conflict) return;
      response.EnsureSuccessStatusCode();
      var job = (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("taskUid").GetInt64();
      using var timeout = taskTimeoutMs > 0 ? new CancellationTokenSource(TimeSpan.FromMilliseconds(taskTimeoutMs)) : null;
      var ct = timeout?.Token ?? CancellationToken.None;
      while (true)
      {
        using var poll = await SendAsync(HttpMethod.Get, $"tasks/{job}", cancel: ct);
        poll.EnsureSuccessStatusCode();
        task = await poll.Content.ReadFromJsonAsync<JsonObject>(ct);
        var status = task?["status"]?.ToString();
        if (status is "succeeded" or "failed" or "canceled") break;
        await Task.Delay(50, ct);
      }
    }
    catch (Exception error) when (error is HttpRequestException or OperationCanceledException or JsonException or KeyNotFoundException or InvalidOperationException)
    {
      throw new InvalidOperationException("Meilisearch task request failed.");
    }

    var finalStatus = task?["status"]?.ToString();
    if (finalStatus == "succeeded") return;
    if (allowExisting && finalStatus == "failed" && task?["error"]?["code"]?.ToString() == "index_already_exists") return;
    throw new InvalidOperationException("Meilisearch did not complete its task.");
  }

  public async Task CreateIndex(string name, JsonElement? schema = null)
  {
    var config = schema.HasValue ? Object(schema.Value) : null;
    if (meili)
    {
      await Commit(() => SendAsync(HttpMethod.Post, "indexes", () => JsonContent.Create(new { uid = name, primaryKey = "id" })), true);
      foreach (var key in new[] { "searchable", "filterable", "sortable" })
      {
        var values = Values(config?[key + "Fields"]);
        if (values.Length > 0)
          await Commit(() => SendAsync(HttpMethod.Put, PathFor(name) + "/settings/" + key + "-attributes", () => JsonContent.Create(values)));
      }
      return;
    }
    var fields = new JsonArray();
    if (config == null) fields.Add(new JsonObject { ["name"] = ".*", ["type"] = "auto" });
    else if (config["fields"] is JsonObject schemaFields)
    {
      foreach (var (key, value) in schemaFields)
      {
        var type = value!.ToString() switch { "text" => "string*", "number" => "float", "boolean" => "bool", "date" => "int64", "geo" => "geopoint", _ => "string" };
        var field = new JsonObject { ["name"] = key, ["type"] = type, ["facet"] = Values(config["filterableFields"]).Contains(key), ["sort"] = Values(config["sortableFields"]).Contains(key) };
        if (type == "string*") field["optional"] = true;
        fields.Add(field);
      }
    }
    await Commit(() => SendAsync(HttpMethod.Post, "collections", () => JsonContent.Create(new { name, fields, enable_nested_fields = true })), true);
  }

  public async Task DeleteIndex(string name) => await Commit(() => SendAsync(HttpMethod.Delete, PathFor(name)));

  public async Task Index(string indexName, string id, JsonElement document)
  {
    var doc = Document(id, document);
    var path = PathFor(indexName) + "/documents";
    await Commit(() => meili
      ? SendAsync(HttpMethod.Post, path + "?primaryKey=id", () => JsonContent.Create(new[] { doc }))
      : SendAsync(HttpMethod.Post, path + "?action=upsert", () => JsonContent.Create(doc)));
  }

  public async Task Delete(string indexName, string id) =>
    await Commit(() => SendAsync(HttpMethod.Delete, PathFor(indexName) + "/documents/" + Uri.EscapeDataString(id)));

  public async Task<JsonElement?> GetDocument(string indexName, string id)
  {
    using var response = await SendAsync(HttpMethod.Get, PathFor(indexName) + "/documents/" + Uri.EscapeDataString(id));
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
      try { await Commit(() => SendAsync(HttpMethod.Post, path + "?primaryKey=id", () => JsonContent.Create(docs))); }
      catch (Exception error) when (error is HttpRequestException or InvalidOperationException or OperationCanceledException)
      {
        failed = documents.Length;
        foreach (var doc in documents) errors[doc.GetProperty("id").ToString()] = error.Message;
      }
    }
    else
    {
      var payload = string.Join('\n', docs.Select(doc => doc.ToJsonString()));
      using var response = await SendAsync(HttpMethod.Post, path + "/import?action=upsert", () => new StringContent(payload, Encoding.UTF8, "text/plain"));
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
    var text = FormatScalar(value);
    if (meili) return field + " = " + '"' + text.Replace("\\", "\\\\").Replace("\"", "\\\"") + '"';
    if (value?.GetValueKind() != JsonValueKind.String) return field + ":=" + text;
    if (text.Contains('`')) throw new ArgumentException("Typesense string filters cannot contain backticks");
    return field + ":=`" + text + "`";
  }

  private async Task<JsonObject> Query(string index, JsonObject args)
  {
    var path = PathFor(index) + (meili ? "/search" : "/documents/search");
    using var response = meili
      ? await SendAsync(HttpMethod.Post, path, () => JsonContent.Create(args))
      : await SendAsync(HttpMethod.Get, path + QueryString.Create(args.Select(pair => new KeyValuePair<string, string?>(pair.Key, FormatScalar(pair.Value)))));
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
    var pageNum = options["page"]?.GetValue<double>() ?? 1;
    var sizeNum = options["perPage"]?.GetValue<double>() ?? 20;
    if (!double.IsInteger(pageNum) || !double.IsInteger(sizeNum) || pageNum < 1 || sizeNum < 0)
      throw new ArgumentException("Invalid search page or perPage");
    var page = (long)pageNum;
    var size = (long)sizeNum;
    var offset = (page - 1) * size;
    var timer = Stopwatch.StartNew();
    var text = options["text"]?.ToString() ?? "";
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
    if (!meili) for (long start = 250; start < size && offset + start < total && raw.Count == start; start += 250)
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
