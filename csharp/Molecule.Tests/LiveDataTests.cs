using Amazon.S3;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Molecule.Api;
using Molecule.Core;
using MySqlConnector;
using Npgsql;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;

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

  private sealed class S3CaptureAnalytics : IAnalytics
  {
    public readonly List<string> Failures = [];
    public Task TrackAsync(string name, string userId, IReadOnlyDictionary<string, object> properties, CancellationToken cancel = default)
    {
      if (name == "bond.failure")
      {
        lock (Failures) Failures.Add($"{properties["bond"]}:{properties["operation"]}");
      }
      return Task.CompletedTask;
    }
  }

  private sealed class S3BlockingStream(byte[] initial) : Stream
  {
    private bool sent;
    public override bool CanRead => true;
    public override bool CanSeek => false;
    public override bool CanWrite => false;
    public override long Length => throw new NotSupportedException();
    public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
    public override void Flush() { }
    public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();
    public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
    {
      if (!sent)
      {
        sent = true;
        var n = Math.Min(initial.Length, buffer.Length);
        initial.AsMemory(0, n).CopyTo(buffer);
        return n;
      }
      await Task.Delay(Timeout.InfiniteTimeSpan, cancellationToken);
      return 0;
    }
    public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken) =>
      ReadAsync(buffer.AsMemory(offset, count), cancellationToken).AsTask();
    public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
    public override void SetLength(long value) => throw new NotSupportedException();
    public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
  }

  [Fact]
  public async Task PublishedS3UploadsContract()
  {
    var bucket = NewId();
    var missingBucket = NewId();
    const string prefix = "uploads/";
    var endpoint = Setting("MINIO");
    var accessKey = Setting("S3_USER");
    var secretKey = Setting("S3_PASSWORD");

    using var admin = new AmazonS3Client(accessKey, secretKey, new AmazonS3Config
    {
      ServiceURL = endpoint,
      AuthenticationRegion = "us-east-1",
      ForcePathStyle = true
    });
    await admin.PutBucketAsync(bucket);

    try
    {
      var expected = JsonNode.Parse(await Published.Run("s3-uploads.mjs", JsonSerializer.Serialize(new { bucket, missingBucket, prefix })))!;

      // 1. Config validation
      S3UploadsConfig[] badConfigs =
      [
        new("b", ObjectLock: new("BAD", 7)),
        new("b", ObjectLock: new("GOVERNANCE", 0)),
        new("b", ObjectLock: new("COMPLIANCE", -5)),
        new("b", ObjectLock: new("COMPLIANCE", 7), ChecksumAlgorithm: "none"),
      ];
      Assert.Equal(
        expected["configErrors"]!.Deserialize<string[]>(),
        badConfigs.Select(cfg => Assert.Throws<ArgumentException>(() => S3Uploads.CreateProvider(cfg)).Message).ToArray());

      // 2. Missing bucket throws ConfigNotConfiguredException
      using var emptyBucket = S3Uploads.CreateProvider(new S3UploadsConfig(""));
      var missingBucketErr = await Assert.ThrowsAsync<ConfigNotConfiguredException>(() =>
        emptyBucket.UploadAsync(new MemoryStream("x"u8.ToArray()), "text/plain"));
      Assert.Equal(expected["missingBucketMessage"]!.ToString(), missingBucketErr.Message);

      // 3. ConfigFromEnv snapshot
      var envMap = new Dictionary<string, string?>
      {
        ["BUCKET_NAME"] = "tigris-bucket",
        ["AWS_ENDPOINT_URL_S3"] = "http://minio.local:9000",
        ["AWS_REGION"] = "eu-west-1",
        ["AWS_S3_FORCE_PATH_STYLE"] = "true",
        ["AWS_S3_CONNECTION_TIMEOUT_MS"] = "2500",
        ["AWS_S3_SOCKET_TIMEOUT_MS"] = "12000",
      };
      var envCfg = S3Uploads.ConfigFromEnv(k => envMap.GetValueOrDefault(k));
      var expEnv = expected["envConfig"]!;
      Assert.Equal(expEnv["bucket"]!.ToString(), envCfg.Bucket);
      Assert.Equal(expEnv["region"]!.ToString(), envCfg.Region);
      Assert.Equal(expEnv["endpoint"]!.ToString(), envCfg.Endpoint);
      Assert.Equal(expEnv["forcePathStyle"]!.GetValue<bool>(), envCfg.ForcePathStyle);
      Assert.Equal(expEnv["connectionTimeoutMs"]!.GetValue<int>(), envCfg.ConnectionTimeoutMs);
      Assert.Equal(expEnv["socketTimeoutMs"]!.GetValue<int>(), envCfg.SocketTimeoutMs);
      Assert.Equal(expEnv["maxAttempts"]!.GetValue<int>(), envCfg.MaxAttempts);

      // 4. BucketProtectionMeets parity
      foreach (var item in expected["protectionChecks"]!.AsArray())
      {
        var p = item!["protection"]!;
        var ol = p["objectLock"]!;
        var protection = new BucketProtection(
          p["versioning"]!.ToString(),
          new BucketObjectLock(
            ol["enabled"]!.GetValue<bool>(),
            ol["mode"]?.ToString(),
            ol["days"]?.GetValue<int>(),
            ol["years"]?.GetValue<int>()),
          p["checkedAt"]!.ToString());
        var want = item["want"]!;
        var check = S3Uploads.BucketProtectionMeets(protection, want["mode"]!.ToString(), want["minDays"]!.GetValue<int>());
        var expRes = item["result"]!;
        Assert.Equal(expRes["ok"]!.GetValue<bool>(), check.Ok);
        Assert.Equal(expRes["reasons"]!.Deserialize<string[]>(), check.Reasons);
      }

      // 5. Live MinIO contract: CreateProvider, Lifecycle readiness + shutdown, Ping, invalid IDs, GetFileStream, Head/Exists, Multipart, Abort, telemetry
      var bonds = new Bonds([]);
      var capture = new S3CaptureAnalytics();
      bonds.Bond("analytics", capture);
      var analytics = new AnalyticsApi(bonds);
      var lifecycle = new ProcessLifecycle(bonds);
      var lcProvider = new LifecycleProvider(TimeProvider.System, consecutiveReadyPasses: 1);
      lifecycle.SetProvider(lcProvider);
      lcProvider.MarkReady();

      using var provider = S3Uploads.CreateProvider(
        new S3UploadsConfig(
          Bucket: bucket,
          Region: "us-east-1",
          Endpoint: endpoint,
          ForcePathStyle: true,
          Credentials: new S3Credentials(accessKey, secretKey),
          KeyPrefix: prefix),
        analytics,
        lifecycle);
      Assert.False(provider.ClientCreated);

      var readiness = await lifecycle.IsReady();
      Assert.True(readiness.Ready);
      var storageCheck = Assert.Single(readiness.Checks, c => c.Name == "storage");
      Assert.True(storageCheck.Ok);
      Assert.False(storageCheck.Critical);
      Assert.True(provider.ClientCreated);

      await provider.Ping();

      foreach (var row in expected["invalidIds"]!.AsArray())
      {
        var badId = row!["id"]!.ToString();
        Assert.Null(await provider.GetFileStream(badId));
        Assert.Null(await provider.HeadFileAsync(badId));
        Assert.False(await provider.ExistsAsync(badId));
        await provider.DeleteFileAsync(badId);
      }

      var absentId = prefix + "11111111-2222-4333-8444-555555555555";
      Assert.Null(await provider.GetFileStream(absentId));
      Assert.Null(await provider.HeadFileAsync(absentId));
      Assert.False(await provider.ExistsAsync(absentId));

      // Small binary upload + HeadFile + Exists + GetFileStream + Delete
      byte[] smallBytes = [0, 1, 2, 127, 128, 254, 255];
      var smallId = await provider.UploadAsync(new MemoryStream(smallBytes), "application/octet-stream");
      Assert.StartsWith(prefix, smallId);
      Assert.True(await provider.ExistsAsync(smallId));
      var smallHead = await provider.HeadFileAsync(smallId);
      Assert.NotNull(smallHead);
      Assert.Equal(expected["small"]!["bytes"]!.GetValue<long>(), smallHead!.Bytes);
      Assert.Equal(expected["small"]!["hasEtag"]!.GetValue<bool>(), !string.IsNullOrEmpty(smallHead.ETag));
      Assert.Equal(expected["small"]!["hasLastModified"]!.GetValue<bool>(), smallHead.LastModified.HasValue);
      await using (var s = await provider.GetFileStream(smallId))
      {
        Assert.NotNull(s);
        using var ms = new MemoryStream();
        await s!.CopyToAsync(ms);
        Assert.Equal(smallBytes, ms.ToArray());
      }
      await provider.DeleteFileAsync(smallId);
      Assert.Null(await provider.HeadFileAsync(smallId));
      Assert.False(await provider.ExistsAsync(smallId));

      // Multipart upload (> 5 MiB)
      const int largeSize = 5 * 1024 * 1024 + 12345;
      var largeBytes = new byte[largeSize];
      for (int i = 0; i < largeSize; i += 4096) largeBytes[i] = (byte)((i / 4096) & 0xff);
      var largeId = await provider.UploadAsync(new MemoryStream(largeBytes), "application/octet-stream");
      var largeHead = await provider.HeadFileAsync(largeId);
      Assert.NotNull(largeHead);
      Assert.Equal(expected["large"]!["bytes"]!.GetValue<long>(), largeHead!.Bytes);
      await using (var ls = await provider.GetFileStream(largeId))
      {
        Assert.NotNull(ls);
        using var lms = new MemoryStream();
        await ls!.CopyToAsync(lms);
        Assert.Equal(largeBytes, lms.ToArray());
      }
      await provider.DeleteFileAsync(largeId);

      // DescribeBucketProtection
      var liveProtection = await provider.DescribeBucketProtectionAsync();
      Assert.Equal(expected["protection"]!["versioning"]!.ToString(), liveProtection.Versioning);
      Assert.Equal(expected["protection"]!["objectLock"]!["enabled"]!.GetValue<bool>(), liveProtection.ObjectLock.Enabled);

      // AbortUpload throws UploadAbortedError without storing object or tracking bond failure
      var pending = provider.StartUpload(new S3BlockingStream("aborted-chunk"u8.ToArray()), new UploadInfo("file", "abort.bin", "application/octet-stream"));
      await Task.Delay(25);
      await ((IUploads)provider).AbortUpload(pending.File.Id);
      var abortEx = await Assert.ThrowsAsync<UploadAbortedError>(() => pending.UploadTask);
      Assert.Equal(expected["abort"]!["name"]!.ToString(), abortEx.Name);
      Assert.Equal(expected["abort"]!["message"]!.ToString(), abortEx.Message);
      Assert.Null(await provider.HeadFileAsync(pending.File.Id));

      // Missing bucket errors + bond failure telemetry
      using var missing = S3Uploads.CreateProvider(
        new S3UploadsConfig(
          Bucket: missingBucket,
          Region: "us-east-1",
          Endpoint: endpoint,
          ForcePathStyle: true,
          Credentials: new S3Credentials(accessKey, secretKey)),
        analytics);
      const string validId = "11111111-2222-4333-8444-555555555555";
      var headErr = await Assert.ThrowsAsync<InvalidOperationException>(() => missing.HeadFileAsync(validId));
      Assert.Equal(expected["missingBucketHeadError"]!.ToString(), headErr.Message);
      await Assert.ThrowsAnyAsync<Exception>(() => missing.GetFileStream(validId));
      await Assert.ThrowsAnyAsync<Exception>(() => missing.UploadAsync(new MemoryStream("x"u8.ToArray()), "application/octet-stream"));

      Assert.Equal(
        expected["telemetry"]!.Deserialize<string[]>(),
        capture.Failures.Distinct().OrderBy(s => s, StringComparer.Ordinal).ToArray());

      // Shutdown closes owned client
      var shutdownReport = await lifecycle.RunShutdownHooks();
      Assert.Contains(shutdownReport.Hooks, h => h.Name == "storage" && h.Ok);
      Assert.False(provider.ClientCreated);
    }
    finally
    {
      await DeleteTestBucket(admin, bucket);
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
