using System.Collections.Concurrent;
using System.Diagnostics;
using System.Globalization;
using System.Net;
using System.Net.Http.Headers;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Amazon;
using Amazon.Runtime;
using Amazon.SQS;
using Amazon.SQS.Model;
using Molecule.Core;
using Molecule.Core.Delegates;
using Npgsql;

namespace Molecule.Api;

public sealed record ElasticsearchOptions(
  string? Node = null,
  string? ApiKey = null,
  string? Username = null,
  string? Password = null,
  int RequestTimeoutMs = 30_000,
  int MaxRetries = 3,
  string? IndexPrefix = null);

public sealed record PostgresSearchOptions(
  string SearchConfig = "english",
  string TablePrefix = "search_",
  bool UseGinIndex = true);

public sealed record SqsOptions(
  string? Region = null,
  string? AccessKeyId = null,
  string? SecretAccessKey = null,
  string? Endpoint = null,
  bool AutoCreateQueues = false);

internal static class SearchVendorHelpers
{
  internal static JsonElement ToJsonElement(object? value) =>
    JsonSerializer.SerializeToElement(value, JsonSerializerOptions.Web);

  internal static JsonObject ToJsonObject(JsonElement element) =>
    JsonNode.Parse(element.GetRawText())?.AsObject() ?? new JsonObject();

  internal static string[] ReadStringArray(JsonElement element, string property)
  {
    if (element.ValueKind != JsonValueKind.Object || !element.TryGetProperty(property, out var prop) || prop.ValueKind != JsonValueKind.Array)
      return [];
    List<string> values = [];
    foreach (var item in prop.EnumerateArray())
      if (item.ValueKind == JsonValueKind.String && item.GetString() is { } s)
        values.Add(s);
    return [.. values];
  }

  internal static bool TryReadInt(JsonElement element, string property, out int value, out bool invalid)
  {
    value = 0;
    invalid = false;
    if (element.ValueKind != JsonValueKind.Object || !element.TryGetProperty(property, out var prop) || prop.ValueKind == JsonValueKind.Undefined || prop.ValueKind == JsonValueKind.Null)
      return false;
    if (prop.ValueKind != JsonValueKind.Number)
    {
      invalid = true;
      return true;
    }
    if (prop.TryGetInt32(out value))
      return true;
    invalid = true;
    return true;
  }

  internal static string ExtractFirstTextField(JsonElement source, bool skipId)
  {
    if (source.ValueKind != JsonValueKind.Object) return "";
    foreach (var prop in source.EnumerateObject())
    {
      if (skipId && prop.Name == "id") continue;
      if (prop.Value.ValueKind == JsonValueKind.String)
        return prop.Value.GetString() ?? "";
    }
    return "";
  }

  internal static string ExtractFirstTextField(JsonObject source, bool skipId)
  {
    foreach (var (key, value) in source)
    {
      if (skipId && key == "id") continue;
      if (value is JsonValue jv && jv.TryGetValue<string>(out var s))
        return s;
    }
    return "";
  }

  internal static string EscapeHtmlAndApplyMarkers(string text, string marker) =>
    text
      .Replace("&", "&amp;", StringComparison.Ordinal)
      .Replace("<", "&lt;", StringComparison.Ordinal)
      .Replace(">", "&gt;", StringComparison.Ordinal)
      .Replace(marker + "[", "<em>", StringComparison.Ordinal)
      .Replace(marker + "]", "</em>", StringComparison.Ordinal);

  internal static string ExtractConcatenatedText(JsonElement document)
  {
    if (document.ValueKind != JsonValueKind.Object) return "";
    List<string> parts = [];
    foreach (var prop in document.EnumerateObject())
    {
      if (prop.Value.ValueKind == JsonValueKind.String)
      {
        parts.Add(prop.Value.GetString() ?? "");
      }
      else if (prop.Value.ValueKind == JsonValueKind.Array)
      {
        List<string> items = [];
        foreach (var item in prop.Value.EnumerateArray())
          if (item.ValueKind == JsonValueKind.String)
            items.Add(item.GetString() ?? "");
        parts.Add(string.Join(' ', items));
      }
    }
    return string.Join(' ', parts);
  }
}

public sealed class ElasticsearchResponseException(HttpStatusCode statusCode, string? errorType, string message)
  : Exception(message)
{
  public HttpStatusCode StatusCode { get; } = statusCode;
  public string? ErrorType { get; } = errorType;
}

public sealed class ElasticsearchSearchProvider : ISearchProvider, ISearch
{
  static readonly IReadOnlyDictionary<string, string> FieldTypeMap = new Dictionary<string, string>(StringComparer.Ordinal)
  {
    ["text"] = "text",
    ["keyword"] = "keyword",
    ["number"] = "double",
    ["boolean"] = "boolean",
    ["date"] = "date",
    ["geo"] = "geo_point",
  };

  readonly HttpClient http;
  readonly Uri baseUri;
  readonly AuthenticationHeaderValue? authHeader;
  readonly int requestTimeoutMs;
  readonly int maxRetries;
  readonly string? indexPrefix;

  public ElasticsearchSearchProvider(HttpClient http, ElasticsearchOptions? options = null, Func<string, string?>? env = null)
  {
    this.http = http;
    env ??= Environment.GetEnvironmentVariable;
    var node = options?.Node ?? env("ELASTICSEARCH_URL") ?? http.BaseAddress?.ToString() ?? "http://localhost:9200";
    baseUri = new Uri(node.TrimEnd('/') + "/");
    var apiKey = options?.ApiKey ?? env("ELASTICSEARCH_API_KEY");
    var username = options?.Username ?? env("ELASTICSEARCH_USERNAME");
    var password = options?.Password ?? env("ELASTICSEARCH_PASSWORD");
    if (!string.IsNullOrEmpty(apiKey))
      authHeader = new AuthenticationHeaderValue("ApiKey", apiKey);
    else if (!string.IsNullOrEmpty(username) && !string.IsNullOrEmpty(password))
      authHeader = new AuthenticationHeaderValue("Basic", Convert.ToBase64String(Encoding.UTF8.GetBytes($"{username}:{password}")));
    requestTimeoutMs = options?.RequestTimeoutMs ?? 30_000;
    maxRetries = Math.Max(0, options?.MaxRetries ?? 3);
    indexPrefix = options?.IndexPrefix;
  }

  string ResolveIndex(string name) => string.IsNullOrEmpty(indexPrefix) ? name : $"{indexPrefix}-{name}";

  static Exception MapSearchError(Exception error)
  {
    if (error is HttpRequestException or TaskCanceledException or OperationCanceledException)
    {
      return new InvalidOperationException(
        "Cannot reach Elasticsearch. Check ELASTICSEARCH_URL and that the cluster is running and reachable. " +
        "If the cluster requires auth, also check ELASTICSEARCH_API_KEY or ELASTICSEARCH_USERNAME/ELASTICSEARCH_PASSWORD.");
    }
    if (error is ElasticsearchResponseException response &&
        (response.StatusCode == HttpStatusCode.Unauthorized || response.StatusCode == HttpStatusCode.Forbidden))
    {
      return new InvalidOperationException(
        $"Elasticsearch rejected the request as unauthorized (HTTP {(int)response.StatusCode}). " +
        "Check ELASTICSEARCH_API_KEY or ELASTICSEARCH_USERNAME/ELASTICSEARCH_PASSWORD.");
    }
    return error;
  }

  async Task<T> RunMappedAsync<T>(Func<Task<T>> work)
  {
    try { return await work(); }
    catch (Exception ex) { throw MapSearchError(ex); }
  }

  async Task RunMappedAsync(Func<Task> work)
  {
    try { await work(); }
    catch (Exception ex) { throw MapSearchError(ex); }
  }

  async Task<(HttpStatusCode Status, string Body)> SendAsync(
    HttpMethod method,
    string relativePath,
    string? body = null,
    string contentType = "application/json",
    bool allow404 = false)
  {
    Exception? lastConnectivity = null;
    for (var attempt = 0; attempt <= maxRetries; attempt++)
    {
      using var request = new HttpRequestMessage(method, new Uri(baseUri, relativePath.TrimStart('/')));
      request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
      if (authHeader != null)
        request.Headers.Authorization = authHeader;
      if (body != null)
        request.Content = new StringContent(body, Encoding.UTF8, contentType);

      using var timeout = requestTimeoutMs > 0 ? new CancellationTokenSource(requestTimeoutMs) : null;
      try
      {
        using var response = await http.SendAsync(request, timeout?.Token ?? CancellationToken.None);
        var text = await response.Content.ReadAsStringAsync(timeout?.Token ?? CancellationToken.None);
        var status = response.StatusCode;
        if (response.IsSuccessStatusCode || (allow404 && status == HttpStatusCode.NotFound))
          return (status, text);

        if ((int)status is 502 or 503 or 504 && attempt < maxRetries)
          continue;

        string? errorType = null;
        string? errorReason = null;
        try
        {
          using var doc = JsonDocument.Parse(text);
          if (doc.RootElement.ValueKind == JsonValueKind.Object &&
              doc.RootElement.TryGetProperty("error", out var err) &&
              err.ValueKind == JsonValueKind.Object)
          {
            if (err.TryGetProperty("type", out var t) && t.ValueKind == JsonValueKind.String)
              errorType = t.GetString();
            if (err.TryGetProperty("reason", out var r) && r.ValueKind == JsonValueKind.String)
              errorReason = r.GetString();
          }
        }
        catch (JsonException) { }

        throw new ElasticsearchResponseException(
          status,
          errorType,
          errorReason ?? $"Elasticsearch request failed with HTTP {(int)status}");
      }
      catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException or OperationCanceledException)
      {
        lastConnectivity = ex;
        if (attempt >= maxRetries)
          throw;
      }
    }
    throw lastConnectivity ?? new HttpRequestException("Elasticsearch request failed.");
  }

  public Task CreateIndex(string name, JsonElement? schema = null) => RunMappedAsync(async () =>
  {
    var indexName = ResolveIndex(name);
    JsonObject? payload = null;
    if (schema is { ValueKind: JsonValueKind.Object } s)
    {
      var filterable = new HashSet<string>(SearchVendorHelpers.ReadStringArray(s, "filterableFields"), StringComparer.Ordinal);
      if (s.TryGetProperty("fields", out var fieldsEl) && fieldsEl.ValueKind == JsonValueKind.Object)
      {
        foreach (var field in fieldsEl.EnumerateObject())
        {
          var fieldType = field.Value.ValueKind == JsonValueKind.String ? field.Value.GetString() : null;
          if (fieldType == "text" && filterable.Contains(field.Name))
          {
            throw new InvalidOperationException(
              $"createIndex('{name}'): field '{field.Name}' is declared type 'text' AND listed in " +
              "filterableFields. Elasticsearch 'term' filters against a text-analyzed field " +
              "match ZERO documents with no error — this is an ES mapping mismatch, not a bug " +
              $"in your filter. Fix: change '{field.Name}' to type 'keyword' in the schema if you " +
              "only need exact-match filtering, or use two fields — one `text` field for full-" +
              "text search and a separate `keyword` field for filtering.");
          }
        }

        var properties = new JsonObject();
        foreach (var field in fieldsEl.EnumerateObject())
        {
          var fieldType = field.Value.ValueKind == JsonValueKind.String ? field.Value.GetString() ?? "" : "";
          var esType = FieldTypeMap.TryGetValue(fieldType, out var mapped) ? mapped : "text";
          properties[field.Name] = new JsonObject { ["type"] = esType };
        }
        payload = new JsonObject
        {
          ["mappings"] = new JsonObject { ["properties"] = properties },
        };
      }
    }

    try
    {
      await SendAsync(HttpMethod.Put, Uri.EscapeDataString(indexName), payload?.ToJsonString());
    }
    catch (ElasticsearchResponseException ex) when (ex.ErrorType == "resource_already_exists_exception")
    {
      // Idempotent createIndex
    }
  });

  public Task DeleteIndex(string name) => RunMappedAsync(async () =>
  {
    await SendAsync(HttpMethod.Delete, Uri.EscapeDataString(ResolveIndex(name)));
  });

  public Task Index(string indexName, string id, JsonElement document) => RunMappedAsync(async () =>
  {
    var resolved = ResolveIndex(indexName);
    await SendAsync(
      HttpMethod.Put,
      $"{Uri.EscapeDataString(resolved)}/_doc/{Uri.EscapeDataString(id)}?refresh=wait_for",
      document.GetRawText());
  });

  public Task<JsonElement> BulkIndex(string indexName, JsonElement[] documents) => RunMappedAsync(async () =>
  {
    if (documents.Length == 0)
      return SearchVendorHelpers.ToJsonElement(new { indexed = 0, failed = 0, errors = new Dictionary<string, string>() });

    var resolved = ResolveIndex(indexName);
    var ids = new string[documents.Length];
    var ndjson = new StringBuilder();
    for (var i = 0; i < documents.Length; i++)
    {
      var item = documents[i];
      var id = item.GetProperty("id").GetString() ?? "";
      ids[i] = id;
      var doc = item.GetProperty("document");
      var action = new JsonObject
      {
        ["index"] = new JsonObject { ["_index"] = resolved, ["_id"] = id },
      };
      ndjson.Append(action.ToJsonString()).Append('\n');
      ndjson.Append(doc.GetRawText()).Append('\n');
    }

    var (_, responseBody) = await SendAsync(
      HttpMethod.Post,
      "_bulk?refresh=wait_for",
      ndjson.ToString(),
      "application/x-ndjson");

    using var parsed = JsonDocument.Parse(responseBody);
    var items = parsed.RootElement.GetProperty("items");
    if (items.ValueKind != JsonValueKind.Array || items.GetArrayLength() != documents.Length)
      throw new InvalidOperationException("Elasticsearch returned incomplete bulk results.");

    var errors = new Dictionary<string, string>(StringComparer.Ordinal);
    var failed = 0;
    var idx = 0;
    foreach (var entry in items.EnumerateArray())
    {
      if (entry.TryGetProperty("index", out var indexEntry) &&
          indexEntry.ValueKind == JsonValueKind.Object &&
          indexEntry.TryGetProperty("error", out var err) &&
          err.ValueKind != JsonValueKind.Null && err.ValueKind != JsonValueKind.Undefined)
      {
        failed++;
        errors[ids[idx]] = "Elasticsearch rejected the document.";
      }
      idx++;
    }

    return SearchVendorHelpers.ToJsonElement(new
    {
      indexed = documents.Length - failed,
      failed,
      errors,
    });
  });

  public Task<JsonElement> Search(string indexName, JsonElement query) => RunMappedAsync(async () =>
  {
    var resolved = ResolveIndex(indexName);
    var page = 1;
    if (SearchVendorHelpers.TryReadInt(query, "page", out var parsedPage, out var pageInvalid))
    {
      if (pageInvalid || parsedPage < 1) throw new ArgumentOutOfRangeException(nameof(query), "Invalid search page or perPage");
      page = parsedPage;
    }
    var perPage = 20;
    if (SearchVendorHelpers.TryReadInt(query, "perPage", out var parsedPerPage, out var perPageInvalid))
    {
      if (perPageInvalid || parsedPerPage < 0) throw new ArgumentOutOfRangeException(nameof(query), "Invalid search page or perPage");
      perPage = parsedPerPage;
    }
    var from = (page - 1) * perPage;
    var sw = Stopwatch.StartNew();

    var text = query.TryGetProperty("text", out var textEl) && textEl.ValueKind == JsonValueKind.String
      ? textEl.GetString() ?? ""
      : "";
    var isBrowseMode = string.IsNullOrWhiteSpace(text);

    var mustClause = new JsonArray
    {
      isBrowseMode
        ? new JsonObject { ["match_all"] = new JsonObject() }
        : new JsonObject
          {
            ["multi_match"] = new JsonObject
            {
              ["query"] = text,
              ["type"] = "best_fields",
            },
          },
    };
    var boolQuery = new JsonObject { ["must"] = mustClause };

    if (query.TryGetProperty("filters", out var filtersEl) && filtersEl.ValueKind == JsonValueKind.Object)
    {
      var filterArr = new JsonArray();
      foreach (var filter in filtersEl.EnumerateObject())
      {
        filterArr.Add(new JsonObject
        {
          ["term"] = new JsonObject
          {
            [filter.Name] = new JsonObject
            {
              ["value"] = JsonNode.Parse(filter.Value.GetRawText()),
            },
          },
        });
      }
      boolQuery["filter"] = filterArr;
    }

    var searchBody = new JsonObject
    {
      ["query"] = new JsonObject { ["bool"] = boolQuery },
      ["from"] = from,
      ["size"] = perPage,
      ["track_total_hits"] = true,
    };

    if (query.TryGetProperty("sort", out var sortEl) && sortEl.ValueKind == JsonValueKind.Array && sortEl.GetArrayLength() > 0)
    {
      var sortArr = new JsonArray();
      foreach (var item in sortEl.EnumerateArray())
      {
        var field = item.GetProperty("field").GetString() ?? "";
        var dir = item.GetProperty("direction").GetString() ?? "asc";
        sortArr.Add(new JsonObject
        {
          [field] = new JsonObject { ["order"] = dir },
        });
      }
      searchBody["sort"] = sortArr;
    }

    var highlight = query.TryGetProperty("highlight", out var hlEl) && hlEl.ValueKind == JsonValueKind.True;
    if (highlight && !isBrowseMode)
    {
      searchBody["highlight"] = new JsonObject
      {
        ["fields"] = new JsonObject { ["*"] = new JsonObject() },
        ["pre_tags"] = new JsonArray("<em>"),
        ["post_tags"] = new JsonArray("</em>"),
        ["encoder"] = "html",
      };
    }

    var requestedFacets = SearchVendorHelpers.ReadStringArray(query, "facets");
    if (requestedFacets.Length > 0)
    {
      var aggs = new JsonObject();
      foreach (var facet in requestedFacets)
      {
        aggs[facet] = new JsonObject
        {
          ["terms"] = new JsonObject { ["field"] = facet, ["size"] = 100 },
        };
      }
      searchBody["aggs"] = aggs;
    }

    var (_, responseBody) = await SendAsync(
      HttpMethod.Post,
      $"{Uri.EscapeDataString(resolved)}/_search",
      searchBody.ToJsonString());

    var elapsed = (long)sw.ElapsedMilliseconds;
    using var doc = JsonDocument.Parse(responseBody);
    var hitsRoot = doc.RootElement.GetProperty("hits");
    long total = 0;
    if (hitsRoot.TryGetProperty("total", out var totalEl))
    {
      if (totalEl.ValueKind == JsonValueKind.Number)
        total = totalEl.GetInt64();
      else if (totalEl.ValueKind == JsonValueKind.Object && totalEl.TryGetProperty("value", out var v))
        total = v.GetInt64();
    }

    var hitsArr = new JsonArray();
    if (hitsRoot.TryGetProperty("hits", out var rawHits) && rawHits.ValueKind == JsonValueKind.Array)
    {
      foreach (var hit in rawHits.EnumerateArray())
      {
        var obj = new JsonObject
        {
          ["id"] = hit.TryGetProperty("_id", out var idEl) && idEl.ValueKind == JsonValueKind.String ? idEl.GetString() : "",
          ["score"] = hit.TryGetProperty("_score", out var scoreEl) && scoreEl.ValueKind == JsonValueKind.Number ? scoreEl.GetDouble() : 0.0,
          ["document"] = hit.TryGetProperty("_source", out var srcEl) && srcEl.ValueKind == JsonValueKind.Object
            ? JsonNode.Parse(srcEl.GetRawText())
            : new JsonObject(),
        };
        if (hit.TryGetProperty("highlight", out var hitHl) && hitHl.ValueKind == JsonValueKind.Object)
          obj["highlights"] = JsonNode.Parse(hitHl.GetRawText());
        hitsArr.Add(obj);
      }
    }

    var facetsObj = new JsonObject();
    if (requestedFacets.Length > 0 &&
        doc.RootElement.TryGetProperty("aggregations", out var aggsRoot) &&
        aggsRoot.ValueKind == JsonValueKind.Object)
    {
      foreach (var facet in requestedFacets)
      {
        if (aggsRoot.TryGetProperty(facet, out var agg) &&
            agg.ValueKind == JsonValueKind.Object &&
            agg.TryGetProperty("buckets", out var buckets) &&
            buckets.ValueKind == JsonValueKind.Array)
        {
          var list = new JsonArray();
          foreach (var bucket in buckets.EnumerateArray())
          {
            var key = bucket.TryGetProperty("key", out var kEl)
              ? (kEl.ValueKind == JsonValueKind.String ? kEl.GetString() ?? "" : kEl.GetRawText())
              : "";
            var count = bucket.TryGetProperty("doc_count", out var cEl) && cEl.ValueKind == JsonValueKind.Number
              ? cEl.GetInt64()
              : 0L;
            list.Add(new JsonObject { ["value"] = key, ["count"] = count });
          }
          facetsObj[facet] = list;
        }
      }
    }

    var result = new JsonObject
    {
      ["hits"] = hitsArr,
      ["total"] = total,
      ["page"] = page,
      ["perPage"] = perPage,
      ["processingTimeMs"] = elapsed,
    };
    if (facetsObj.Count > 0)
      result["facets"] = facetsObj;

    return SearchVendorHelpers.ToJsonElement(result);
  });

  public Task Delete(string indexName, string id) => RunMappedAsync(async () =>
  {
    var resolved = ResolveIndex(indexName);
    await SendAsync(
      HttpMethod.Delete,
      $"{Uri.EscapeDataString(resolved)}/_doc/{Uri.EscapeDataString(id)}?refresh=wait_for");
  });

  public Task<JsonElement[]> Suggest(string indexName, string query, JsonElement? options = null) => RunMappedAsync<JsonElement[]>(async () =>
  {
    var resolved = ResolveIndex(indexName);
    var limit = options is { ValueKind: JsonValueKind.Object } opt &&
                opt.TryGetProperty("limit", out var limEl) && limEl.ValueKind == JsonValueKind.Number
      ? limEl.GetInt32()
      : 10;
    var fuzzy = options is { ValueKind: JsonValueKind.Object } optF &&
                optF.TryGetProperty("fuzzy", out var fzEl) && fzEl.ValueKind == JsonValueKind.True;
    var fields = options is { ValueKind: JsonValueKind.Object } optFields
      ? SearchVendorHelpers.ReadStringArray(optFields, "fields")
      : [];

    var mm = new JsonObject { ["query"] = query };
    if (fuzzy) mm["fuzziness"] = "AUTO";
    else mm["type"] = "phrase_prefix";
    if (fields.Length > 0)
      mm["fields"] = new JsonArray(fields.Select(f => (JsonNode)JsonValue.Create(f)!).ToArray());

    var payload = new JsonObject
    {
      ["query"] = new JsonObject { ["multi_match"] = mm },
      ["size"] = limit,
    };

    var (_, responseBody) = await SendAsync(
      HttpMethod.Post,
      $"{Uri.EscapeDataString(resolved)}/_search",
      payload.ToJsonString());

    using var doc = JsonDocument.Parse(responseBody);
    List<JsonElement> suggestions = [];
    if (doc.RootElement.TryGetProperty("hits", out var hitsRoot) &&
        hitsRoot.TryGetProperty("hits", out var rawHits) &&
        rawHits.ValueKind == JsonValueKind.Array)
    {
      foreach (var hit in rawHits.EnumerateArray())
      {
        var source = hit.TryGetProperty("_source", out var src) ? src : default;
        var text = SearchVendorHelpers.ExtractFirstTextField(source, skipId: false);
        var score = hit.TryGetProperty("_score", out var scoreEl) && scoreEl.ValueKind == JsonValueKind.Number
          ? scoreEl.GetDouble()
          : 0.0;
        suggestions.Add(SearchVendorHelpers.ToJsonElement(new { text, score }));
      }
    }
    return [.. suggestions];
  });

  public Task<JsonElement?> GetDocument(string indexName, string id) => RunMappedAsync<JsonElement?>(async () =>
  {
    var resolved = ResolveIndex(indexName);
    var (status, responseBody) = await SendAsync(
      HttpMethod.Get,
      $"{Uri.EscapeDataString(resolved)}/_doc/{Uri.EscapeDataString(id)}",
      allow404: true);
    if (status == HttpStatusCode.NotFound)
      return null;
    using var doc = JsonDocument.Parse(responseBody);
    if (doc.RootElement.TryGetProperty("_source", out var src) && src.ValueKind != JsonValueKind.Null && src.ValueKind != JsonValueKind.Undefined)
      return src.Clone();
    return null;
  });

  static double ReadDouble(JsonNode? node)
  {
    if (node is null) return 0.0;
    if (node is JsonValue jv)
    {
      if (jv.TryGetValue<double>(out var d)) return d;
      if (jv.TryGetValue<long>(out var l)) return l;
      if (jv.TryGetValue<int>(out var i)) return i;
      if (jv.TryGetValue<JsonElement>(out var el) && el.ValueKind == JsonValueKind.Number) return el.GetDouble();
      if (jv.TryGetValue<string>(out var s) && double.TryParse(s, NumberStyles.Float, CultureInfo.InvariantCulture, out var p)) return p;
    }
    return 0.0;
  }

  public Task CreateAsync(string index) => CreateIndex(index);
  public Task IndexAsync(string index, SearchDocument document) =>
    Index(index, document.Id, SearchVendorHelpers.ToJsonElement(new { title = document.Title }));
  public async Task<IReadOnlyList<SearchDocument>> SearchAsync(string index, string query)
  {
    var res = await Search(index, SearchVendorHelpers.ToJsonElement(new { text = query }));
    List<SearchDocument> docs = [];
    foreach (var hit in res.GetProperty("hits").EnumerateArray())
    {
      var id = hit.GetProperty("id").GetString() ?? "";
      var title = hit.GetProperty("document").TryGetProperty("title", out var t) ? t.GetString() ?? "" : "";
      docs.Add(new SearchDocument(id, title));
    }
    return docs;
  }
  public Task DropAsync(string index) => DeleteIndex(index);
}

public sealed class PostgresSearchProvider(DatabaseApi database, PostgresSearchOptions? options = null) : ISearchProvider, ISearch
{
  static readonly Regex NonIdentifier = new(@"[^a-zA-Z0-9_]", RegexOptions.CultureInvariant);
  static readonly Regex Whitespace = new(@"\s+", RegexOptions.CultureInvariant);
  static readonly IReadOnlyDictionary<string, string> CastForSort = new Dictionary<string, string>(StringComparer.Ordinal)
  {
    ["number"] = "::double precision",
    ["date"] = "::timestamptz",
    ["boolean"] = "::boolean",
  };

  readonly string searchConfig = options?.SearchConfig ?? "english";
  readonly string tablePrefix = options?.TablePrefix ?? "search_";
  readonly bool useGinIndex = options?.UseGinIndex ?? true;

  string TableName(string name) => SanitizeIdentifier($"{tablePrefix}{name}");
  string MetaTable => SanitizeIdentifier($"{tablePrefix}schema_meta");
  static string SanitizeIdentifier(string name) => NonIdentifier.Replace(name, "_");
  static string QuoteIdentifier(string name) => $"\"{name}\"";

  public static string? BuildTsQuery(string text)
  {
    var trimmed = text.Trim();
    if (trimmed.Length == 0) return null;
    var tokens = Whitespace.Split(trimmed).Where(static t => t.Length > 0);
    return string.Join(" & ", tokens.Select(static t => $"'{t.Replace("\\", "\\\\", StringComparison.Ordinal).Replace("'", "''", StringComparison.Ordinal)}':*"));
  }

  Task<SqlResult> QueryAsync(string sql, params object?[] values) =>
    database.GetActiveTransaction() is { } tx ? tx.Query(sql, values) : database.Query(sql, values);

  Task UpdateSchemaAsync(Func<Task> change) =>
    database.WithTransaction(async () =>
    {
      await QueryAsync("SELECT pg_advisory_xact_lock(hashtext(current_schema()), hashtext($1))", MetaTable);
      await change();
      return true;
    });

  static bool IsUndefinedTableError(Exception ex)
  {
    if (ex is PostgresException pg && pg.SqlState == "42P01") return true;
    var prop = ex.GetType().GetProperty("Code") ?? ex.GetType().GetProperty("SqlState");
    if (prop?.GetValue(ex) is string code && code == "42P01") return true;
    return ex.Data["code"] is string dataCode && dataCode == "42P01";
  }

  async Task<Dictionary<string, string>> GetFieldTypesAsync(string table)
  {
    try
    {
      var result = await QueryAsync($"SELECT fields FROM {QuoteIdentifier(MetaTable)} WHERE table_name = $1", table);
      if (result.Rows.Count == 0 || result.Rows[0] is not JsonObject row) return [];
      var raw = row["fields"];
      if (raw is null) return [];
      JsonObject? obj = raw is JsonValue jv && jv.TryGetValue<string>(out var json)
        ? JsonNode.Parse(json)?.AsObject()
        : raw as JsonObject;
      if (obj is null) return [];
      var map = new Dictionary<string, string>(StringComparer.Ordinal);
      foreach (var (k, v) in obj)
        if (v is JsonValue fv && fv.TryGetValue<string>(out var s))
          map[k] = s;
      return map;
    }
    catch (Exception ex) when (IsUndefinedTableError(ex))
    {
      return [];
    }
  }

  public Task CreateIndex(string name, JsonElement? schema = null)
  {
    var table = TableName(name);
    return UpdateSchemaAsync(async () =>
    {
      await QueryAsync(
        $"CREATE TABLE IF NOT EXISTS {QuoteIdentifier(table)} (id TEXT PRIMARY KEY, document JSONB NOT NULL, search_vector TSVECTOR, content TEXT NOT NULL DEFAULT '')");
      await QueryAsync(
        $"ALTER TABLE {QuoteIdentifier(table)} ADD COLUMN IF NOT EXISTS content TEXT NOT NULL DEFAULT ''");
      if (useGinIndex)
      {
        await QueryAsync(
          $"CREATE INDEX IF NOT EXISTS {QuoteIdentifier($"idx_{table}_search")} ON {QuoteIdentifier(table)} USING GIN(search_vector)");
      }
      await QueryAsync(
        $"CREATE INDEX IF NOT EXISTS {QuoteIdentifier($"idx_{table}_document")} ON {QuoteIdentifier(table)} USING GIN(document)");
      if (schema is { ValueKind: JsonValueKind.Object } s &&
          s.TryGetProperty("fields", out var fields) &&
          fields.ValueKind == JsonValueKind.Object &&
          fields.EnumerateObject().Any())
      {
        await QueryAsync(
          $"CREATE TABLE IF NOT EXISTS {QuoteIdentifier(MetaTable)} (table_name TEXT PRIMARY KEY, fields JSONB NOT NULL)");
        await QueryAsync(
          $"INSERT INTO {QuoteIdentifier(MetaTable)} (table_name, fields) VALUES ($1, $2)\n             ON CONFLICT (table_name) DO UPDATE SET fields = $2",
          table, fields.GetRawText());
      }
    });
  }

  public Task DeleteIndex(string name)
  {
    var table = TableName(name);
    return UpdateSchemaAsync(async () =>
    {
      await QueryAsync($"DROP TABLE IF EXISTS {QuoteIdentifier(table)} CASCADE");
      var metadata = await QueryAsync("SELECT to_regclass($1) IS NOT NULL AS present", QuoteIdentifier(MetaTable));
      var present = metadata.Rows.Count > 0 &&
                    metadata.Rows[0] is JsonObject row &&
                    row["present"] is JsonValue jv &&
                    jv.TryGetValue<bool>(out var b) && b;
      if (present)
        await QueryAsync($"DELETE FROM {QuoteIdentifier(MetaTable)} WHERE table_name = $1", table);
    });
  }

  public Task Index(string indexName, string id, JsonElement document)
  {
    var table = TableName(indexName);
    var textContent = SearchVendorHelpers.ExtractConcatenatedText(document);
    return QueryAsync(
      $"INSERT INTO {QuoteIdentifier(table)} (id, document, search_vector, content)\n         VALUES ($1, $2, to_tsvector($3, $4), $4)\n         ON CONFLICT (id)\n         DO UPDATE SET document = $2, search_vector = to_tsvector($3, $4), content = $4",
      id, document.GetRawText(), searchConfig, textContent);
  }

  public async Task<JsonElement> BulkIndex(string indexName, JsonElement[] documents)
  {
    var table = TableName(indexName);
    if (documents.Length == 0)
      return SearchVendorHelpers.ToJsonElement(new { indexed = 0, failed = 0, errors = new Dictionary<string, string>() });

    List<string> rows = [];
    List<object?> parameters = [];
    foreach (var doc in documents)
    {
      var id = doc.GetProperty("id").GetString() ?? "";
      var body = doc.GetProperty("document");
      var textContent = SearchVendorHelpers.ExtractConcatenatedText(body);
      var b = parameters.Count;
      rows.Add($"(${b + 1}, ${b + 2}, to_tsvector(${b + 3}, ${b + 4}), ${b + 4})");
      parameters.Add(id);
      parameters.Add(body.GetRawText());
      parameters.Add(searchConfig);
      parameters.Add(textContent);
    }

    var batchSql =
      $"INSERT INTO {QuoteIdentifier(table)} (id, document, search_vector, content)\n" +
      $"        VALUES {string.Join(", ", rows)}\n" +
      "        ON CONFLICT (id) DO UPDATE SET\n" +
      "          document = EXCLUDED.document,\n" +
      "          search_vector = EXCLUDED.search_vector,\n" +
      "          content = EXCLUDED.content";

    try
    {
      await QueryAsync(batchSql, [.. parameters]);
      return SearchVendorHelpers.ToJsonElement(new { indexed = documents.Length, failed = 0, errors = new Dictionary<string, string>() });
    }
    catch
    {
      var errors = new Dictionary<string, string>(StringComparer.Ordinal);
      var failed = 0;
      foreach (var doc in documents)
      {
        var id = doc.GetProperty("id").GetString() ?? "";
        var body = doc.GetProperty("document");
        try
        {
          var textContent = SearchVendorHelpers.ExtractConcatenatedText(body);
          await QueryAsync(
            $"INSERT INTO {QuoteIdentifier(table)} (id, document, search_vector, content)\n         VALUES ($1, $2, to_tsvector($3, $4), $4)\n         ON CONFLICT (id)\n         DO UPDATE SET document = $2, search_vector = to_tsvector($3, $4), content = $4",
            id, body.GetRawText(), searchConfig, textContent);
        }
        catch (Exception ex)
        {
          failed++;
          errors[id] = ex.Message;
        }
      }
      return SearchVendorHelpers.ToJsonElement(new { indexed = documents.Length - failed, failed, errors });
    }
  }

  public async Task<JsonElement> Search(string indexName, JsonElement searchQuery)
  {
    var table = TableName(indexName);
    var page = 1;
    if (SearchVendorHelpers.TryReadInt(searchQuery, "page", out var parsedPage, out var pageInvalid))
    {
      if (pageInvalid || parsedPage < 1) throw new ArgumentOutOfRangeException(nameof(searchQuery), "Invalid search page or perPage");
      page = parsedPage;
    }
    var perPage = 20;
    if (SearchVendorHelpers.TryReadInt(searchQuery, "perPage", out var parsedPerPage, out var perPageInvalid))
    {
      if (perPageInvalid || parsedPerPage < 0) throw new ArgumentOutOfRangeException(nameof(searchQuery), "Invalid search page or perPage");
      perPage = parsedPerPage;
    }
    var offset = (page - 1) * perPage;
    var sw = Stopwatch.StartNew();

    var text = searchQuery.TryGetProperty("text", out var textEl) && textEl.ValueKind == JsonValueKind.String
      ? textEl.GetString() ?? ""
      : "";
    var tsQuery = BuildTsQuery(text);

    List<object?> whereParams = [];
    int? configParamIdx = null;
    int? queryParamIdx = null;
    string whereClause;
    if (tsQuery is null)
    {
      whereClause = "1 = 1";
    }
    else
    {
      whereParams.Add(searchConfig);
      configParamIdx = whereParams.Count;
      whereParams.Add(tsQuery);
      queryParamIdx = whereParams.Count;
      whereClause = $"search_vector @@ to_tsquery(${configParamIdx}, ${queryParamIdx})";
    }

    if (searchQuery.TryGetProperty("filters", out var filtersEl) && filtersEl.ValueKind == JsonValueKind.Object)
    {
      foreach (var filter in filtersEl.EnumerateObject())
      {
        whereParams.Add(filter.Name);
        var fieldParam = whereParams.Count;
        whereParams.Add(ConvertFilterValue(filter.Value));
        var valueParam = whereParams.Count;
        whereClause += $" AND document->>${fieldParam}::text = ${valueParam}";
      }
    }

    List<object?> parameters = [.. whereParams];
    var paramIndex = parameters.Count + 1;

    var rankExpr = queryParamIdx is not null
      ? $"ts_rank(search_vector, to_tsquery(${configParamIdx}, ${queryParamIdx}))"
      : "0";

    var orderClause = queryParamIdx is not null ? $"{rankExpr} DESC, id ASC" : "id ASC";
    if (searchQuery.TryGetProperty("sort", out var sortEl) && sortEl.ValueKind == JsonValueKind.Array && sortEl.GetArrayLength() > 0)
    {
      var fieldTypes = await GetFieldTypesAsync(table);
      List<string> orderParts = [];
      foreach (var s in sortEl.EnumerateArray())
      {
        var field = s.GetProperty("field").GetString() ?? "";
        var dir = s.GetProperty("direction").GetString() == "asc" ? "ASC" : "DESC";
        parameters.Add(field);
        var p = paramIndex++;
        var cast = fieldTypes.TryGetValue(field, out var ft) && CastForSort.TryGetValue(ft, out var c) ? c : "";
        orderParts.Add($"(document->>${p}::text){cast} {dir}");
      }
      orderClause = string.Join(", ", orderParts) + ", id ASC";
    }

    var highlight = searchQuery.TryGetProperty("highlight", out var hlEl) && hlEl.ValueKind == JsonValueKind.True;
    var marker = highlight && queryParamIdx is not null ? Guid.NewGuid().ToString("N") : null;
    var highlightSelect = "";
    if (marker is not null)
    {
      parameters.Add($"StartSel={marker}[, StopSel={marker}]");
      highlightSelect = $", ts_headline(${configParamIdx}, content, to_tsquery(${configParamIdx}, ${queryParamIdx}), ${paramIndex++}) AS headline";
    }

    var sql =
      $"SELECT id, document, {rankExpr} AS score{highlightSelect}\n" +
      $"        FROM {QuoteIdentifier(table)}\n" +
      $"        WHERE {whereClause}\n" +
      $"        ORDER BY {orderClause}\n" +
      $"        LIMIT ${paramIndex++} OFFSET ${paramIndex++}";
    parameters.Add(perPage);
    parameters.Add(offset);

    var countSql = $"SELECT COUNT(*) AS total FROM {QuoteIdentifier(table)} WHERE {whereClause}";

    var dataTask = QueryAsync(sql, [.. parameters]);
    var countTask = QueryAsync(countSql, [.. whereParams]);
    await Task.WhenAll(dataTask, countTask);
    var dataResult = dataTask.Result;
    var countResult = countTask.Result;

    var elapsed = (long)sw.ElapsedMilliseconds;
    long total = 0;
    if (countResult.Rows.Count > 0 && countResult.Rows[0] is JsonObject crow && crow["total"] is { } totalNode)
      total = ParseLong(totalNode);

    var hits = new JsonArray();
    foreach (var item in dataResult.Rows)
    {
      if (item is not JsonObject row) continue;
      var docNode = ParseJsonField(row["document"]);
      var hit = new JsonObject
      {
        ["id"] = row["id"]?.ToString() ?? "",
        ["score"] = ParseDouble(row["score"]),
        ["document"] = docNode,
      };
      if (marker is not null && row["headline"] is JsonValue hv && hv.TryGetValue<string>(out var headline) && headline.Length > 0)
      {
        hit["highlights"] = new JsonObject
        {
          ["_content"] = new JsonArray(SearchVendorHelpers.EscapeHtmlAndApplyMarkers(headline, marker)),
        };
      }
      hits.Add(hit);
    }

    var requestedFacets = SearchVendorHelpers.ReadStringArray(searchQuery, "facets");
    var facets = new JsonObject();
    if (requestedFacets.Length > 0)
    {
      var tasks = requestedFacets.Select(async field =>
      {
        List<object?> facetParams = [.. whereParams, field];
        var fieldParamIdx = facetParams.Count;
        var facetSql =
          $"SELECT document->>${fieldParamIdx}::text AS value, COUNT(*) AS count\n" +
          $"              FROM {QuoteIdentifier(table)}\n" +
          $"              WHERE {whereClause}\n" +
          "              GROUP BY 1\n" +
          "              ORDER BY 2 DESC, 1 ASC\n" +
          "              LIMIT 100";
        var res = await QueryAsync(facetSql, [.. facetParams]);
        var counts = new JsonArray();
        foreach (var rowNode in res.Rows)
        {
          if (rowNode is not JsonObject row || row["value"] is null) continue;
          var val = row["value"]!.ToString();
          counts.Add(new JsonObject
          {
            ["value"] = val,
            ["count"] = ParseLong(row["count"]),
          });
        }
        return (field, counts);
      });
      foreach (var (field, counts) in await Task.WhenAll(tasks))
        facets[field] = counts;
    }

    var output = new JsonObject
    {
      ["hits"] = hits,
      ["total"] = total,
      ["page"] = page,
      ["perPage"] = perPage,
      ["processingTimeMs"] = elapsed,
    };
    if (facets.Count > 0)
      output["facets"] = facets;

    return SearchVendorHelpers.ToJsonElement(output);
  }

  public Task Delete(string indexName, string id) =>
    QueryAsync($"DELETE FROM {QuoteIdentifier(TableName(indexName))} WHERE id = $1", id);

  public async Task<JsonElement[]> Suggest(string indexName, string queryText, JsonElement? options = null)
  {
    var table = TableName(indexName);
    var limit = options is { ValueKind: JsonValueKind.Object } opt &&
                opt.TryGetProperty("limit", out var limEl) && limEl.ValueKind == JsonValueKind.Number
      ? limEl.GetInt32()
      : 10;
    var tsQuery = BuildTsQuery(queryText);
    if (tsQuery is null) return [];

    var sql =
      $"SELECT id, document, ts_rank(search_vector, to_tsquery($1, $2)) AS score\n" +
      $"        FROM {QuoteIdentifier(table)}\n" +
      "        WHERE search_vector @@ to_tsquery($1, $2)\n" +
      "        ORDER BY score DESC, id ASC\n" +
      "        LIMIT $3";

    var result = await QueryAsync(sql, searchConfig, tsQuery, limit);
    List<JsonElement> suggestions = [];
    foreach (var rowNode in result.Rows)
    {
      if (rowNode is not JsonObject row) continue;
      var docObj = ParseJsonField(row["document"]) as JsonObject ?? new JsonObject();
      suggestions.Add(SearchVendorHelpers.ToJsonElement(new
      {
        text = SearchVendorHelpers.ExtractFirstTextField(docObj, skipId: true),
        score = ParseDouble(row["score"]),
      }));
    }
    return [.. suggestions];
  }

  public async Task<JsonElement?> GetDocument(string indexName, string id)
  {
    var result = await QueryAsync($"SELECT document FROM {QuoteIdentifier(TableName(indexName))} WHERE id = $1", id);
    if (result.Rows.Count == 0 || result.Rows[0] is not JsonObject row)
      return null;
    var node = ParseJsonField(row["document"]);
    return SearchVendorHelpers.ToJsonElement(node);
  }

  static object? ConvertFilterValue(JsonElement value) => value.ValueKind switch
  {
    JsonValueKind.String => value.GetString(),
    JsonValueKind.Number => value.GetRawText(),
    JsonValueKind.True => "true",
    JsonValueKind.False => "false",
    JsonValueKind.Null => null,
    _ => value.GetRawText(),
  };

  static JsonNode ParseJsonField(JsonNode? node)
  {
    if (node is null) return new JsonObject();
    if (node is JsonValue jv && jv.TryGetValue<string>(out var json))
      return JsonNode.Parse(json) ?? new JsonObject();
    return node.DeepClone();
  }

  static long ParseLong(JsonNode? node)
  {
    if (node is null) return 0;
    if (node is JsonValue jv)
    {
      if (jv.TryGetValue<long>(out var l)) return l;
      if (jv.TryGetValue<int>(out var i)) return i;
      if (jv.TryGetValue<string>(out var s) && long.TryParse(s, NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsed)) return parsed;
    }
    return 0;
  }

  static double ParseDouble(JsonNode? node)
  {
    if (node is null) return 0;
    if (node is JsonValue jv)
    {
      if (jv.TryGetValue<double>(out var d)) return d;
      if (jv.TryGetValue<long>(out var l)) return l;
      if (jv.TryGetValue<string>(out var s) && double.TryParse(s, NumberStyles.Float, CultureInfo.InvariantCulture, out var parsed)) return parsed;
    }
    return 0;
  }

  static double ReadDouble(JsonNode? node)
  {
    if (node is null) return 0.0;
    if (node is JsonValue jv)
    {
      if (jv.TryGetValue<double>(out var d)) return d;
      if (jv.TryGetValue<long>(out var l)) return l;
      if (jv.TryGetValue<int>(out var i)) return i;
      if (jv.TryGetValue<JsonElement>(out var el) && el.ValueKind == JsonValueKind.Number) return el.GetDouble();
      if (jv.TryGetValue<string>(out var s) && double.TryParse(s, NumberStyles.Float, CultureInfo.InvariantCulture, out var p)) return p;
    }
    return 0.0;
  }

  public Task CreateAsync(string index) => CreateIndex(index);
  public Task IndexAsync(string index, SearchDocument document) =>
    Index(index, document.Id, SearchVendorHelpers.ToJsonElement(new { title = document.Title }));
  public async Task<IReadOnlyList<SearchDocument>> SearchAsync(string index, string query)
  {
    var res = await Search(index, SearchVendorHelpers.ToJsonElement(new { text = query }));
    List<SearchDocument> docs = [];
    foreach (var hit in res.GetProperty("hits").EnumerateArray())
    {
      var id = hit.GetProperty("id").GetString() ?? "";
      var title = hit.GetProperty("document").TryGetProperty("title", out var t) ? t.GetString() ?? "" : "";
      docs.Add(new SearchDocument(id, title));
    }
    return docs;
  }
  public Task DropAsync(string index) => DeleteIndex(index);
}

public sealed class SqliteSearchProvider(DatabaseApi database, AnalyticsApi? analytics = null) : ISearchProvider, ISearch
{
  static readonly Regex WordRegex = new(@"[\p{L}\p{N}\p{Co}][\p{L}\p{N}\p{M}\p{Co}]*", RegexOptions.CultureInvariant);
  readonly ConditionalWeakTable<ISqlPool, ConcurrentDictionary<string, byte>> ensuredIndexes = new();
  readonly ConditionalWeakTable<ISqlPool, ConcurrentDictionary<string, Task>> pendingCreations = new();

  public static (string Docs, string Fts) Tables(string name)
  {
    var key = Convert.ToHexString(Encoding.Unicode.GetBytes(name)).ToLowerInvariant();
    return ($"molecule_search_docs_{key}", $"molecule_search_fts_{key}");
  }

  public static string MatchExpression(string text)
  {
    var matches = WordRegex.Matches(text);
    if (matches.Count == 0) return "\"\"";
    return string.Join(' ', matches.Select(static m => $"\"{m.Value}\"*"));
  }

  static string JsonPath(string field) => "$." + JsonSerializer.Serialize(field);

  static int RequireInt(JsonElement element, string name, int fallback, int min)
  {
    if (element.ValueKind != JsonValueKind.Object || !element.TryGetProperty(name, out var prop) || prop.ValueKind == JsonValueKind.Null || prop.ValueKind == JsonValueKind.Undefined)
      return fallback;
    if (prop.ValueKind != JsonValueKind.Number || !prop.TryGetInt32(out var val) || val < min)
      throw new ArgumentOutOfRangeException(name, $"{name} must be a safe integer of at least {min}");
    return val;
  }

  Task<SqlResult> QueryAsync(string sql, params object?[] values) =>
    database.GetActiveTransaction() is { } tx ? tx.Query(sql, values) : database.Query(sql, values);

  async Task<T> TrackAsync<T>(string operation, Func<Task<T>> work)
  {
    try { return await work(); }
    catch (Exception ex)
    {
      if (analytics != null) await analytics.TrackBondFailure("search-sqlite", operation, ex);
      throw;
    }
  }

  async Task TrackAsync(string operation, Func<Task> work)
  {
    try { await work(); }
    catch (Exception ex)
    {
      if (analytics != null) await analytics.TrackBondFailure("search-sqlite", operation, ex);
      throw;
    }
  }

  ISqlPool? PoolCacheKey() =>
    database.HasPool() && database.GetActiveTransaction() is null ? database.GetPool() : null;

  public Task CreateIndex(string name, JsonElement? schema = null) => TrackAsync("createIndex", async () =>
  {
    var cacheKey = PoolCacheKey();
    if (cacheKey != null)
    {
      if (ensuredIndexes.TryGetValue(cacheKey, out var ready) && ready.ContainsKey(name))
        return;
      if (pendingCreations.TryGetValue(cacheKey, out var pendingMap) && pendingMap.TryGetValue(name, out var inFlight))
      {
        await inFlight;
        return;
      }
    }

    var (docs, fts) = Tables(name);
    var hasSearchable = schema is { ValueKind: JsonValueKind.Object } s &&
                        s.TryGetProperty("searchableFields", out var sfEl) &&
                        sfEl.ValueKind == JsonValueKind.Array;
    var filter = "";
    if (hasSearchable)
    {
      var allowed = SearchVendorHelpers.ReadStringArray(schema!.Value, "searchableFields");
      var hex = Convert.ToHexString(Encoding.UTF8.GetBytes(JsonSerializer.Serialize(allowed))).ToLowerInvariant();
      filter = $"AND field.key IN (SELECT value FROM json_each(CAST(X'{hex}' AS TEXT)))";
    }

    var content =
      "(SELECT coalesce(group_concat(part.value, ' '), '')\n" +
      "    FROM json_each(new.document) AS field,\n" +
      "         json_each(CASE WHEN field.type = 'array' THEN field.value ELSE json_array(field.atom) END) AS part\n" +
      $"    WHERE field.type IN ('text', 'array') AND part.type = 'text' {filter})";

    async Task ExecuteAsync()
    {
      await database.WithTransaction(async () =>
      {
        await QueryAsync(
          $"CREATE TABLE IF NOT EXISTS {docs} (\n" +
          "      rowid INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE,\n" +
          "      document TEXT NOT NULL CHECK(json_type(document) = 'object'))");
        await QueryAsync($"CREATE VIRTUAL TABLE IF NOT EXISTS {fts} USING fts5(content)");
        await QueryAsync(
          $"CREATE TRIGGER IF NOT EXISTS {docs}_insert AFTER INSERT ON {docs} BEGIN\n" +
          $"      INSERT INTO {fts}(rowid, content) VALUES (new.rowid, {content}); END");
        await QueryAsync(
          $"CREATE TRIGGER IF NOT EXISTS {docs}_update AFTER UPDATE OF document ON {docs} BEGIN\n" +
          $"      UPDATE {fts} SET content = {content} WHERE rowid = new.rowid; END");
        await QueryAsync(
          $"CREATE TRIGGER IF NOT EXISTS {docs}_delete AFTER DELETE ON {docs} BEGIN\n" +
          $"      DELETE FROM {fts} WHERE rowid = old.rowid; END");
        return true;
      });
    }

    if (cacheKey is null)
    {
      await ExecuteAsync();
      return;
    }

    var pending = pendingCreations.GetOrCreateValue(cacheKey);
    var run = ExecuteAsync();
    pending[name] = run;
    try
    {
      await run;
      ensuredIndexes.GetOrCreateValue(cacheKey)[name] = 1;
    }
    finally
    {
      pending.TryRemove(new KeyValuePair<string, Task>(name, run));
    }
  });

  public Task DeleteIndex(string name) => TrackAsync("deleteIndex", async () =>
  {
    if (database.HasPool())
    {
      var pool = database.GetPool();
      if (ensuredIndexes.TryGetValue(pool, out var ready)) ready.TryRemove(name, out _);
      if (pendingCreations.TryGetValue(pool, out var pending)) pending.TryRemove(name, out _);
    }
    var (docs, fts) = Tables(name);
    await database.WithTransaction(async () =>
    {
      await QueryAsync($"DROP TABLE IF EXISTS {docs}");
      await QueryAsync($"DROP TABLE IF EXISTS {fts}");
      return true;
    });
  });

  Task IndexCoreAsync(string name, string id, JsonElement document)
  {
    var (docs, _) = Tables(name);
    return QueryAsync(
      $"INSERT INTO {docs}(id, document) VALUES (?, ?)\n    ON CONFLICT(id) DO UPDATE SET document = excluded.document",
      id, document.GetRawText());
  }

  public Task Index(string indexName, string id, JsonElement document) =>
    TrackAsync("index", () => IndexCoreAsync(indexName, id, document));

  public Task<JsonElement> BulkIndex(string indexName, JsonElement[] documents) => TrackAsync("bulkIndex", async () =>
  {
    var indexed = 0;
    var failed = 0;
    var errors = new Dictionary<string, string>(StringComparer.Ordinal);
    if (documents.Length == 0)
      return SearchVendorHelpers.ToJsonElement(new { indexed, failed, errors });

    await database.WithTransaction(async () =>
    {
      foreach (var doc in documents)
      {
        var id = doc.GetProperty("id").GetString() ?? "";
        var body = doc.GetProperty("document");
        try
        {
          await IndexCoreAsync(indexName, id, body);
          indexed++;
        }
        catch (Exception ex)
        {
          if (analytics != null) await analytics.TrackBondFailure("search-sqlite", "bulkIndex", ex);
          failed++;
          errors[id] = "SQLite rejected the document.";
        }
      }
      return true;
    });
    return SearchVendorHelpers.ToJsonElement(new { indexed, failed, errors });
  });

  public Task BulkDelete(string name, IReadOnlyList<string> ids) => TrackAsync("bulkDelete", async () =>
  {
    if (ids.Count == 0) return;
    var (docs, _) = Tables(name);
    await QueryAsync(
      $"DELETE FROM {docs} WHERE id IN (SELECT value FROM json_each(?))",
      JsonSerializer.Serialize(ids));
  });

  public Task Delete(string indexName, string id) => TrackAsync("delete", async () =>
  {
    var (docs, _) = Tables(indexName);
    await QueryAsync(
      $"DELETE FROM {docs} WHERE id IN (SELECT value FROM json_each(?))",
      JsonSerializer.Serialize(new[] { id }));
  });

  public Task<JsonElement?> GetDocument(string indexName, string id) => TrackAsync<JsonElement?>("getDocument", async () =>
  {
    var (docs, _) = Tables(indexName);
    var result = await QueryAsync($"SELECT document FROM {docs} WHERE id = ?", id);
    if (result.Rows.Count == 0 || result.Rows[0] is not JsonObject row || row["document"] is not JsonValue jv || !jv.TryGetValue<string>(out var json))
      return null;
    using var doc = JsonDocument.Parse(json);
    return doc.RootElement.Clone();
  });

  public Task<JsonElement> Search(string indexName, JsonElement request) => TrackAsync("search", async () =>
  {
    var sw = Stopwatch.StartNew();
    var (docs, fts) = Tables(indexName);
    var page = RequireInt(request, "page", 1, 1);
    var perPage = RequireInt(request, "perPage", 20, 0);
    var offsetLong = (long)(page - 1) * perPage;
    if (offsetLong < 0 || offsetLong > int.MaxValue)
      throw new ArgumentOutOfRangeException("offset", "offset must be a safe integer of at least 0");
    var offset = (int)offsetLong;

    var text = request.TryGetProperty("text", out var textEl) && textEl.ValueKind == JsonValueKind.String
      ? textEl.GetString() ?? ""
      : "";
    var matching = !string.IsNullOrWhiteSpace(text);

    List<string> predicates = [];
    List<object?> parameters = [];
    var from = $"FROM {docs} AS d";
    if (matching)
    {
      from += $" JOIN {fts} ON {fts}.rowid = d.rowid";
      predicates.Add($"{fts} MATCH ?");
      parameters.Add(MatchExpression(text));
    }

    if (request.TryGetProperty("filters", out var filtersEl) && filtersEl.ValueKind == JsonValueKind.Object)
    {
      foreach (var filter in filtersEl.EnumerateObject())
      {
        var fieldPath = JsonPath(filter.Name);
        if (filter.Value.ValueKind == JsonValueKind.Number && filter.Value.TryGetDouble(out var d) && double.IsFinite(d))
        {
          predicates.Add("(json_type(d.document, ?) IN ('integer', 'real') AND json_extract(d.document, ?) = json_extract(?, '$'))");
          parameters.Add(fieldPath);
          parameters.Add(fieldPath);
          parameters.Add(filter.Value.GetRawText());
        }
        else
        {
          predicates.Add("(d.document -> ?) = ?");
          parameters.Add(fieldPath);
          parameters.Add(filter.Value.GetRawText());
        }
      }
    }

    if (predicates.Count > 0)
      from += " WHERE " + string.Join(" AND ", predicates);

    List<string> sort = [];
    List<object?> sortParams = [];
    if (request.TryGetProperty("sort", out var sortEl) && sortEl.ValueKind == JsonValueKind.Array)
    {
      foreach (var item in sortEl.EnumerateArray())
      {
        var field = item.GetProperty("field").GetString() ?? "";
        var dir = item.GetProperty("direction").GetString() == "desc" ? "DESC" : "ASC";
        sort.Add($"json_extract(d.document, ?) {dir}");
        sortParams.Add(JsonPath(field));
      }
    }
    if (matching && sort.Count == 0) sort.Add("score DESC");
    sort.Add("d.id ASC");

    var highlight = request.TryGetProperty("highlight", out var hlEl) && hlEl.ValueKind == JsonValueKind.True;
    var marker = matching && highlight ? Guid.NewGuid().ToString() : "";
    var snippet = marker.Length > 0 ? $", snippet({fts}, 0, ?, ?, ' ... ', 24) AS snippet" : "";
    List<object?> snippetParams = marker.Length > 0 ? [marker + "[", marker + "]"] : [];

    var requestedFacets = SearchVendorHelpers.ReadStringArray(request, "facets");

    return await database.WithTransaction(async () =>
    {
      List<object?> dataParams = [.. snippetParams, .. parameters, .. sortParams, perPage, offset];
      var dataResult = await QueryAsync(
        $"SELECT d.id, d.document, {(matching ? $"-{fts}.rank" : "0")} AS score{snippet}\n" +
        $"       {from} ORDER BY {string.Join(", ", sort)} LIMIT ? OFFSET ?",
        [.. dataParams]);

      var countResult = await QueryAsync($"SELECT count(*) AS total {from}", [.. parameters]);
      long total = 0;
      if (countResult.Rows.Count > 0 && countResult.Rows[0] is JsonObject crow && crow["total"] is JsonValue tv)
        total = tv.GetValue<long>();

      var facets = new JsonObject();
      foreach (var field in requestedFacets.Distinct(StringComparer.Ordinal))
      {
        List<object?> facetParams = [JsonPath(field), .. parameters];
        var buckets = await QueryAsync(
          "SELECT CASE json_type(bucket) WHEN 'text' THEN json_extract(bucket, '$') ELSE bucket END AS value,\n" +
          $"            count(*) AS count FROM (SELECT d.document -> ? AS bucket {from})\n" +
          "         WHERE bucket IS NOT NULL AND bucket != 'null'\n" +
          "         GROUP BY value ORDER BY count DESC, value ASC LIMIT 100",
          [.. facetParams]);
        var list = new JsonArray();
        foreach (var rowNode in buckets.Rows)
        {
          if (rowNode is not JsonObject row) continue;
          list.Add(new JsonObject
          {
            ["value"] = row["value"]?.ToString() ?? "",
            ["count"] = row["count"] is JsonValue cv ? cv.GetValue<long>() : 0L,
          });
        }
        facets[field] = list;
      }

      var hits = new JsonArray();
      foreach (var rowNode in dataResult.Rows)
      {
        if (rowNode is not JsonObject row) continue;
        var docJson = row["document"]?.ToString() ?? "{}";
        var score = ReadDouble(row["score"]);
        var hit = new JsonObject
        {
          ["id"] = row["id"]?.ToString() ?? "",
          ["document"] = JsonNode.Parse(docJson) ?? new JsonObject(),
          ["score"] = score,
        };
        if (marker.Length > 0 && row["snippet"] is JsonValue sn && sn.TryGetValue<string>(out var snippetText))
        {
          hit["highlights"] = new JsonObject
          {
            ["_content"] = new JsonArray(SearchVendorHelpers.EscapeHtmlAndApplyMarkers(snippetText, marker)),
          };
        }
        hits.Add(hit);
      }

      var output = new JsonObject
      {
        ["hits"] = hits,
        ["page"] = page,
        ["perPage"] = perPage,
        ["total"] = total,
        ["processingTimeMs"] = (long)sw.ElapsedMilliseconds,
      };
      if (requestedFacets.Length > 0)
        output["facets"] = facets;

      return SearchVendorHelpers.ToJsonElement(output);
    });
  });

  public Task<JsonElement[]> Suggest(string indexName, string text, JsonElement? options = null) => TrackAsync<JsonElement[]>("suggest", async () =>
  {
    var limit = options is { ValueKind: JsonValueKind.Object } opt
      ? RequireInt(opt, "limit", 10, 0)
      : 10;
    if (string.IsNullOrWhiteSpace(text) || limit == 0)
      return [];

    var (docs, fts) = Tables(indexName);
    var hasFields = options is { ValueKind: JsonValueKind.Object } o &&
                    o.TryGetProperty("fields", out var fieldsEl) &&
                    fieldsEl.ValueKind == JsonValueKind.Array;
    var fields = hasFields ? SearchVendorHelpers.ReadStringArray(options!.Value, "fields") : null;
    var labels = fields != null
      ? "JOIN json_each(?) AS preferred ON preferred.value = field.key\n       WHERE field.type = 'text' ORDER BY preferred.key"
      : "WHERE field.type = 'text' AND field.key <> 'id' ORDER BY field.id";

    List<object?> parameters = [];
    if (fields != null) parameters.Add(JsonSerializer.Serialize(fields));
    parameters.Add(MatchExpression(text));
    parameters.Add(limit);

    var result = await QueryAsync(
      $"SELECT (SELECT field.value FROM json_each(d.document) AS field {labels} LIMIT 1) AS text,\n" +
      $"       -{fts}.rank AS score FROM {fts} JOIN {docs} AS d ON d.rowid = {fts}.rowid\n" +
      $"     WHERE {fts} MATCH ? AND text IS NOT NULL ORDER BY score DESC, d.id ASC LIMIT ?",
      [.. parameters]);

    List<JsonElement> suggestions = [];
    foreach (var rowNode in result.Rows)
    {
      if (rowNode is not JsonObject row) continue;
      var label = row["text"]?.ToString() ?? "";
      var score = ReadDouble(row["score"]);
      suggestions.Add(SearchVendorHelpers.ToJsonElement(new { text = label, score }));
    }
    return [.. suggestions];
  });

  static double ReadDouble(JsonNode? node)
  {
    if (node is null) return 0.0;
    if (node is JsonValue jv)
    {
      if (jv.TryGetValue<double>(out var d)) return d;
      if (jv.TryGetValue<long>(out var l)) return l;
      if (jv.TryGetValue<int>(out var i)) return i;
      if (jv.TryGetValue<JsonElement>(out var el) && el.ValueKind == JsonValueKind.Number) return el.GetDouble();
      if (jv.TryGetValue<string>(out var s) && double.TryParse(s, NumberStyles.Float, CultureInfo.InvariantCulture, out var p)) return p;
    }
    return 0.0;
  }

  public Task CreateAsync(string index) => CreateIndex(index);
  public Task IndexAsync(string index, SearchDocument document) =>
    Index(index, document.Id, SearchVendorHelpers.ToJsonElement(new { title = document.Title }));
  public async Task<IReadOnlyList<SearchDocument>> SearchAsync(string index, string query)
  {
    var res = await Search(index, SearchVendorHelpers.ToJsonElement(new { text = query }));
    List<SearchDocument> docs = [];
    foreach (var hit in res.GetProperty("hits").EnumerateArray())
    {
      var id = hit.GetProperty("id").GetString() ?? "";
      var title = hit.GetProperty("document").TryGetProperty("title", out var t) ? t.GetString() ?? "" : "";
      docs.Add(new SearchDocument(id, title));
    }
    return docs;
  }
  public Task DropAsync(string index) => DeleteIndex(index);
}

public sealed class SqsQueueProvider : IMessageQueue, IAsyncDisposable
{
  readonly IAmazonSQS client;
  readonly bool ownsClient;
  readonly bool autoCreateQueues;
  readonly ILogSink? logger;
  readonly ConcurrentDictionary<string, SqsChannel> queues = new(StringComparer.Ordinal);
  readonly ConcurrentDictionary<string, string> queueUrls = new(StringComparer.Ordinal);

  public SqsQueueProvider(SqsOptions? options = null, Func<string, string?>? env = null, ILogSink? logger = null)
    : this(CreateClient(options, env ?? Environment.GetEnvironmentVariable), ownsClient: true, options?.AutoCreateQueues ?? false, logger)
  {
  }

  public SqsQueueProvider(IAmazonSQS client, bool autoCreateQueues = false, ILogSink? logger = null)
    : this(client, ownsClient: false, autoCreateQueues, logger)
  {
  }

  SqsQueueProvider(IAmazonSQS client, bool ownsClient, bool autoCreateQueues, ILogSink? logger)
  {
    this.client = client;
    this.ownsClient = ownsClient;
    this.autoCreateQueues = autoCreateQueues;
    this.logger = logger;
  }

  static IAmazonSQS CreateClient(SqsOptions? options, Func<string, string?> env)
  {
    var region = options?.Region ?? env("AWS_REGION") ?? "us-east-1";
    var endpoint = options?.Endpoint ?? env("SQS_ENDPOINT");
    var config = new AmazonSQSConfig();
    if (!string.IsNullOrEmpty(endpoint))
    {
      config.ServiceURL = endpoint;
      config.AuthenticationRegion = region;
    }
    else
    {
      config.RegionEndpoint = RegionEndpoint.GetBySystemName(region);
    }

    var accessKey = options?.AccessKeyId ?? env("AWS_ACCESS_KEY_ID");
    var secretKey = options?.SecretAccessKey ?? env("AWS_SECRET_ACCESS_KEY");
    if (!string.IsNullOrEmpty(accessKey) && !string.IsNullOrEmpty(secretKey))
      return new AmazonSQSClient(new BasicAWSCredentials(accessKey, secretKey), config);
    return new AmazonSQSClient(config);
  }

  static bool IsQueueDoesNotExist(Exception error) =>
    error is QueueDoesNotExistException ||
    (error is AmazonSQSException sqs &&
     (string.Equals(sqs.ErrorCode, "AWS.SimpleQueueService.NonExistentQueue", StringComparison.Ordinal) ||
      string.Equals(sqs.ErrorCode, "QueueDoesNotExist", StringComparison.Ordinal)));

  internal async Task<string> GetQueueUrlAsync(string name)
  {
    if (queueUrls.TryGetValue(name, out var cached))
      return cached;

    try
    {
      var result = await client.GetQueueUrlAsync(new GetQueueUrlRequest { QueueName = name });
      queueUrls[name] = result.QueueUrl;
      return result.QueueUrl;
    }
    catch (Exception ex) when (autoCreateQueues && IsQueueDoesNotExist(ex))
    {
      logger?.Write(Severity.Warn, $"SQS queue \"{name}\" does not exist — auto-creating a standard queue (autoCreateQueues is enabled)");
      var created = await client.CreateQueueAsync(new CreateQueueRequest { QueueName = name });
      queueUrls[name] = created.QueueUrl;
      return created.QueueUrl;
    }
    catch (Exception ex)
    {
      logger?.Write(Severity.Error, $"SQS getQueueUrl error for queue \"{name}\" — the queue must already exist in AWS. Create it via createQueue(), the AWS console, or infrastructure-as-code, or pass {{ autoCreateQueues: true }} to createProvider() to create it automatically:", ex);
      throw;
    }
  }

  public IQueue Queue(string name) =>
    queues.GetOrAdd(name, n => new SqsChannel(client, n, () => GetQueueUrlAsync(n), logger));

  public async Task<string[]> ListQueuesAsync()
  {
    var result = await client.ListQueuesAsync(new ListQueuesRequest());
    var urls = result.QueueUrls ?? [];
    return urls.Select(static url => url.Split('/').LastOrDefault() ?? url).ToArray();
  }

  public string[] ListQueues() => ListQueuesAsync().GetAwaiter().GetResult();

  public async Task<IManagedQueue> CreateQueueAsync(string name, QueueCreateOptions? options = null)
  {
    var attributes = new Dictionary<string, string>(StringComparer.Ordinal);
    if (options?.VisibilityTimeout is { } vt)
      attributes["VisibilityTimeout"] = ((long)Math.Truncate(vt)).ToString(CultureInfo.InvariantCulture);
    if (options?.MessageRetentionSeconds is { } retention and > 0)
      attributes["MessageRetentionPeriod"] = ((long)Math.Truncate(retention)).ToString(CultureInfo.InvariantCulture);
    if (options?.MaxMessageSize is { } maxSize and > 0)
      attributes["MaximumMessageSize"] = maxSize.ToString(CultureInfo.InvariantCulture);

    if (options?.DeadLetterQueue is { } dlq)
    {
      var dlqUrl = await GetQueueUrlAsync(dlq.Name);
      var dlqAttrs = await client.GetQueueAttributesAsync(new GetQueueAttributesRequest
      {
        QueueUrl = dlqUrl,
        AttributeNames = ["QueueArn"],
      });
      dlqAttrs.Attributes.TryGetValue("QueueArn", out var arn);
      attributes["RedrivePolicy"] = JsonSerializer.Serialize(new
      {
        deadLetterTargetArn = arn,
        maxReceiveCount = dlq.MaxReceiveCount,
      });
    }

    var fifo = (options?.Fifo ?? false) || name.EndsWith(".fifo", StringComparison.Ordinal);
    if (fifo) attributes["FifoQueue"] = "true";
    var queueName = fifo && !name.EndsWith(".fifo", StringComparison.Ordinal) ? $"{name}.fifo" : name;

    var result = await client.CreateQueueAsync(new CreateQueueRequest
    {
      QueueName = queueName,
      Attributes = attributes.Count > 0 ? attributes : null,
    });
    queueUrls[name] = result.QueueUrl;
    return (IManagedQueue)Queue(name);
  }

  public async Task DeleteQueueAsync(string name)
  {
    var url = await GetQueueUrlAsync(name);
    await client.DeleteQueueAsync(new DeleteQueueRequest { QueueUrl = url });
    queues.TryRemove(name, out _);
    queueUrls.TryRemove(name, out _);
  }

  public async Task SendAsync<T>(string queue, T message, CancellationToken cancel = default)
  {
    cancel.ThrowIfCancellationRequested();
    await Queue(queue).SendAsync(new JsonObject { ["body"] = JsonSerializer.SerializeToNode(message) });
  }

  public async Task<T?> ReceiveAsync<T>(string queue, CancellationToken cancel = default)
  {
    cancel.ThrowIfCancellationRequested();
    var managed = (IManagedQueue)Queue(queue);
    var batch = await managed.ReceiveAsync(new JsonObject { ["maxMessages"] = 1 });
    var first = batch.FirstOrDefault()?.AsObject();
    if (first is null) return default;
    var value = first["body"] is { } body ? body.Deserialize<T>() : default;
    await managed.AckAsync(first);
    return value;
  }

  public ValueTask DisposeAsync()
  {
    if (ownsClient) client.Dispose();
    return ValueTask.CompletedTask;
  }
}

public sealed class SqsChannel(IAmazonSQS client, string name, Func<Task<string>> getUrl, ILogSink? logger = null) : IManagedQueue
{
  const int ReconnectInitialDelayMs = 1000;
  const int ReconnectMaxDelayMs = 30000;

  readonly SemaphoreSlim urlLock = new(1, 1);
  readonly ConcurrentDictionary<string, Task> settlements = new(StringComparer.Ordinal);
  string? resolvedUrl;

  public string Name { get; } = name;

  async Task<string> ResolveUrlAsync()
  {
    if (resolvedUrl is not null) return resolvedUrl;
    await urlLock.WaitAsync();
    try
    {
      resolvedUrl ??= await getUrl();
      return resolvedUrl;
    }
    finally
    {
      urlLock.Release();
    }
  }

  static Dictionary<string, MessageAttributeValue>? BuildAttributes(JsonObject message)
  {
    if (message["attributes"] is not JsonObject attrs || attrs.Count == 0)
      return null;
    var map = new Dictionary<string, MessageAttributeValue>(StringComparer.Ordinal);
    foreach (var (key, value) in attrs)
    {
      if (value is null) continue;
      var isNumber = value is JsonValue jv && jv.GetValueKind() == JsonValueKind.Number;
      map[key] = new MessageAttributeValue
      {
        DataType = isNumber ? "Number" : "String",
        StringValue = value is JsonValue v && v.TryGetValue<string>(out var s) ? s : value.ToJsonString(),
      };
    }
    return map;
  }

  public async Task<string> SendAsync(JsonObject message)
  {
    var url = await ResolveUrlAsync();
    var isFifo = url.EndsWith(".fifo", StringComparison.Ordinal);
    var id = message["id"]?.ToString() ?? Guid.NewGuid().ToString();
    var req = new SendMessageRequest
    {
      QueueUrl = url,
      MessageBody = message["body"]?.ToJsonString() ?? "null",
      MessageAttributes = BuildAttributes(message),
      MessageGroupId = message["groupId"]?.ToString(),
      MessageDeduplicationId = message["deduplicationId"]?.ToString() ?? (isFifo ? id : null),
    };
    if (message["delaySeconds"] is JsonValue dv && dv.TryGetValue<int>(out var delay))
      req.DelaySeconds = delay;
    var result = await client.SendMessageAsync(req);
    return string.IsNullOrEmpty(result.MessageId) ? id : result.MessageId;
  }

  public async Task<string[]> SendBatchAsync(IEnumerable<JsonObject> batch)
  {
    var url = await ResolveUrlAsync();
    var isFifo = url.EndsWith(".fifo", StringComparison.Ordinal);
    var list = batch.ToList();
    var entries = new List<SendMessageBatchRequestEntry>(list.Count);
    for (var i = 0; i < list.Count; i++)
    {
      var msg = list[i];
      var id = msg["id"]?.ToString() ?? Guid.NewGuid().ToString();
      var entry = new SendMessageBatchRequestEntry
      {
        Id = i.ToString(CultureInfo.InvariantCulture),
        MessageBody = msg["body"]?.ToJsonString() ?? "null",
        MessageAttributes = BuildAttributes(msg),
        MessageGroupId = msg["groupId"]?.ToString(),
        MessageDeduplicationId = msg["deduplicationId"]?.ToString() ?? (isFifo ? id : null),
      };
      if (msg["delaySeconds"] is JsonValue dv && dv.TryGetValue<int>(out var delay))
        entry.DelaySeconds = delay;
      entries.Add(entry);
    }

    List<string> ids = [];
    for (var i = 0; i < entries.Count; i += 10)
    {
      var chunk = entries.GetRange(i, Math.Min(10, entries.Count - i));
      var response = await client.SendMessageBatchAsync(new SendMessageBatchRequest
      {
        QueueUrl = url,
        Entries = chunk,
      });
      if (response.Successful != null)
      {
        foreach (var s in response.Successful)
          ids.Add(s.MessageId ?? s.Id ?? "");
      }
    }
    return [.. ids];
  }

  public async Task<JsonArray> ReceiveAsync(JsonObject? options = null)
  {
    var requested = options?["maxMessages"] is JsonValue mv && mv.TryGetValue<int>(out var max) ? max : 10;
    var maxMessages = Math.Min(requested, 10);
    if (maxMessages <= 0) return [];
    var url = await ResolveUrlAsync();
    var req = new ReceiveMessageRequest
    {
      QueueUrl = url,
      MaxNumberOfMessages = maxMessages,
      WaitTimeSeconds = options?["waitTimeSeconds"] is JsonValue wv && wv.TryGetValue<int>(out var wt) ? wt : 0,
      MessageAttributeNames = ["All"],
      MessageSystemAttributeNames = ["All"],
    };
    if (options?["visibilityTimeout"] is JsonValue vv && vv.TryGetValue<int>(out var vt))
      req.VisibilityTimeout = vt;

    var result = await client.ReceiveMessageAsync(req);
    var deliveries = new JsonArray();
    foreach (var msg in result.Messages ?? [])
    {
      JsonNode? body;
      try
      {
        body = JsonNode.Parse(msg.Body ?? "{}");
      }
      catch (JsonException)
      {
        body = JsonValue.Create(msg.Body);
      }

      var delivery = new JsonObject
      {
        ["id"] = msg.MessageId ?? "",
        ["body"] = body,
        ["receiptHandle"] = msg.ReceiptHandle ?? "",
        ["receiveCount"] = msg.Attributes != null &&
                           msg.Attributes.TryGetValue("ApproximateReceiveCount", out var rc) &&
                           int.TryParse(rc, NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsedRc)
          ? parsedRc
          : 1,
      };
      if (msg.Attributes != null &&
          msg.Attributes.TryGetValue("SentTimestamp", out var ts) &&
          long.TryParse(ts, NumberStyles.Integer, CultureInfo.InvariantCulture, out var ms))
      {
        delivery["sentTimestamp"] = DateTimeOffset.FromUnixTimeMilliseconds(ms).UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'");
      }
      if (msg.MessageAttributes is { Count: > 0 })
      {
        var attrs = new JsonObject();
        foreach (var (k, v) in msg.MessageAttributes)
          attrs[k] = v.StringValue ?? "";
        delivery["attributes"] = attrs;
      }
      deliveries.Add(delivery);
    }
    return deliveries;
  }

  Task SettleOnceAsync(string receiptHandle, Func<Task> operation)
  {
    var task = settlements.GetOrAdd(receiptHandle, _ => ExecuteAndClearOnErrorAsync(receiptHandle, operation));
    return task;
  }

  async Task ExecuteAndClearOnErrorAsync(string receiptHandle, Func<Task> operation)
  {
    try
    {
      await operation();
    }
    catch
    {
      settlements.TryRemove(receiptHandle, out _);
      throw;
    }
  }

  public async Task AckAsync(JsonObject delivery)
  {
    var url = await ResolveUrlAsync();
    var receipt = delivery["receiptHandle"]?.ToString() ?? "";
    await SettleOnceAsync(receipt, () => client.DeleteMessageAsync(new DeleteMessageRequest
    {
      QueueUrl = url,
      ReceiptHandle = receipt,
    }));
  }

  public async Task NackAsync(JsonObject delivery)
  {
    var url = await ResolveUrlAsync();
    var receipt = delivery["receiptHandle"]?.ToString() ?? "";
    await SettleOnceAsync(receipt, () => client.ChangeMessageVisibilityAsync(new ChangeMessageVisibilityRequest
    {
      QueueUrl = url,
      ReceiptHandle = receipt,
      VisibilityTimeout = 0,
    }));
  }

  public Action Subscribe(Func<JsonObject, Task> handler, JsonObject? options = null)
  {
    var cts = new CancellationTokenSource();
    var token = cts.Token;
    _ = Task.Run(async () =>
    {
      var attempt = 0;
      while (!token.IsCancellationRequested)
      {
        try
        {
          await ResolveUrlAsync();
          break;
        }
        catch (Exception ex) when (!token.IsCancellationRequested)
        {
          logger?.Write(Severity.Error, $"SQS subscribe error (queue \"{Name}\") — retrying:", ex);
          var delay = Math.Min(ReconnectMaxDelayMs, ReconnectInitialDelayMs * (1 << Math.Min(attempt, 10)));
          attempt++;
          try { await Task.Delay(delay, token); } catch (OperationCanceledException) { return; }
        }
      }

      var pollOptions = options?.DeepClone().AsObject() ?? new JsonObject();
      if (pollOptions["waitTimeSeconds"] is null)
        pollOptions["waitTimeSeconds"] = 20;

      while (!token.IsCancellationRequested)
      {
        try
        {
          var messages = await ReceiveAsync(pollOptions);
          foreach (var item in messages)
          {
            if (token.IsCancellationRequested) break;
            if (item is not JsonObject delivery) continue;
            try
            {
              await handler(delivery);
              await AckAsync(delivery);
            }
            catch (Exception ex)
            {
              logger?.Write(Severity.Error, "SQS message handler error:", ex);
            }
          }
        }
        catch (Exception ex) when (!token.IsCancellationRequested)
        {
          logger?.Write(Severity.Error, "SQS polling error:", ex);
          try { await Task.Delay(5000, token); } catch (OperationCanceledException) { break; }
        }
      }
    }, CancellationToken.None);

    return () =>
    {
      cts.Cancel();
      cts.Dispose();
    };
  }

  public async Task<int> SizeAsync()
  {
    var url = await ResolveUrlAsync();
    var result = await client.GetQueueAttributesAsync(new GetQueueAttributesRequest
    {
      QueueUrl = url,
      AttributeNames = ["ApproximateNumberOfMessages"],
    });
    if (result.Attributes != null &&
        result.Attributes.TryGetValue("ApproximateNumberOfMessages", out var raw) &&
        int.TryParse(raw, NumberStyles.Integer, CultureInfo.InvariantCulture, out var count))
      return count;
    return 0;
  }

  public async Task PurgeAsync()
  {
    var url = await ResolveUrlAsync();
    await client.PurgeQueueAsync(new PurgeQueueRequest { QueueUrl = url });
  }
}
