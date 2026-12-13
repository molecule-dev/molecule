using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Molecule.Api;
using Molecule.Core;
using Molecule.Core.Delegates;

namespace Molecule.Tests;

public sealed class SearchTests
{
  private static void Compare(JsonNode? reference, object? actual)
  {
    var observed = JsonSerializer.SerializeToNode(actual);
    Assert.True(JsonNode.DeepEquals(reference, observed), $"expected {reference}, got {observed}");
  }

  [Fact]
  public async Task PublishedLiveSearch()
  {
    foreach (var name in new[] { "typesense", "meilisearch" })
    {
      var meili = name == "meilisearch";
      var index = "contract" + Guid.NewGuid().ToString("N");
      var noSchemaIndex = index + "noschema";
      var missingIndex = index + "missing";
      var fixture = JsonNode.Parse(await Published.Run("search.mjs", JsonSerializer.Serialize(new { name, index })))!;
      var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
      {
        ["injected:0"] = "@molecule/api-search-" + name,
        ["TYPESENSE_URL"] = Environment.GetEnvironmentVariable("MOLECULE_TEST_TYPESENSE"),
        ["TYPESENSE_API_KEY"] = Environment.GetEnvironmentVariable("MOLECULE_TEST_TYPESENSE_KEY"),
        ["MEILISEARCH_URL"] = Environment.GetEnvironmentVariable("MOLECULE_TEST_MEILISEARCH")
      }).Build();
      using var services = new ServiceCollection().AddMolecule().AddProviders(config).BuildServiceProvider();
      var search = services.GetRequiredService<SearchApi>();
      var expected = fixture["result"]!;
      var schema = fixture["schema"]!.Deserialize<JsonElement>();
      var docs = fixture["docs"]!.Deserialize<JsonElement[]>()!;
      var noSchemaDoc = fixture["noSchemaDoc"]!.Deserialize<JsonElement>();
      await search.CreateIndex(index, schema);
      await search.CreateIndex(noSchemaIndex);
      try
      {
        await search.CreateIndex(index, schema);
        Compare(expected["empty"], await search.BulkIndex(index, []));
        Compare(expected["bulk"], await search.BulkIndex(index, docs));
        var cases = expected["queries"]!.AsArray();
        Assert.Equal(13, cases.Count);
        foreach (var row in cases)
        {
          var result = JsonSerializer.SerializeToNode(await search.Search(index, row![0]!.Deserialize<JsonElement>()))!.AsObject();
          Assert.True(result["processingTimeMs"]!.GetValue<long>() >= 0);
          Assert.True(result.Remove("processingTimeMs"));
          Compare(row[1], result);
        }
        Compare(expected["suggest"], await search.Suggest(index, "lun", JsonSerializer.SerializeToElement(new { fields = new[] { "title" }, limit = 1, fuzzy = true })));
        Compare(expected["suggestDefault"], await search.Suggest(index, "lun"));
        Compare(expected["doc"], await search.GetDocument(index, "one"));
        await search.DeleteDocument(index, "one");
        Compare(expected["after"], await search.GetDocument(index, "one"));
        await search.Index(index, "one", docs[0].GetProperty("document"));
        Compare(expected["doc"], await search.GetDocument(index, "one"));

        await search.Index(noSchemaIndex, "auto1", noSchemaDoc);
        Compare(expected["noSchemaDoc"], await search.GetDocument(noSchemaIndex, "auto1"));
        var noSchemaSearch = JsonSerializer.SerializeToNode(await search.Search(noSchemaIndex, JsonSerializer.SerializeToElement(new { text = "schemaless" })))!.AsObject();
        Assert.True(noSchemaSearch.Remove("processingTimeMs"));
        Compare(expected["noSchemaSearch"], noSchemaSearch);

        var badDocs = expected["badDocs"]!.Deserialize<JsonElement[]>()!;
        Compare(expected["bulkFail"], await search.BulkIndex(index, badDocs));

        var missingGet = expected["missingIndexGet"]!;
        if (missingGet["threw"]!.GetValue<bool>())
        {
          await Assert.ThrowsAnyAsync<Exception>(() => search.GetDocument(missingIndex, "one"));
        }
        else
        {
          Compare(missingGet["value"], await search.GetDocument(missingIndex, "one"));
        }

        var delMissingIdx = expected["deleteMissingIndex"]!;
        if (delMissingIdx["threw"]!.GetValue<bool>())
        {
          var err = await Assert.ThrowsAnyAsync<Exception>(() => search.DeleteIndex(missingIndex));
          if (meili) Assert.Equal(delMissingIdx["message"]!.ToString(), err.Message);
        }
        else
        {
          await search.DeleteIndex(missingIndex);
        }

        var delMissingIdxDoc = expected["deleteMissingIndexDoc"]!;
        if (delMissingIdxDoc["threw"]!.GetValue<bool>())
        {
          var err = await Assert.ThrowsAnyAsync<Exception>(() => search.DeleteDocument(missingIndex, "one"));
          if (meili) Assert.Equal(delMissingIdxDoc["message"]!.ToString(), err.Message);
        }
        else
        {
          await search.DeleteDocument(missingIndex, "one");
        }

        var delMissingDoc = expected["deleteMissingDoc"]!;
        if (delMissingDoc["threw"]!.GetValue<bool>())
        {
          await Assert.ThrowsAnyAsync<Exception>(() => search.DeleteDocument(index, "nonexistent"));
        }
        else
        {
          await search.DeleteDocument(index, "nonexistent");
        }

        foreach (var row in expected["errors"]!.AsArray())
        {
          var error = await Assert.ThrowsAsync<ArgumentException>(() => search.Search(index, row![0]!.Deserialize<JsonElement>()));
          Assert.Equal(row![1]!.ToString(), error.Message);
        }
      }
      finally
      {
        await search.DeleteIndex(index);
        await search.DeleteIndex(noSchemaIndex);
      }
    }
  }

  private static async Task<WebApplication> StartStub(RequestDelegate handler)
  {
    var builder = WebApplication.CreateSlimBuilder();
    builder.WebHost.UseUrls("http://127.0.0.1:0").ConfigureKestrel(o => o.AddServerHeader = false);
    builder.Logging.ClearProviders();
    var app = builder.Build();
    app.Run(handler);
    await app.StartAsync();
    return app;
  }

  [Fact]
  public async Task PublishedSearchProviderOptionsAndFailover()
  {
    int delayedPolls = 0;
    await using var meiliServer = await StartStub(async http =>
    {
      var path = http.Request.Path.Value ?? "";
      http.Response.ContentType = "application/json";
      if (path.StartsWith("/indexes/http500/", StringComparison.Ordinal))
      {
        http.Response.StatusCode = 500;
        await http.Response.WriteAsync("""{"message":"upstream boom"}""");
        return;
      }
      if (path.StartsWith("/indexes/delayed/", StringComparison.Ordinal))
      {
        Interlocked.Exchange(ref delayedPolls, 0);
        await http.Response.WriteAsync("""{"taskUid":1}""");
        return;
      }
      if (path.StartsWith("/indexes/slow/", StringComparison.Ordinal))
      {
        await http.Response.WriteAsync("""{"taskUid":2}""");
        return;
      }
      if (path.StartsWith("/indexes/failedtask/", StringComparison.Ordinal))
      {
        await http.Response.WriteAsync("""{"taskUid":3}""");
        return;
      }
      if (path.StartsWith("/indexes/canceledtask/", StringComparison.Ordinal))
      {
        await http.Response.WriteAsync("""{"taskUid":4}""");
        return;
      }
      if (path == "/tasks/1")
      {
        var count = Interlocked.Increment(ref delayedPolls);
        var status = count >= 2 ? "succeeded" : "enqueued";
        await http.Response.WriteAsync($$"""{"uid":1,"status":"{{status}}"}""");
        return;
      }
      if (path == "/tasks/2")
      {
        await http.Response.WriteAsync("""{"uid":2,"status":"enqueued"}""");
        return;
      }
      if (path == "/tasks/3")
      {
        await http.Response.WriteAsync("""{"uid":3,"status":"failed","error":{"code":"bad"}}""");
        return;
      }
      if (path == "/tasks/4")
      {
        await http.Response.WriteAsync("""{"uid":4,"status":"canceled"}""");
        return;
      }
      http.Response.StatusCode = 404;
      await http.Response.WriteAsync("{}");
    });

    int failHits = 0;
    int fourHundredHits = 0;
    await using var tsFailServer = await StartStub(async http =>
    {
      if ((http.Request.Path.Value ?? "").Contains("client400", StringComparison.Ordinal))
      {
        Interlocked.Increment(ref fourHundredHits);
        http.Response.StatusCode = 400;
        http.Response.ContentType = "application/json";
        await http.Response.WriteAsync("""{"message":"bad request"}""");
        return;
      }
      Interlocked.Increment(ref failHits);
      http.Response.StatusCode = 503;
      await http.Response.WriteAsync("service unavailable");
    });

    await using var tsGoodServer = await StartStub(async http =>
    {
      var path = http.Request.Path.Value ?? "";
      if (path.Contains("/import", StringComparison.Ordinal))
      {
        http.Response.ContentType = "text/plain";
        await http.Response.WriteAsync("""{"success":true}""");
        return;
      }
      http.Response.ContentType = "application/json";
      var keyHeader = http.Request.Headers.TryGetValue("X-TYPESENSE-API-KEY", out var header) ? header.ToString() : null;
      await http.Response.WriteAsJsonAsync(new { id = "doc1", title = "recovered", apiKeyHeader = keyHeader });
    });

    var meiliHost = meiliServer.Urls.Single();
    var tsFailHost = tsFailServer.Urls.Single();
    var tsGoodHost = tsGoodServer.Urls.Single();

    var expected = JsonNode.Parse(await Published.Run("search.mjs", JsonSerializer.Serialize(new
    {
      mode = "stub",
      meiliHost,
      tsFailHost,
      tsGoodHost
    })))!;

    using var httpClient = new HttpClient();
    var negErr = Assert.Throws<ArgumentOutOfRangeException>(() => new Meilisearch(httpClient, new MeilisearchOptions(Host: meiliHost, TaskTimeoutMs: -1)));
    Assert.Equal(expected["meiliNegativeTimeout"]!.ToString(), negErr.Message);

    var doc = JsonSerializer.SerializeToElement(new { title = "ok" });
    var meiliZero = new Meilisearch(httpClient, new MeilisearchOptions(Host: meiliHost, ApiKey: "", TaskTimeoutMs: 0));
    await meiliZero.Index("delayed", "d1", doc);
    Assert.True(expected["meiliZeroTimeout"]!.GetValue<bool>());

    var meiliShort = new Meilisearch(httpClient, new MeilisearchOptions(Host: meiliHost, ApiKey: "", TaskTimeoutMs: 50));
    var timeoutErr = await Assert.ThrowsAsync<InvalidOperationException>(() => meiliShort.Index("slow", "d1", doc));
    Assert.Equal(expected["meiliTimeoutExceeded"]!.ToString(), timeoutErr.Message);

    var meiliDefault = new Meilisearch(httpClient, new MeilisearchOptions(Host: meiliHost, ApiKey: ""));
    Assert.Equal(expected["meiliHttp500"]!.ToString(), (await Assert.ThrowsAsync<InvalidOperationException>(() => meiliDefault.Index("http500", "d1", doc))).Message);
    Assert.Equal(expected["meiliTaskFailed"]!.ToString(), (await Assert.ThrowsAsync<InvalidOperationException>(() => meiliDefault.Index("failedtask", "d1", doc))).Message);
    Assert.Equal(expected["meiliTaskCanceled"]!.ToString(), (await Assert.ThrowsAsync<InvalidOperationException>(() => meiliDefault.Index("canceledtask", "d1", doc))).Message);

    var failUri = new Uri(tsFailHost);
    var goodUri = new Uri(tsGoodHost);
    Interlocked.Exchange(ref failHits, 0);
    var ts = new Typesense(httpClient, new TypesenseOptions(
      Nodes:
      [
        new TypesenseNode(failUri.Host, failUri.Port, failUri.Scheme),
        new TypesenseNode(goodUri.Host, goodUri.Port, goodUri.Scheme)
      ],
      ApiKey: "",
      ConnectionTimeoutSeconds: 5,
      NumRetries: 3));
    Compare(expected["typesenseFailover"], await ts.GetDocument("items", "doc1"));
    Assert.True(failHits >= 1);

    // 4xx fails immediately without retrying across nodes
    Interlocked.Exchange(ref fourHundredHits, 0);
    var ts400 = new Typesense(httpClient, new TypesenseOptions(
      Nodes:
      [
        new TypesenseNode(failUri.Host, failUri.Port, failUri.Scheme),
        new TypesenseNode(goodUri.Host, goodUri.Port, goodUri.Scheme)
      ],
      ApiKey: "",
      ConnectionTimeoutSeconds: 5,
      NumRetries: 3));
    await Assert.ThrowsAsync<HttpRequestException>(() => ts400.GetDocument("client400", "doc1"));
    Assert.Equal(1, fourHundredHits);

    var incompleteErr = await Assert.ThrowsAsync<InvalidDataException>(() => ts.BulkIndex("shortimport",
    [
      JsonSerializer.SerializeToElement(new { id = "1", document = new { title = "a" } }),
      JsonSerializer.SerializeToElement(new { id = "2", document = new { title = "b" } })
    ]));
    Assert.Equal(expected["typesenseIncompleteImport"]!.ToString(), incompleteErr.Message);
  }
}
