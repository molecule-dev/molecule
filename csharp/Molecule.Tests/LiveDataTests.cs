using Amazon.S3;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Molecule.Api;
using Molecule.Core;
using MySqlConnector;
using Npgsql;
using System.Net.Http.Json;
using System.Text.Json;

namespace Molecule.Tests;

[Collection("pgvector initialization")]
public sealed class LiveDataTests
{
  private static string Setting(string name) => Environment.GetEnvironmentVariable("MOLECULE_TEST_" + name) ?? throw new InvalidOperationException($"Set MOLECULE_TEST_{name}");
  private static string NewId() => "test" + Guid.NewGuid().ToString("N");
  private static HttpClient Client(string name) => new() { BaseAddress = new Uri(Setting(name)) };
  [Theory]
  [InlineData("MEILISEARCH")]
  [InlineData("TYPESENSE")]
  public async Task FullTextRoundTrip(string provider)
  {
    using var client = Client(provider);
    if (provider == "TYPESENSE") client.DefaultRequestHeaders.Add("X-TYPESENSE-API-KEY", Setting("TYPESENSE_KEY"));
    ISearch search = provider == "MEILISEARCH" ? new Meilisearch(client) : new Typesense(client);
    var index = NewId();
    await search.CreateAsync(index);
    try
    {
      var expected = new SearchDocument("first", "Lunar cottage");
      await search.IndexAsync(index, expected);
      await search.IndexAsync(index, new("second", "Deep ocean"));
      Assert.Equal(expected, Assert.Single(await search.SearchAsync(index, "lunar")));
      await search.IndexAsync(index, new("first", "Mountain"));
      Assert.Empty(await search.SearchAsync(index, "lunar"));
    }
    finally { await search.DropAsync(index); }
  }

  [Fact]
  public async Task ChromaNearestNeighbor()
  {
    var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?> { ["injected:0"] = "@molecule/api-ai-vector-store-chroma", ["CHROMA_URL"] = Setting("CHROMA") }).Build();
    using var services = new ServiceCollection().AddMolecule().AddProviders(config).BuildServiceProvider();
    var vector = Assert.IsType<Chroma>(services.GetRequiredService<Bonds>().Require<IVectorStore>("ai-vector-store"));
    var name = NewId();
    var id = await vector.CreateAsync(name);
    try
    {
      await vector.UpsertAsync(id, ["north", "east"], [[0, 1], [1, 0]]);
      Assert.Equal("east", Assert.Single(await vector.NearestAsync(id, [0.95f, 0.05f], 1)));
    }
    finally { await vector.DropAsync(name); }
  }

  [Fact]
  public async Task MySqlTransactionAndUnicode()
  {
    await using var db = new MySqlConnection(Setting("MYSQL"));
    await db.OpenAsync();
    await using var cmd = db.CreateCommand();
    cmd.CommandText = "CREATE TEMPORARY TABLE sample (id int primary key, title varchar(50)) CHARACTER SET utf8mb4";
    await cmd.ExecuteNonQueryAsync();
    await using var tx = await db.BeginTransactionAsync();
    cmd.Transaction = tx;
    cmd.CommandText = "INSERT INTO sample VALUES (1,@title)";
    cmd.Parameters.AddWithValue("@title", "café 日本");
    Assert.Equal(1, await cmd.ExecuteNonQueryAsync());
    cmd.CommandText = "SELECT title FROM sample WHERE id=1";
    Assert.Equal("café 日本", await cmd.ExecuteScalarAsync());
    await tx.RollbackAsync();
    cmd.Transaction = null;
    cmd.CommandText = "SELECT COUNT(*) FROM sample";
    Assert.Equal(0L, await cmd.ExecuteScalarAsync());
  }

  [Fact]
  public async Task PgvectorOrdering()
  {
    await using var db = new NpgsqlConnection(Setting("POSTGRES"));
    await db.OpenAsync();
    await using var tx = await db.BeginTransactionAsync();
    await using var cmd = db.CreateCommand();
    cmd.CommandText = "CREATE EXTENSION IF NOT EXISTS vector; CREATE TEMP TABLE test_embedding (id text, embedding vector(2)); INSERT INTO test_embedding VALUES ('north','[0,1]'),('east','[1,0]')";
    await cmd.ExecuteNonQueryAsync();
    cmd.CommandText = "SELECT id FROM test_embedding ORDER BY embedding <=> @query::vector LIMIT 1";
    cmd.Parameters.AddWithValue("query", "[0.95,0.05]");
    Assert.Equal("east", await cmd.ExecuteScalarAsync());
    await tx.RollbackAsync();
  }

  [Fact]
  public async Task S3BinaryRoundTrip()
  {
    var bucket = NewId();
    var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
    {
      ["injected:0"] = "@molecule/api-uploads-s3",
      ["AWS_ACCESS_KEY_ID"] = Setting("S3_USER"),
      ["AWS_SECRET_ACCESS_KEY"] = Setting("S3_PASSWORD"),
      ["AWS_S3_ENDPOINT"] = Setting("MINIO"),
      ["AWS_S3_FORCE_PATH_STYLE"] = "true",
      ["AWS_S3_REGION"] = "us-east-1",
      ["AWS_S3_BUCKET"] = bucket
    }).Build();
    using var services = new ServiceCollection().AddMolecule().AddProviders(config).BuildServiceProvider();
    var client = services.GetRequiredService<IAmazonS3>();
    var uploads = services.GetRequiredService<Bonds>().Require<IUploads>("uploads");
    await client.PutBucketAsync(bucket);
    var raw = new S3Uploads(client, bucket);
    var key = "folder/file + name";
    try
    {
      using var input = new MemoryStream([0, 13, 10, 255]);
      await raw.PutAsync(key, input, "application/octet-stream");
      using var output = new MemoryStream();
      await raw.DownloadAsync(key, output);
      Assert.Equal(input.ToArray(), output.ToArray());
      Assert.False(await uploads.GetFileAsync(key, Stream.Null));
      input.Position = 0;
      var native = await uploads.UploadAsync(input, "application/octet-stream");
      var response = await Published.Run("storage.mjs", JsonSerializer.Serialize(new { bucket, key = native, invalid = key }));
      Assert.False(await uploads.GetFileAsync(native, Stream.Null));
      foreach (var refusal in JsonSerializer.Deserialize<JsonElement>(response).GetProperty("refusals").EnumerateArray())
      {
        var error = await Assert.ThrowsAsync<UploadRefusedException>(() => uploads.UploadAsync(Stream.Null, refusal[0].GetString()!));
        Assert.Equal(refusal[1].GetInt32(), error.Status);
        Assert.Equal(refusal[2].GetString(), error.ErrorKey);
        Assert.Equal(refusal[3].GetString(), error.Message);
      }
      var id = JsonSerializer.Deserialize<JsonElement>(response).GetProperty("id").GetString()!;
      try
      {
        using var remote = new MemoryStream();
        Assert.True(await uploads.GetFileAsync(id, remote));
        Assert.Equal(new byte[] { 255, 0, 10, 13 }, remote.ToArray());
      }
      finally { await uploads.DeleteFileAsync(id); }
    }
    finally
    {
      await raw.DeleteAsync(key);
      await DeleteTestBucket(client, bucket);
    }
  }

  // Bucket deletion is idempotent. A lost response can mean the first request succeeded.
  private static async Task DeleteTestBucket(IAmazonS3 client, string bucket)
  {
    for (int attempt = 0; ; attempt++)
    {
      try { await client.DeleteBucketAsync(bucket); return; }
      catch (AmazonS3Exception e) when (attempt > 0 && e.ErrorCode == "NoSuchBucket") { return; }
      catch (Exception e) when (attempt < 3 && e.GetBaseException() is System.Net.Sockets.SocketException { SocketErrorCode: System.Net.Sockets.SocketError.ConnectionReset })
      {
        await Task.Delay(TimeSpan.FromMilliseconds(250 * (1 << attempt)));
      }
    }
  }

  [Fact]
  public async Task MailpitDelivery()
  {
    using var client = Client("MAILPIT");
    IEmailTransport mail = new SmtpTransport("127.0.0.1", int.Parse(Setting("SMTP_PORT")), false);
    var subject = NewId();
    await mail.SendAsync(new("sender@example.test", "recipient@example.test", subject, "Body with café"));
    var messages = await client.GetFromJsonAsync<JsonElement>("api/v1/messages");
    var item = Assert.Single(messages.GetProperty("messages").EnumerateArray(), m => m.GetProperty("Subject").GetString() == subject);
    var data = await client.GetFromJsonAsync<JsonElement>("api/v1/message/" + item.GetProperty("ID").GetString());
    Assert.Contains("Body with café", data.GetProperty("Text").GetString());
  }
}
