using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Molecule.Api;
using Molecule.Core;

namespace Molecule.Tests;

[Collection("pgvector initialization")]
public sealed class VectorTests
{
  private static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web) { DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull };
  private static void Compare(JsonNode? reference, object actual)
  {
    var observed = JsonSerializer.SerializeToNode(actual, Options);
    Assert.True(JsonNode.DeepEquals(reference, observed), $"expected {reference}, got {observed}");
  }
  [Fact]
  public async Task PublishedChromaMetrics()
  {
    var prefix = "contract" + Guid.NewGuid().ToString("N") + "_";
    var expected = JsonNode.Parse(await Published.Run("chroma.mjs", JsonSerializer.Serialize(new { prefix })))!;
    var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
    {
      ["injected:0"] = "@molecule/api-ai-vector-store-chroma",
      ["CHROMA_COLLECTION_PREFIX"] = prefix,
      ["CHROMA_URL"] = Environment.GetEnvironmentVariable("MOLECULE_TEST_CHROMA")
    }).Build();
    using var services = new ServiceCollection().AddMolecule().AddProviders(config).BuildServiceProvider();
    var store = services.GetRequiredService<Bonds>().Require<IVectorStore>("ai-vector-store");
    var records = expected["records"]!.Deserialize<VectorRecord[]>(Options)!;
    var ids = records.Select(record => record.Id).ToArray();
    Assert.Equal(3, expected["results"]!.AsArray().Count);
    foreach (var result in expected["results"]!.AsArray())
    {
      var name = result!["collection"]!.ToString();
      await store.CreateCollectionAsync(name, 2, result["metric"]!.ToString());
      try
      {
        Compare(result["list"], await store.ListCollectionsAsync());
        await store.UpsertAsync(name, records);
        Compare(result["fetch"], await store.FetchAsync(name, ids));
        foreach (var query in result["queries"]!.AsArray())
          Compare(query![1], await store.QueryAsync(query[0]!.Deserialize<VectorQuery>(Options)!));
        await store.DeleteAsync(name, ["east"]);
        Compare(result["remaining"], await store.FetchAsync(name, ids));
      }
      finally { await store.DeleteCollectionAsync(name); }
    }
  }
  [Fact]
  public async Task PublishedMemoryMetrics() => await RunMetrics(false);
  [Fact]
  public async Task PublishedPostgresMetrics() => await RunMetrics(true);
  private static async Task RunMetrics(bool postgres)
  {
    var prefix = "v" + Guid.NewGuid().ToString("N") + "_";
    var source = postgres ? Environment.GetEnvironmentVariable("MOLECULE_TEST_POSTGRES") ?? throw new InvalidOperationException("Set MOLECULE_TEST_POSTGRES") : null;
    string? connectionString = null;
    if (source != null)
    {
      var settings = new Npgsql.NpgsqlConnectionStringBuilder(source);
      connectionString = new UriBuilder("postgresql", settings.Host!, settings.Port, settings.Database) { UserName = Uri.EscapeDataString(settings.Username!), Password = Uri.EscapeDataString(settings.Password ?? "") }.Uri.AbsoluteUri;
    }
    var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
    {
      ["injected:0"] = "@molecule/api-ai-vector-store-" + (postgres ? "pgvector" : "memory"),
      ["DATABASE_URL"] = connectionString,
      ["PGVECTOR_PREFIX"] = prefix
    }).Build();
    using var services = new ServiceCollection().AddMolecule().AddProviders(config).BuildServiceProvider();
    var store = services.GetRequiredService<Bonds>().Require<IVectorStore>("ai-vector-store");
    try
    {
      var expected = JsonNode.Parse(await Published.Run("vectors.mjs", JsonSerializer.Serialize(new { prefix, connectionString })))!;
      Assert.Equal(3, expected["results"]!.AsArray().Count);
      foreach (var row in expected["results"]!.AsArray())
      {
        var name = row!["collection"]!.ToString();
        var metric = row["metric"]!.ToString();
        var ids = row["ids"]!.Deserialize<string[]>()!;
        var records = expected["records"]!.Deserialize<VectorRecord[]>(Options)!;
        async Task Error(string key, Func<Task> callback)
        {
          var error = await Record.ExceptionAsync(callback);
          Assert.NotNull(error);
          Assert.Equal(row[key]!.ToString(), error is Npgsql.PostgresException pg ? pg.MessageText : error.Message);
        }
        await Error("missing", () => store.QueryAsync(new(name, [1, 0])));
        await store.CreateCollectionAsync(name, 2, metric);
        try
        {
          await store.CreateCollectionAsync(name, 2, metric);
          await Error("mismatch", () => store.CreateCollectionAsync(name, 3, metric));
          Compare(row["list"], await store.ListCollectionsAsync());
          await Error("invalid", () => store.UpsertAsync(name, [records[0], new("bad", [1])]));
          Assert.Empty(await store.FetchAsync(name, ids));
          await store.UpsertAsync(name, records);
          records[0].Embedding[0] = 99;
          records[0].Metadata!["n"] = 99;
          var fetch = await store.FetchAsync(name, ids);
          Compare(row["fetch"], fetch);
          fetch[0].Embedding[0] = 999;
          Assert.Equal(20, row["queries"]!.AsArray().Count);
          foreach (var query in row["queries"]!.AsArray()) Compare(query![1], await store.QueryAsync(query[0]!.Deserialize<VectorQuery>(Options)!));
          await Error("unsupported", () => store.QueryAsync(new(name, [1, 0], Filter: [new("n", "bad", 1)])));
          await store.UpsertAsync(name, [new("b", [3, 4])]);
          await store.DeleteAsync(name, ["a", "unknown"]);
          Compare(row["remaining"], await store.FetchAsync(name, ids));
        }
        finally { await store.DeleteCollectionAsync(name); }
      }
      Assert.Empty(await store.ListCollectionsAsync());
    }
    finally
    {
      if (source != null)
      {
        await using var db = new Npgsql.NpgsqlConnection(source);
        await db.OpenAsync();
        await using var cmd = new Npgsql.NpgsqlCommand($"DROP TABLE IF EXISTS {prefix}collections", db);
        await cmd.ExecuteNonQueryAsync();
      }
    }
  }
}
