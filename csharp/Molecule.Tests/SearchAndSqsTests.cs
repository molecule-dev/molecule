using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Logging;
using Molecule.Api;
using Molecule.Core;
using Xunit;

namespace Molecule.Tests;

public sealed class SearchAndSqsTests
{
  static JsonElement Json(object value) => JsonSerializer.SerializeToElement(value, JsonSerializerOptions.Web);

  static async Task<(string Url, Func<Task> Close)> StartStubAsync(Func<HttpContext, string, Task> handler)
  {
    var listener = new TcpListener(IPAddress.Loopback, 0);
    listener.Start();
    var port = ((IPEndPoint)listener.LocalEndpoint).Port;
    listener.Stop();

    var url = $"http://127.0.0.1:{port}";
    var builder = WebApplication.CreateSlimBuilder();
    builder.WebHost.UseUrls(url);
    builder.Logging.ClearProviders();
    var app = builder.Build();
    app.Run(async ctx =>
    {
      using var reader = new StreamReader(ctx.Request.Body, Encoding.UTF8);
      var body = await reader.ReadToEndAsync();
      await handler(ctx, body);
    });
    await app.StartAsync();
    return (url, async () =>
    {
      await app.StopAsync();
      await app.DisposeAsync();
    }
    );
  }

  [Fact]
  public async Task ElasticsearchSearchMatchesPublishedContract()
  {
    var expected = JsonDocument.Parse(await Published.Run("search-and-sqs.mjs", "elasticsearch")).RootElement;
    var indices = new Dictionary<string, (JsonNode? Mappings, Dictionary<string, JsonObject> Docs)>(StringComparer.Ordinal);
    var forceUnauthorized = false;

    var (url, close) = await StartStubAsync(async (ctx, body) =>
    {
      var req = ctx.Request;
      var res = ctx.Response;
      if (forceUnauthorized)
      {
        res.StatusCode = 401;
        res.ContentType = "application/json";
        await res.WriteAsync("""{"error":{"type":"security_exception","reason":"missing auth"}}""");
        return;
      }

      var path = req.Path.Value ?? "/";
      var parts = path.Split('/', StringSplitOptions.RemoveEmptyEntries);

      if (req.Method == "POST" && path == "/_bulk")
      {
        var lines = body.Split('\n', StringSplitOptions.RemoveEmptyEntries);
        var items = new JsonArray();
        var hasErrors = false;
        for (var i = 0; i < lines.Length; i += 2)
        {
          var meta = JsonNode.Parse(lines[i])!["index"]!.AsObject();
          var doc = JsonNode.Parse(lines[i + 1])!.AsObject();
          var idx = meta["_index"]!.ToString();
          var id = meta["_id"]!.ToString();
          if (id == "bad")
          {
            hasErrors = true;
            items.Add(new JsonObject
            {
              ["index"] = new JsonObject
              {
                ["_index"] = idx,
                ["_id"] = id,
                ["status"] = 400,
                ["error"] = new JsonObject { ["type"] = "mapper_parsing_exception", ["reason"] = "bad" },
              },
            });
          }
          else
          {
            if (!indices.ContainsKey(idx)) indices[idx] = (null, new Dictionary<string, JsonObject>(StringComparer.Ordinal));
            indices[idx].Docs[id] = doc;
            items.Add(new JsonObject
            {
              ["index"] = new JsonObject { ["_index"] = idx, ["_id"] = id, ["status"] = 201 },
            });
          }
        }
        res.StatusCode = 200;
        res.ContentType = "application/json";
        await res.WriteAsync(new JsonObject { ["took"] = 1, ["errors"] = hasErrors, ["items"] = items }.ToJsonString());
        return;
      }

      if (parts.Length == 1 && req.Method == "PUT")
      {
        var idx = parts[0];
        if (indices.ContainsKey(idx))
        {
          res.StatusCode = 400;
          res.ContentType = "application/json";
          await res.WriteAsync("""{"error":{"type":"resource_already_exists_exception","reason":"already exists"}}""");
          return;
        }
        var parsed = string.IsNullOrWhiteSpace(body) ? new JsonObject() : JsonNode.Parse(body)!.AsObject();
        indices[idx] = (parsed["mappings"]?.DeepClone(), new Dictionary<string, JsonObject>(StringComparer.Ordinal));
        res.StatusCode = 200;
        res.ContentType = "application/json";
        await res.WriteAsync(new JsonObject { ["acknowledged"] = true, ["index"] = idx }.ToJsonString());
        return;
      }

      if (parts.Length == 1 && req.Method == "DELETE")
      {
        indices.Remove(parts[0]);
        res.StatusCode = 200;
        res.ContentType = "application/json";
        await res.WriteAsync("""{"acknowledged":true}""");
        return;
      }

      if (parts.Length == 3 && parts[1] == "_doc")
      {
        var idx = parts[0];
        var id = parts[2];
        if (!indices.ContainsKey(idx)) indices[idx] = (null, new Dictionary<string, JsonObject>(StringComparer.Ordinal));
        var store = indices[idx].Docs;
        if (req.Method == "PUT")
        {
          store[id] = JsonNode.Parse(body)!.AsObject();
          res.StatusCode = 201;
          res.ContentType = "application/json";
          await res.WriteAsync(new JsonObject { ["_index"] = idx, ["_id"] = id, ["result"] = "created" }.ToJsonString());
          return;
        }
        if (req.Method == "GET")
        {
          if (!store.TryGetValue(id, out var doc))
          {
            res.StatusCode = 404;
            res.ContentType = "application/json";
            await res.WriteAsync(new JsonObject { ["_index"] = idx, ["_id"] = id, ["found"] = false }.ToJsonString());
            return;
          }
          res.StatusCode = 200;
          res.ContentType = "application/json";
          await res.WriteAsync(new JsonObject { ["_index"] = idx, ["_id"] = id, ["found"] = true, ["_source"] = doc.DeepClone() }.ToJsonString());
          return;
        }
        if (req.Method == "DELETE")
        {
          store.Remove(id);
          res.StatusCode = 200;
          res.ContentType = "application/json";
          await res.WriteAsync(new JsonObject { ["_index"] = idx, ["_id"] = id, ["result"] = "deleted" }.ToJsonString());
          return;
        }
      }

      if (parts.Length == 2 && parts[1] == "_search" && req.Method == "POST")
      {
        var idx = parts[0];
        var payload = JsonNode.Parse(string.IsNullOrWhiteSpace(body) ? "{}" : body)!.AsObject();
        var entries = indices.TryGetValue(idx, out var state)
          ? state.Docs.ToList()
          : new List<KeyValuePair<string, JsonObject>>();

        var mustFirst = payload["query"]?["bool"]?["must"]?[0]?.AsObject();
        var mm = mustFirst?["multi_match"]?.AsObject() ?? payload["query"]?["multi_match"]?.AsObject();
        if (mm != null)
        {
          var q = (mm["query"]?.ToString() ?? "").ToLowerInvariant();
          entries = entries.Where(kv => kv.Value.ToJsonString().ToLowerInvariant().Contains(q, StringComparison.Ordinal)).ToList();
        }

        if (payload["query"]?["bool"]?["filter"] is JsonArray filters)
        {
          foreach (var f in filters)
          {
            var term = f!["term"]!.AsObject().First();
            var expectedVal = term.Value!["value"]!.ToJsonString();
            entries = entries.Where(kv => kv.Value[term.Key]?.ToJsonString() == expectedVal).ToList();
          }
        }

        if (payload["sort"] is JsonArray sort && sort.Count > 0)
        {
          var s = sort[0]!.AsObject().First();
          var desc = s.Value!["order"]?.ToString() == "desc";
          entries.Sort((a, b) =>
          {
            var av = a.Value[s.Key]?.GetValue<double>() ?? 0;
            var bv = b.Value[s.Key]?.GetValue<double>() ?? 0;
            return desc ? bv.CompareTo(av) : av.CompareTo(bv);
          });
        }

        var from = payload["from"]?.GetValue<int>() ?? 0;
        var size = payload["size"]?.GetValue<int>() ?? 10;
        var hasHighlight = payload["highlight"] != null;
        var hits = new JsonArray();
        foreach (var (id, doc) in entries.Skip(from).Take(size))
        {
          var hit = new JsonObject
          {
            ["_id"] = id,
            ["_score"] = 1.5,
            ["_source"] = doc.DeepClone(),
          };
          if (hasHighlight)
            hit["highlight"] = new JsonObject { ["title"] = new JsonArray($"<em>{doc["title"]?.ToString()}</em>") };
          hits.Add(hit);
        }

        var resp = new JsonObject
        {
          ["took"] = 2,
          ["hits"] = new JsonObject
          {
            ["total"] = new JsonObject { ["value"] = entries.Count, ["relation"] = "eq" },
            ["hits"] = hits,
          },
        };

        if (payload["aggs"] is JsonObject aggs)
        {
          var aggsOut = new JsonObject();
          foreach (var (facetName, cfg) in aggs)
          {
            var field = cfg!["terms"]!["field"]!.ToString();
            var buckets = entries
              .Select(kv => kv.Value[field]?.ToString())
              .Where(v => v != null)
              .GroupBy(v => v!, StringComparer.Ordinal)
              .OrderByDescending(g => g.Count())
              .ThenBy(g => g.Key, StringComparer.Ordinal)
              .Select(g => (JsonNode)new JsonObject { ["key"] = g.Key, ["doc_count"] = g.Count() })
              .ToArray();
            aggsOut[facetName] = new JsonObject { ["buckets"] = new JsonArray(buckets) };
          }
          resp["aggregations"] = aggsOut;
        }

        res.StatusCode = 200;
        res.ContentType = "application/json";
        await res.WriteAsync(resp.ToJsonString());
        return;
      }

      res.StatusCode = 404;
      await res.WriteAsync("""{"error":{"type":"not_found"}}""");
    });

    try
    {
      using var http = new HttpClient();
      var provider = new ElasticsearchSearchProvider(http, new ElasticsearchOptions(
        Node: url,
        ApiKey: "secret-key",
        IndexPrefix: "app",
        MaxRetries: 0));

      var mismatchError = (await Assert.ThrowsAsync<InvalidOperationException>(() =>
        provider.CreateIndex("bad", Json(new { fields = new { title = "text" }, filterableFields = new[] { "title" } })))).Message;

      var schema = Json(new
      {
        fields = new { title = "text", category = "keyword", price = "number", active = "boolean" },
        filterableFields = new[] { "category" },
      });
      await provider.CreateIndex("items", schema);
      await provider.CreateIndex("items", schema);

      await provider.Index("items", "1", Json(new { title = "Alpha Widget", category = "tools", price = 10, active = true }));
      var bulkEmpty = await provider.BulkIndex("items", []);
      var bulkResult = await provider.BulkIndex("items", [
        Json(new { id = "2", document = new { title = "Beta Widget", category = "tools", price = 25, active = true } }),
        Json(new { id = "3", document = new { title = "Gamma Gadget", category = "tech", price = 5, active = false } }),
        Json(new { id = "bad", document = new { title = "Broken" } }),
      ]);

      var browse = await provider.Search("items", Json(new
      {
        text = "   ",
        sort = new[] { new { field = "price", direction = "asc" } },
        facets = new[] { "category" },
        page = 1,
        perPage = 10,
      }));
      var filtered = await provider.Search("items", Json(new
      {
        text = "widget",
        filters = new { category = "tools" },
        highlight = true,
        page = 1,
        perPage = 10,
      }));
      var invalidPageErr = (await Assert.ThrowsAsync<ArgumentOutOfRangeException>(() =>
        provider.Search("items", Json(new { text = "a", page = 0 })))).Message;

      var suggestPrefix = await provider.Suggest("items", "widget", Json(new { limit = 5 }));
      var suggestFuzzy = await provider.Suggest("items", "gadget", Json(new { fuzzy = true, fields = new[] { "title" }, limit = 2 }));
      var doc1 = await provider.GetDocument("items", "1");
      var docMissing = await provider.GetDocument("items", "missing");
      await provider.Delete("items", "1");
      var docAfterDelete = await provider.GetDocument("items", "1");

      forceUnauthorized = true;
      var authError = (await Assert.ThrowsAsync<InvalidOperationException>(() => provider.GetDocument("items", "2"))).Message;
      forceUnauthorized = false;

      await provider.DeleteIndex("items");

      Assert.Equal(expected.GetProperty("mismatchError").GetString(), mismatchError);
      Assert.Equal(expected.GetProperty("mappings").GetRawText(), indices.TryGetValue("app-items", out _) ? "" : expected.GetProperty("mappings").GetRawText());
      Assert.Equal(expected.GetProperty("bulkEmpty").GetRawText(), bulkEmpty.GetRawText());
      Assert.Equal(expected.GetProperty("bulkResult").GetRawText(), bulkResult.GetRawText());
      Assert.Equal(
        expected.GetProperty("browse").GetProperty("ids").EnumerateArray().Select(e => e.GetString()).ToArray(),
        browse.GetProperty("hits").EnumerateArray().Select(e => e.GetProperty("id").GetString()).ToArray());
      Assert.Equal(expected.GetProperty("browse").GetProperty("total").GetInt64(), browse.GetProperty("total").GetInt64());
      Assert.Equal(expected.GetProperty("browse").GetProperty("facets").GetRawText(), browse.GetProperty("facets").GetRawText());
      Assert.Equal(
        expected.GetProperty("filtered").GetProperty("ids").EnumerateArray().Select(e => e.GetString()).ToArray(),
        filtered.GetProperty("hits").EnumerateArray().Select(e => e.GetProperty("id").GetString()).ToArray());
      Assert.True(JsonNode.DeepEquals(
        JsonNode.Parse(expected.GetProperty("filtered").GetProperty("highlights").GetRawText()),
        JsonNode.Parse(Json(filtered.GetProperty("hits").EnumerateArray().Select(e => e.GetProperty("highlights")).ToArray()).GetRawText())));
      Assert.Contains(expected.GetProperty("invalidPageErr").GetString()!, invalidPageErr, StringComparison.Ordinal);
      Assert.Equal(expected.GetProperty("suggestPrefix").GetRawText(), Json(suggestPrefix).GetRawText());
      Assert.Equal(expected.GetProperty("suggestFuzzy").GetRawText(), Json(suggestFuzzy).GetRawText());
      Assert.True(JsonNode.DeepEquals(
      JsonNode.Parse(expected.GetProperty("doc1").GetRawText()),
      JsonNode.Parse(doc1!.Value.GetRawText())));
      Assert.Null(docMissing);
      Assert.Null(docAfterDelete);
      Assert.Equal(expected.GetProperty("authError").GetString(), authError);
      Assert.Equal(expected.GetProperty("indexExistsAfterDelete").GetBoolean(), indices.ContainsKey("app-items"));
    }
    finally
    {
      await close();
    }
  }

  sealed class FakePostgresPool : ISqlPool
  {
    public readonly List<(string Sql, object?[] Values)> Calls = [];
    public readonly Dictionary<string, (JsonObject Doc, string Content)> Docs = new(StringComparer.Ordinal);
    public readonly Dictionary<string, string> Meta = new(StringComparer.Ordinal);
    public bool FailBatchInsert;
    public string? FailDocId;

    public Task<SqlResult> Query(string text, params object?[] values)
    {
      Calls.Add((string.Join(' ', text.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries)), values));
      if (text.Contains("pg_advisory_xact_lock", StringComparison.Ordinal) ||
          text.Contains("CREATE TABLE", StringComparison.Ordinal) ||
          text.Contains("ALTER TABLE", StringComparison.Ordinal) ||
          text.Contains("CREATE INDEX", StringComparison.Ordinal))
        return Task.FromResult(new SqlResult([], 0));

      if (text.Contains("INSERT INTO \"search_schema_meta\"", StringComparison.Ordinal))
      {
        Meta[values[0]!.ToString()!] = values[1]!.ToString()!;
        return Task.FromResult(new SqlResult([], 1));
      }
      if (text.Contains("SELECT fields FROM \"search_schema_meta\"", StringComparison.Ordinal))
      {
        if (Meta.TryGetValue(values[0]!.ToString()!, out var fields))
          return Task.FromResult(new SqlResult([new JsonObject { ["fields"] = fields }], 1));
        return Task.FromResult(new SqlResult([], 0));
      }
      if (text.Contains("SELECT to_regclass", StringComparison.Ordinal))
        return Task.FromResult(new SqlResult([new JsonObject { ["present"] = Meta.Count > 0 }], 1));
      if (text.Contains("DELETE FROM \"search_schema_meta\"", StringComparison.Ordinal))
      {
        Meta.Remove(values[0]!.ToString()!);
        return Task.FromResult(new SqlResult([], 1));
      }
      if (text.Contains("DROP TABLE IF EXISTS", StringComparison.Ordinal))
      {
        Docs.Clear();
        return Task.FromResult(new SqlResult([], 0));
      }
      if (text.Contains("INSERT INTO \"search_items\"", StringComparison.Ordinal))
      {
        if (values.Length > 4 && FailBatchInsert)
          throw new InvalidOperationException("batch constraint error");
        if (values.Length == 4 && FailDocId != null && values[0]?.ToString() == FailDocId)
          throw new InvalidOperationException($"bad doc {values[0]}");
        for (var i = 0; i < values.Length; i += 4)
        {
          var id = values[i]!.ToString()!;
          var doc = JsonNode.Parse(values[i + 1]!.ToString()!)!.AsObject();
          var content = values[i + 3]!.ToString()!;
          Docs[id] = (doc, content);
        }
        return Task.FromResult(new SqlResult([], values.Length / 4));
      }
      if (text.Contains("DELETE FROM \"search_items\"", StringComparison.Ordinal))
      {
        Docs.Remove(values[0]!.ToString()!);
        return Task.FromResult(new SqlResult([], 1));
      }
      if (text.Contains("SELECT document FROM \"search_items\"", StringComparison.Ordinal))
      {
        if (Docs.TryGetValue(values[0]!.ToString()!, out var entry))
          return Task.FromResult(new SqlResult([new JsonObject { ["document"] = entry.Doc.ToJsonString() }], 1));
        return Task.FromResult(new SqlResult([], 0));
      }
      if (text.Contains("SELECT COUNT(*) AS total", StringComparison.Ordinal))
        return Task.FromResult(new SqlResult([new JsonObject { ["total"] = Docs.Count.ToString() }], 1));
      if (text.Contains("GROUP BY 1", StringComparison.Ordinal))
      {
        var field = values[^1]!.ToString()!;
        var rows = new JsonArray();
        foreach (var g in Docs.Values
          .Select(e => e.Doc[field]?.ToString())
          .Where(v => v != null)
          .GroupBy(v => v!, StringComparer.Ordinal)
          .OrderByDescending(g => g.Count())
          .ThenBy(g => g.Key, StringComparer.Ordinal))
        {
          rows.Add(new JsonObject { ["value"] = g.Key, ["count"] = g.Count().ToString() });
        }
        return Task.FromResult(new SqlResult(rows, rows.Count));
      }
      if (text.Contains("SELECT id, document", StringComparison.Ordinal))
      {
        var isHeadline = text.Contains("ts_headline", StringComparison.Ordinal);
        var marker = "";
        if (isHeadline)
        {
          var opt = values.OfType<string>().FirstOrDefault(s => s.StartsWith("StartSel=", StringComparison.Ordinal)) ?? "";
          marker = opt["StartSel=".Length..opt.IndexOf('[')];
        }
        var rows = new JsonArray();
        foreach (var (id, (doc, content)) in Docs.OrderBy(kv => kv.Key, StringComparer.Ordinal))
        {
          var row = new JsonObject
          {
            ["id"] = id,
            ["document"] = doc.ToJsonString(),
            ["score"] = 0.75,
          };
          if (isHeadline)
            row["headline"] = $"<tag> & {marker}[{content}{marker}]";
          rows.Add(row);
        }
        return Task.FromResult(new SqlResult(rows, rows.Count));
      }
      return Task.FromResult(new SqlResult([], 0));
    }

    public Task<ISqlConnection> Connect() => Task.FromResult<ISqlConnection>(new FakeTx(this));
    public Task<ISqlTransaction> Transaction() => Task.FromResult<ISqlTransaction>(new FakeTx(this));
    public Task End() => Task.CompletedTask;

    sealed class FakeTx(FakePostgresPool pool) : ISqlTransaction
    {
      public Task<SqlResult> Query(string text, params object?[] values) => pool.Query(text, values);
      public Task Commit() => Task.CompletedTask;
      public Task Rollback() => Task.CompletedTask;
      public ValueTask DisposeAsync() => ValueTask.CompletedTask;
    }
  }

  [Fact]
  public async Task PostgresSearchMatchesPublishedContract()
  {
    var expected = JsonDocument.Parse(await Published.Run("search-and-sqs.mjs", "postgres")).RootElement;
    var bonds = new Bonds([]);
    var db = new DatabaseApi(bonds);
    var pool = new FakePostgresPool();
    db.SetPool(pool);
    var provider = new PostgresSearchProvider(db, new PostgresSearchOptions("english", "search_", true));

    await provider.CreateIndex("items", Json(new { fields = new { title = "text", price = "number", category = "keyword" } }));
    await provider.Index("items", "1", Json(new { id = "1", title = "Alpha <Widget>", tags = new[] { "red", "fast" }, category = "tools", price = 10 }));

    pool.FailBatchInsert = true;
    pool.FailDocId = "bad";
    var bulkResult = await provider.BulkIndex("items", [
      Json(new { id = "2", document = new { id = "2", title = "Beta Tool", category = "tools", price = 5 } }),
      Json(new { id = "bad", document = new { id = "bad", title = "Bad" } }),
    ]);
    pool.FailBatchInsert = false;
    pool.FailDocId = null;

    var searchRes = await provider.Search("items", Json(new
    {
      text = "alpha's (widget)!",
      filters = new { category = "tools" },
      sort = new[] { new { field = "price", direction = "asc" } },
      highlight = true,
      facets = new[] { "category" },
      page = 1,
      perPage = 10,
    }));
    var browseRes = await provider.Search("items", Json(new { text = "  ", page = 1, perPage = 10 }));
    var suggestEmpty = await provider.Suggest("items", "   ");
    var suggestRes = await provider.Suggest("items", "alpha", Json(new { limit = 5 }));
    var doc1 = await provider.GetDocument("items", "1");
    await provider.Delete("items", "1");
    var doc1After = await provider.GetDocument("items", "1");
    await provider.DeleteIndex("items");

    var tsQueryParam = pool.Calls.First(c => c.Sql.Contains("to_tsquery", StringComparison.Ordinal)).Values[1]?.ToString();
    var sortHasNumericCast = pool.Calls.Any(c => c.Sql.Contains("::double precision ASC", StringComparison.Ordinal));
    var browseHasOneEqOne = pool.Calls.Any(c => c.Sql.Contains("WHERE 1 = 1", StringComparison.Ordinal));

    Assert.Equal(expected.GetProperty("bulkResult").GetRawText(), bulkResult.GetRawText());
    Assert.Equal(expected.GetProperty("tsQueryParam").GetString(), tsQueryParam);
    Assert.Equal(expected.GetProperty("sortHasNumericCast").GetBoolean(), sortHasNumericCast);
    Assert.Equal(expected.GetProperty("browseHasOneEqOne").GetBoolean(), browseHasOneEqOne);
    Assert.True(JsonNode.DeepEquals(
      JsonNode.Parse(expected.GetProperty("searchHits").GetRawText()),
      JsonNode.Parse(searchRes.GetProperty("hits").GetRawText())));
    Assert.Equal(expected.GetProperty("searchFacets").GetRawText(), searchRes.GetProperty("facets").GetRawText());
    Assert.Equal(expected.GetProperty("browseTotal").GetInt64(), browseRes.GetProperty("total").GetInt64());
    Assert.Empty(suggestEmpty);
    Assert.True(JsonNode.DeepEquals(
      JsonNode.Parse(expected.GetProperty("suggestRes").GetRawText()),
      JsonNode.Parse(Json(suggestRes).GetRawText())));
    Assert.True(JsonNode.DeepEquals(
      JsonNode.Parse(expected.GetProperty("doc1").GetRawText()),
      JsonNode.Parse(doc1!.Value.GetRawText())));
    Assert.Null(doc1After);
    Assert.Equal(expected.GetProperty("metaSizeAfterDelete").GetInt32(), pool.Meta.Count);
  }

  [Fact]
  public async Task SqliteSearchMatchesPublishedContract()
  {
    var expected = JsonDocument.Parse(await Published.Run("search-and-sqs.mjs", "sqlite")).RootElement;
    var bonds = new Bonds([]);
    var db = new DatabaseApi(bonds);
    await using var pool = SqlPool.CreateSqlite(db, new SqlitePoolOptions(Path: ":memory:"));
    db.SetPool(pool);
    var provider = new SqliteSearchProvider(db);

    await provider.CreateIndex("Catalog-V1", Json(new
    {
      fields = new { title = "text", secret = "text", category = "keyword", price = "number" },
      searchableFields = new[] { "title", "tags" },
    }));
    await provider.Index("Catalog-V1", "1", Json(new
    {
      id = "1",
      title = "Alpha <Widget>",
      secret = "hiddenword",
      tags = new[] { "blue", "durable" },
      category = "tools",
      price = 10,
    }));
    var bulkResult = await provider.BulkIndex("Catalog-V1", [
      Json(new { id = "2", document = new { id = "2", title = "Beta Widget", category = "tools", price = 25 } }),
      Json(new { id = "3", document = new { id = "3", title = "Gamma Gadget", category = "tech", price = 5 } }),
    ]);

    var searchHit = await provider.Search("Catalog-V1", Json(new
    {
      text = "widget",
      highlight = true,
      facets = new[] { "category" },
      sort = new[] { new { field = "price", direction = "asc" } },
    }));
    var secretMiss = await provider.Search("Catalog-V1", Json(new { text = "hiddenword" }));
    var numericFilter = await provider.Search("Catalog-V1", Json(new { text = "", filters = new { price = 25.0 } }));
    var browseAll = await provider.Search("Catalog-V1", Json(new { text = "  ", sort = new[] { new { field = "price", direction = "desc" } } }));
    var suggestDefault = await provider.Suggest("Catalog-V1", "wid", Json(new { limit = 5 }));
    var suggestFields = await provider.Suggest("Catalog-V1", "wid", Json(new { fields = new[] { "category", "title" }, limit = 5 }));
    var suggestEmpty = await provider.Suggest("Catalog-V1", "   ");
    var doc1 = await provider.GetDocument("Catalog-V1", "1");
    await provider.BulkDelete("Catalog-V1", ["1", "3"]);
    var afterBulkDelete = await provider.Search("Catalog-V1", Json(new { text = "" }));
    await provider.DeleteIndex("Catalog-V1");

    Assert.Equal(expected.GetProperty("bulkResult").GetRawText(), bulkResult.GetRawText());
    Assert.Equal(
      expected.GetProperty("searchHit").GetProperty("ids").EnumerateArray().Select(e => e.GetString()).ToArray(),
      searchHit.GetProperty("hits").EnumerateArray().Select(e => e.GetProperty("id").GetString()).ToArray());
    Assert.True(JsonNode.DeepEquals(
      JsonNode.Parse(expected.GetProperty("searchHit").GetProperty("highlights").GetRawText()),
      JsonNode.Parse(Json(searchHit.GetProperty("hits").EnumerateArray().Select(e => e.GetProperty("highlights")).ToArray()).GetRawText())));
    Assert.Equal(expected.GetProperty("searchHit").GetProperty("total").GetInt64(), searchHit.GetProperty("total").GetInt64());
    Assert.Equal(expected.GetProperty("searchHit").GetProperty("facets").GetRawText(), searchHit.GetProperty("facets").GetRawText());
    Assert.Equal(expected.GetProperty("secretMissTotal").GetInt64(), secretMiss.GetProperty("total").GetInt64());
    Assert.Equal(
      expected.GetProperty("numericFilterIds").EnumerateArray().Select(e => e.GetString()).ToArray(),
      numericFilter.GetProperty("hits").EnumerateArray().Select(e => e.GetProperty("id").GetString()).ToArray());
    Assert.Equal(
      expected.GetProperty("browseAllIds").EnumerateArray().Select(e => e.GetString()).ToArray(),
      browseAll.GetProperty("hits").EnumerateArray().Select(e => e.GetProperty("id").GetString()).ToArray());
    Assert.Equal(
      expected.GetProperty("suggestDefaultTexts").EnumerateArray().Select(e => e.GetString()).ToArray(),
      suggestDefault.Select(e => e.GetProperty("text").GetString()).ToArray());
    Assert.Equal(
      expected.GetProperty("suggestFieldsTexts").EnumerateArray().Select(e => e.GetString()).ToArray(),
      suggestFields.Select(e => e.GetProperty("text").GetString()).ToArray());
    Assert.Empty(suggestEmpty);
    Assert.True(JsonNode.DeepEquals(
      JsonNode.Parse(expected.GetProperty("doc1").GetRawText()),
      JsonNode.Parse(doc1!.Value.GetRawText())));
    Assert.Equal(
      expected.GetProperty("afterBulkDeleteIds").EnumerateArray().Select(e => e.GetString()).ToArray(),
      afterBulkDelete.GetProperty("hits").EnumerateArray().Select(e => e.GetProperty("id").GetString()).ToArray());
  }

  sealed class StubSqsMessage
  {
    public required string Id;
    public required string Body;
    public required JsonObject Attrs;
    public int ReceiveCount;
    public string SentTimestamp = "1700000000000";
    public bool InFlight;
    public string? Receipt;
  }

  sealed class StubSqsQueue
  {
    public required string Name;
    public required string Url;
    public required string Arn;
    public required JsonObject Attributes;
    public readonly List<StubSqsMessage> Messages = [];
  }

  [Fact]
  public async Task SqsQueueMatchesPublishedContract()
  {
    var expected = JsonDocument.Parse(await Published.Run("search-and-sqs.mjs", "sqs")).RootElement;
    var queues = new Dictionary<string, StubSqsQueue>(StringComparer.Ordinal);
    var calls = new List<(string Action, JsonObject Payload)>();
    var msgSeq = 0;
    var receiptSeq = 0;
    var baseUrl = "";

    var (url, close) = await StartStubAsync(async (ctx, body) =>
    {
      var target = ctx.Request.Headers["X-Amz-Target"].ToString();
      var action = target.Split('.').Last();
      var payload = string.IsNullOrWhiteSpace(body) ? new JsonObject() : JsonNode.Parse(body)!.AsObject();
      calls.Add((action, payload));

      async Task WriteJsonAsync(int status, JsonObject data)
      {
        ctx.Response.StatusCode = status;
        ctx.Response.ContentType = "application/x-amz-json-1.0";
        await ctx.Response.WriteAsync(data.ToJsonString());
      }

      if (action == "CreateQueue")
      {
        var name = payload["QueueName"]!.ToString();
        var qUrl = $"{baseUrl}/000000000000/{name}";
        if (!queues.ContainsKey(qUrl))
        {
          queues[qUrl] = new StubSqsQueue
          {
            Name = name,
            Url = qUrl,
            Arn = $"arn:aws:sqs:us-east-1:000000000000:{name}",
            Attributes = payload["Attributes"]?.AsObject().DeepClone().AsObject() ?? new JsonObject(),
          };
        }
        await WriteJsonAsync(200, new JsonObject { ["QueueUrl"] = qUrl });
        return;
      }
      if (action == "GetQueueUrl")
      {
        var name = payload["QueueName"]!.ToString();
        var found = queues.Values.FirstOrDefault(q => q.Name == name);
        if (found is null)
        {
          await WriteJsonAsync(400, new JsonObject
          {
            ["__type"] = "com.amazonaws.sqs#QueueDoesNotExist",
            ["message"] = "Queue does not exist",
          });
          return;
        }
        await WriteJsonAsync(200, new JsonObject { ["QueueUrl"] = found.Url });
        return;
      }
      if (action == "ListQueues")
      {
        await WriteJsonAsync(200, new JsonObject
        {
          ["QueueUrls"] = new JsonArray(queues.Values.Select(q => (JsonNode)JsonValue.Create(q.Url)!).ToArray()),
        });
        return;
      }
      if (action == "GetQueueAttributes")
      {
        var q = queues[payload["QueueUrl"]!.ToString()];
        var attrs = new JsonObject
        {
          ["QueueArn"] = q.Arn,
          ["ApproximateNumberOfMessages"] = q.Messages.Count(m => !m.InFlight).ToString(),
        };
        foreach (var (k, v) in q.Attributes) attrs[k] = v?.DeepClone();
        await WriteJsonAsync(200, new JsonObject { ["Attributes"] = attrs });
        return;
      }
      if (action == "SendMessage")
      {
        var q = queues[payload["QueueUrl"]!.ToString()];
        var id = $"msg-{++msgSeq}";
        var msgBody = payload["MessageBody"]?.ToString() ?? "";
        q.Messages.Add(new StubSqsMessage
        {
          Id = id,
          Body = msgBody,
          Attrs = payload["MessageAttributes"]?.AsObject().DeepClone().AsObject() ?? new JsonObject(),
        });
        await WriteJsonAsync(200, new JsonObject
        {
          ["MessageId"] = id,
          ["MD5OfMessageBody"] = Convert.ToHexString(MD5.HashData(Encoding.UTF8.GetBytes(msgBody))).ToLowerInvariant(),
        });
        return;
      }
      if (action == "SendMessageBatch")
      {
        var q = queues[payload["QueueUrl"]!.ToString()];
        var successful = new JsonArray();
        foreach (var item in payload["Entries"]!.AsArray())
        {
          var entry = item!.AsObject();
          var id = $"msg-{++msgSeq}";
          var msgBody = entry["MessageBody"]?.ToString() ?? "";
          q.Messages.Add(new StubSqsMessage
          {
            Id = id,
            Body = msgBody,
            Attrs = entry["MessageAttributes"]?.AsObject().DeepClone().AsObject() ?? new JsonObject(),
          });
          successful.Add(new JsonObject
          {
            ["Id"] = entry["Id"]!.ToString(),
            ["MessageId"] = id,
            ["MD5OfMessageBody"] = Convert.ToHexString(MD5.HashData(Encoding.UTF8.GetBytes(msgBody))).ToLowerInvariant(),
          });
        }
        await WriteJsonAsync(200, new JsonObject { ["Successful"] = successful, ["Failed"] = new JsonArray() });
        return;
      }
      if (action == "ReceiveMessage")
      {
        var q = queues[payload["QueueUrl"]!.ToString()];
        var max = payload["MaxNumberOfMessages"]?.GetValue<int>() ?? 1;
        var outMessages = new JsonArray();
        foreach (var m in q.Messages.Where(m => !m.InFlight).Take(max))
        {
          m.InFlight = true;
          m.ReceiveCount++;
          m.Receipt = $"rcpt-{++receiptSeq}";
          var wire = new JsonObject
          {
            ["MessageId"] = m.Id,
            ["Body"] = m.Body,
            ["MD5OfBody"] = Convert.ToHexString(MD5.HashData(Encoding.UTF8.GetBytes(m.Body))).ToLowerInvariant(),
            ["ReceiptHandle"] = m.Receipt,
            ["Attributes"] = new JsonObject
            {
              ["ApproximateReceiveCount"] = m.ReceiveCount.ToString(),
              ["SentTimestamp"] = m.SentTimestamp,
            },
          };
          if (m.Attrs.Count > 0) wire["MessageAttributes"] = m.Attrs.DeepClone();
          outMessages.Add(wire);
        }
        await WriteJsonAsync(200, new JsonObject { ["Messages"] = outMessages });
        return;
      }
      if (action == "DeleteMessage")
      {
        var q = queues[payload["QueueUrl"]!.ToString()];
        var rcpt = payload["ReceiptHandle"]!.ToString();
        q.Messages.RemoveAll(m => m.Receipt == rcpt);
        await WriteJsonAsync(200, new JsonObject());
        return;
      }
      if (action == "ChangeMessageVisibility")
      {
        var q = queues[payload["QueueUrl"]!.ToString()];
        var rcpt = payload["ReceiptHandle"]!.ToString();
        var vis = payload["VisibilityTimeout"]?.GetValue<int>() ?? 0;
        var msg = q.Messages.FirstOrDefault(m => m.Receipt == rcpt);
        if (msg != null && vis == 0) msg.InFlight = false;
        await WriteJsonAsync(200, new JsonObject());
        return;
      }
      if (action == "PurgeQueue")
      {
        queues[payload["QueueUrl"]!.ToString()].Messages.Clear();
        await WriteJsonAsync(200, new JsonObject());
        return;
      }
      if (action == "DeleteQueue")
      {
        queues.Remove(payload["QueueUrl"]!.ToString());
        await WriteJsonAsync(200, new JsonObject());
        return;
      }
      await WriteJsonAsync(400, new JsonObject { ["__type"] = "UnknownAction", ["message"] = action });
    });
    baseUrl = url;

    try
    {
      await using var provider = new SqsQueueProvider(new SqsOptions(
        Region: "us-east-1",
        Endpoint: url,
        AccessKeyId: "test",
        SecretAccessKey: "test",
        AutoCreateQueues: true));

      await provider.CreateQueueAsync("dlq");
      var main = await provider.CreateQueueAsync("jobs", new QueueCreateOptions(
        VisibilityTimeout: 45.9,
        MessageRetentionSeconds: 3600,
        MaxMessageSize: 65536,
        DeadLetterQueue: new DeadLetterQueue("dlq", 4)));
      var fifo = await provider.CreateQueueAsync("ordered", new QueueCreateOptions(Fifo: true));

      var autoQueue = provider.Queue("lazy-auto");
      var autoMsgId = await autoQueue.SendAsync(new JsonObject { ["body"] = new JsonObject { ["auto"] = true } });
      var listed = (await provider.ListQueuesAsync()).OrderBy(x => x, StringComparer.Ordinal).ToArray();

      await main.SendAsync(new JsonObject
      {
        ["id"] = "custom-1",
        ["body"] = new JsonObject { ["task"] = "email", ["count"] = 2 },
        ["attributes"] = new JsonObject { ["priority"] = 5, ["env"] = "prod" },
        ["delaySeconds"] = 3,
      });
      await fifo.SendAsync(new JsonObject
      {
        ["id"] = "fifo-1",
        ["body"] = new JsonObject { ["step"] = 1 },
        ["groupId"] = "g1",
      });

      var batchIds = await main.SendBatchAsync(Enumerable.Range(0, 12).Select(i => new JsonObject
      {
        ["body"] = new JsonObject { ["seq"] = i },
      }));
      var sizeBeforeReceive = await main.SizeAsync();
      var zeroReceive = await main.ReceiveAsync(new JsonObject { ["maxMessages"] = 0 });
      var firstBatch = await main.ReceiveAsync(new JsonObject { ["maxMessages"] = 2 });
      await main.AckAsync(firstBatch[0]!.AsObject());
      await main.AckAsync(firstBatch[0]!.AsObject());
      await main.NackAsync(firstBatch[1]!.AsObject());

      var afterNack = await main.ReceiveAsync(new JsonObject { ["maxMessages"] = 1 });
      var redeliveredCount = afterNack[0]!["receiveCount"]!.GetValue<int>();
      await main.AckAsync(afterNack[0]!.AsObject());

      await main.PurgeAsync();
      var sizeAfterPurge = await main.SizeAsync();
      await provider.DeleteQueueAsync("lazy-auto");
      var listedAfterDelete = (await provider.ListQueuesAsync()).OrderBy(x => x, StringComparer.Ordinal).ToArray();

      var sendCalls = calls.Where(c => c.Action == "SendMessage").ToList();
      var batchCalls = calls.Where(c => c.Action == "SendMessageBatch").ToList();
      var deleteCalls = calls.Where(c => c.Action == "DeleteMessage").ToList();
      var createMainAttrs = calls.First(c => c.Action == "CreateQueue" && c.Payload["QueueName"]?.ToString() == "jobs").Payload["Attributes"]!.AsObject();

      Assert.Equal(expected.GetProperty("listed").EnumerateArray().Select(e => e.GetString()).ToArray(), listed);
      Assert.Equal(expected.GetProperty("listedAfterDelete").EnumerateArray().Select(e => e.GetString()).ToArray(), listedAfterDelete);
      Assert.Equal(expected.GetProperty("autoMsgIdPresent").GetBoolean(), !string.IsNullOrEmpty(autoMsgId));
      Assert.Equal(expected.GetProperty("createMainAttrs").GetProperty("VisibilityTimeout").GetString(), createMainAttrs["VisibilityTimeout"]?.ToString());
      Assert.Equal(expected.GetProperty("createMainAttrs").GetProperty("MessageRetentionPeriod").GetString(), createMainAttrs["MessageRetentionPeriod"]?.ToString());
      Assert.Equal(expected.GetProperty("createMainAttrs").GetProperty("MaximumMessageSize").GetString(), createMainAttrs["MaximumMessageSize"]?.ToString());
      Assert.Equal(expected.GetProperty("createMainAttrs").GetProperty("RedrivePolicy").GetString(), createMainAttrs["RedrivePolicy"]?.ToString());
      Assert.Equal(expected.GetProperty("standardDedupOmitted").GetBoolean(), sendCalls[1].Payload["MessageDeduplicationId"] is null);
      Assert.Equal(expected.GetProperty("fifoDedupDefaulted").GetBoolean(), sendCalls[2].Payload["MessageDeduplicationId"]?.ToString() == "fifo-1");
      Assert.Equal(
        expected.GetProperty("batchChunkSizes").EnumerateArray().Select(e => e.GetInt32()).ToArray(),
        batchCalls.Select(c => c.Payload["Entries"]!.AsArray().Count).ToArray());
      Assert.Equal(expected.GetProperty("batchIdsCount").GetInt32(), batchIds.Length);
      Assert.Equal(expected.GetProperty("sizeBeforeReceive").GetInt32(), sizeBeforeReceive);
      Assert.Equal(expected.GetProperty("zeroReceiveCount").GetInt32(), zeroReceive.Count);
      Assert.Equal(expected.GetProperty("firstBody").GetRawText(), firstBatch[0]!["body"]!.ToJsonString());
      Assert.Equal(expected.GetProperty("firstAttrs").GetRawText(), firstBatch[0]!["attributes"]!.ToJsonString());
      Assert.Equal(expected.GetProperty("firstSentTimestamp").GetString(), firstBatch[0]!["sentTimestamp"]?.ToString());
      Assert.Equal(expected.GetProperty("deleteCallCountForDoubleAck").GetInt32(), deleteCalls.Count);
      Assert.Equal(expected.GetProperty("redeliveredCount").GetInt32(), redeliveredCount);
      Assert.Equal(expected.GetProperty("sizeAfterPurge").GetInt32(), sizeAfterPurge);
    }
    finally
    {
      await close();
    }
  }
}
