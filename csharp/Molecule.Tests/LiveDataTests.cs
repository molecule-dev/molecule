using Amazon.S3;
using Molecule.Api;
using Molecule.Core;
using MySqlConnector;
using Npgsql;
using System.Net.Http.Json;
using System.Text.Json;

namespace Molecule.Tests;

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
    using var client = Client("CHROMA");
    var vector = new Chroma(client);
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
    using var client = new AmazonS3Client(Setting("S3_USER"), Setting("S3_PASSWORD"), new AmazonS3Config { ServiceURL = Setting("MINIO"), ForcePathStyle = true, AuthenticationRegion = "us-east-1" });
    var bucket = NewId();
    await client.PutBucketAsync(bucket);
    var uploads = new S3Uploads(client, bucket);
    var key = "folder/file + name";
    try
    {
      using var input = new MemoryStream([0, 13, 10, 255]);
      await uploads.PutAsync(key, input, "application/octet-stream");
      using var output = new MemoryStream();
      await uploads.DownloadAsync(key, output);
      Assert.Equal(input.ToArray(), output.ToArray());
    }
    finally
    {
      await uploads.DeleteAsync(key);
      await client.DeleteBucketAsync(bucket);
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
