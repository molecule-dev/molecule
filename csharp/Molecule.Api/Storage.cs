using System.Collections.Concurrent;
using System.Globalization;
using System.Net;
using System.Text;
using System.Text.RegularExpressions;
using Amazon;
using Amazon.Runtime;
using Amazon.S3;
using Amazon.S3.Model;
using Molecule.Core;

namespace Molecule.Api;

public sealed record S3Credentials(string AccessKeyId, string SecretAccessKey, string? SessionToken = null);
public sealed record S3ObjectLockConfig(string Mode, double RetainDays);
public sealed record S3UploadsConfig(
  string Bucket,
  string? Region = null,
  string? Endpoint = null,
  bool ForcePathStyle = false,
  S3Credentials? Credentials = null,
  string? StorageClass = null,
  long? PartSizeBytes = null,
  string? KeyPrefix = null,
  S3ObjectLockConfig? ObjectLock = null,
  string? ChecksumAlgorithm = null,
  int ConnectionTimeoutMs = 10_000,
  int SocketTimeoutMs = 60_000,
  int MaxAttempts = 3);

public sealed record S3FileHead(long Bytes, string? ETag = null, DateTime? LastModified = null);
public sealed record BucketObjectLock(bool Enabled, string? Mode = null, int? Days = null, int? Years = null);
public sealed record BucketProtection(string Versioning, BucketObjectLock ObjectLock, string CheckedAt);
public sealed record BucketProtectionCheck(bool Ok, string[] Reasons);

public sealed class S3Uploads : IAbortableUploads, IUploadAbortById, IDisposable
{
  private const string BondName = "uploads-s3";
  private const long DefaultPartSizeBytes = 5 * 1024 * 1024;
  private static readonly Regex IdPattern = new(@"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\z", RegexOptions.CultureInvariant);

  private readonly S3UploadsConfig config;
  private readonly Func<string>? bucketResolver;
  private readonly bool envDriven;
  private readonly bool ownsClient;
  private readonly AnalyticsApi? analytics;
  private readonly string prefix;
  private readonly Lock clientGate = new();
  private readonly ConcurrentDictionary<string, InFlightS3> inFlight = new(StringComparer.Ordinal);
  private IAmazonS3? client;

  private sealed class InFlightS3(CancellationTokenSource cts)
  {
    public CancellationTokenSource Cts { get; } = cts;
    public volatile string? UploadId;
  }

  private sealed class OwnedResponseStream(GetObjectResponse response) : Stream
  {
    private readonly Stream inner = response.ResponseStream;
    public override bool CanRead => inner.CanRead;
    public override bool CanSeek => inner.CanSeek;
    public override bool CanWrite => false;
    public override long Length => inner.Length;
    public override long Position { get => inner.Position; set => inner.Position = value; }
    public override void Flush() => inner.Flush();
    public override int Read(byte[] buffer, int offset, int count) => inner.Read(buffer, offset, count);
    public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default) => inner.ReadAsync(buffer, cancellationToken);
    public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken) => inner.ReadAsync(buffer, offset, count, cancellationToken);
    public override long Seek(long offset, SeekOrigin origin) => inner.Seek(offset, origin);
    public override void SetLength(long value) => throw new NotSupportedException();
    public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
    protected override void Dispose(bool disposing)
    {
      if (disposing)
      {
        inner.Dispose();
        response.Dispose();
      }
      base.Dispose(disposing);
    }
    public override async ValueTask DisposeAsync()
    {
      await inner.DisposeAsync();
      response.Dispose();
      await base.DisposeAsync();
    }
  }

  public S3Uploads(IAmazonS3 client, string bucket, string prefix = "")
    : this(client, new S3UploadsConfig(bucket, KeyPrefix: prefix), analytics: null, lifecycle: null)
  {
  }

  public S3Uploads(IAmazonS3 client, S3UploadsConfig config, AnalyticsApi? analytics = null, ProcessLifecycle? lifecycle = null)
  {
    ValidateConfig(config);
    this.client = client;
    this.config = config;
    prefix = config.KeyPrefix ?? "";
    this.analytics = analytics;
    ownsClient = false;
    envDriven = false;
    if (lifecycle != null) RegisterLifecycle(lifecycle);
  }

  private S3Uploads(S3UploadsConfig config, bool envDriven, Func<string>? bucketResolver, AnalyticsApi? analytics, ProcessLifecycle? lifecycle)
  {
    ValidateConfig(config);
    this.config = config;
    this.envDriven = envDriven;
    this.bucketResolver = bucketResolver;
    prefix = config.KeyPrefix ?? "";
    this.analytics = analytics;
    ownsClient = true;
    if (lifecycle != null) RegisterLifecycle(lifecycle);
  }

  private static void ValidateConfig(S3UploadsConfig config)
  {
    if (config.ObjectLock is { } lockCfg)
    {
      if (lockCfg.Mode is not ("COMPLIANCE" or "GOVERNANCE"))
        throw new ArgumentException($"objectLock.mode must be 'COMPLIANCE' or 'GOVERNANCE' (got {lockCfg.Mode}).");
      if (!double.IsFinite(lockCfg.RetainDays) || lockCfg.RetainDays <= 0)
        throw new ArgumentException($"objectLock.retainDays must be a positive number (got {lockCfg.RetainDays.ToString(CultureInfo.InvariantCulture)}).");
      if (config.ChecksumAlgorithm == "none")
        throw new ArgumentException("checksumAlgorithm 'none' cannot be combined with objectLock: S3 rejects an Object Lock upload without a checksum.");
    }
  }

  public static S3UploadsConfig ConfigFromEnv(Func<string, string?>? env = null)
  {
    env ??= Environment.GetEnvironmentVariable;
    static int EnvMs(Func<string, string?> read, string name, int fallback) =>
      int.TryParse(read(name), NumberStyles.Integer, CultureInfo.InvariantCulture, out var n) && n > 0 ? n : fallback;
    var bucket = FirstNonEmpty(env("AWS_S3_BUCKET"), env("BUCKET_NAME")) ?? "";
    var region = FirstNonEmpty(env("AWS_S3_REGION"), env("AWS_REGION")) ?? "us-east-1";
    var endpoint = FirstNonEmpty(env("AWS_S3_ENDPOINT"), env("AWS_ENDPOINT_URL_S3"));
    var forcePathStyle = env("AWS_S3_FORCE_PATH_STYLE") == "true";
    return new S3UploadsConfig(
      Bucket: bucket,
      Region: region,
      Endpoint: endpoint,
      ForcePathStyle: forcePathStyle,
      ConnectionTimeoutMs: EnvMs(env, "AWS_S3_CONNECTION_TIMEOUT_MS", 10_000),
      SocketTimeoutMs: EnvMs(env, "AWS_S3_SOCKET_TIMEOUT_MS", 60_000),
      MaxAttempts: 3);
  }

  private static string? FirstNonEmpty(string? a, string? b) =>
    !string.IsNullOrEmpty(a) ? a : !string.IsNullOrEmpty(b) ? b : null;

  public static S3Uploads CreateProvider(S3UploadsConfig config, AnalyticsApi? analytics = null, ProcessLifecycle? lifecycle = null) =>
    new(config, envDriven: false, bucketResolver: null, analytics: analytics, lifecycle: lifecycle);

  public static S3Uploads CreateEnvProvider(Func<string, string?>? env = null, AnalyticsApi? analytics = null, ProcessLifecycle? lifecycle = null)
  {
    env ??= Environment.GetEnvironmentVariable;
    var snapshot = ConfigFromEnv(env);
    return new S3Uploads(snapshot, envDriven: true, bucketResolver: () => FirstNonEmpty(env("AWS_S3_BUCKET"), env("BUCKET_NAME")) ?? "", analytics: analytics, lifecycle: lifecycle);
  }

  public static BucketProtectionCheck BucketProtectionMeets(BucketProtection protection, string mode, int minDays)
  {
    var reasons = new List<string>();
    if (protection.Versioning != "Enabled")
      reasons.Add($"versioning is {protection.Versioning}, not Enabled");
    var lockCfg = protection.ObjectLock;
    if (!lockCfg.Enabled)
    {
      reasons.Add("object lock is not enabled on the bucket");
    }
    else
    {
      if (string.IsNullOrEmpty(lockCfg.Mode))
        reasons.Add("the bucket has no default retention rule");
      else if (mode == "COMPLIANCE" && lockCfg.Mode != "COMPLIANCE")
        reasons.Add($"default retention mode is {lockCfg.Mode}, COMPLIANCE is required");
      var days = (lockCfg.Days ?? 0) + (lockCfg.Years ?? 0) * 365;
      if (!string.IsNullOrEmpty(lockCfg.Mode) && days < minDays)
        reasons.Add($"default retention is {days} days, at least {minDays} are required");
    }
    return new BucketProtectionCheck(reasons.Count == 0, [.. reasons]);
  }

  public string Bucket => bucketResolver?.Invoke() ?? config.Bucket;
  public bool ClientCreated { get { lock (clientGate) return client != null; } }
  public IAmazonS3 Client => GetClient();

  private IAmazonS3 GetClient()
  {
    lock (clientGate)
    {
      if (client != null) return client;
      var region = string.IsNullOrEmpty(config.Region) ? "us-east-1" : config.Region;
      var s3Config = new AmazonS3Config
      {
        ForcePathStyle = config.ForcePathStyle,
        Timeout = TimeSpan.FromMilliseconds(config.SocketTimeoutMs > 0 ? config.SocketTimeoutMs : 60_000),
        MaxErrorRetry = Math.Max(0, config.MaxAttempts - 1),
      };
      if (config.ChecksumAlgorithm == "none")
      {
        s3Config.RequestChecksumCalculation = RequestChecksumCalculation.WHEN_REQUIRED;
        s3Config.ResponseChecksumValidation = ResponseChecksumValidation.WHEN_REQUIRED;
      }
      if (!string.IsNullOrEmpty(config.Endpoint))
      {
        s3Config.ServiceURL = config.Endpoint;
        s3Config.AuthenticationRegion = region;
      }
      else
      {
        s3Config.RegionEndpoint = RegionEndpoint.GetBySystemName(region);
      }

      if (config.Credentials is { } creds)
      {
        AWSCredentials awsCreds = string.IsNullOrEmpty(creds.SessionToken)
          ? new BasicAWSCredentials(creds.AccessKeyId, creds.SecretAccessKey)
          : new SessionAWSCredentials(creds.AccessKeyId, creds.SecretAccessKey, creds.SessionToken);
        client = new AmazonS3Client(awsCreds, s3Config);
      }
      else
      {
        client = new AmazonS3Client(s3Config);
      }
      return client;
    }
  }

  private string RequireBucket()
  {
    var b = Bucket;
    if (!string.IsNullOrWhiteSpace(b)) return b;
    throw new ConfigNotConfiguredException(envDriven
      ? "AWS_S3_BUCKET is not set — set it to the S3 bucket name for uploads (see @molecule/api-uploads-s3 secrets)."
      : "S3 bucket is not set — pass `bucket` to createProvider() (@molecule/api-uploads-s3).");
  }

  private Task TrackFailure(string operation, Exception error) =>
    analytics?.TrackBondFailure(BondName, operation, error) ?? Task.CompletedTask;

  public bool IsFileId(string id) =>
    id.StartsWith(prefix, StringComparison.Ordinal) &&
    Encoding.UTF8.GetByteCount(id) <= 1024 &&
    IdPattern.IsMatch(id[prefix.Length..]);

  private string? EffectiveChecksum() =>
    !string.IsNullOrEmpty(config.ChecksumAlgorithm) && config.ChecksumAlgorithm != "none"
      ? config.ChecksumAlgorithm
      : config.ObjectLock != null ? "CRC32" : null;

  private static async Task<byte[]> ReadChunkAsync(Stream stream, int maxBytes, CancellationToken cancel)
  {
    var buffer = new byte[maxBytes];
    int offset = 0;
    while (offset < maxBytes)
    {
      var read = await stream.ReadAsync(buffer.AsMemory(offset, maxBytes - offset), cancel);
      if (read == 0) break;
      offset += read;
    }
    if (offset == maxBytes) return buffer;
    Array.Resize(ref buffer, offset);
    return buffer;
  }

  private async Task UploadCoreAsync(string id, Stream stream, string contentType, CancellationTokenSource abortCts, CancellationToken cancel)
  {
    var bucket = RequireBucket();
    var partSize = (int)Math.Clamp(config.PartSizeBytes ?? DefaultPartSizeBytes, 5 * 1024 * 1024, int.MaxValue / 2);
    var state = inFlight[id];
    using var linked = CancellationTokenSource.CreateLinkedTokenSource(cancel, abortCts.Token);
    var ct = linked.Token;
    string? uploadId = null;

    try
    {
      var first = await ReadChunkAsync(stream, partSize, ct);
      byte[]? second = first.Length == partSize ? await ReadChunkAsync(stream, partSize, ct) : null;

      if (second == null || second.Length == 0)
      {
        using var single = new MemoryStream(first, writable: false);
        var put = new PutObjectRequest
        {
          BucketName = bucket,
          Key = id,
          InputStream = single,
          ContentType = contentType,
          AutoCloseStream = false,
        };
        put.Headers.ContentDisposition = "attachment";
        if (!string.IsNullOrEmpty(config.StorageClass)) put.StorageClass = S3StorageClass.FindValue(config.StorageClass);
        if (EffectiveChecksum() is { } checksum) put.ChecksumAlgorithm = Amazon.S3.ChecksumAlgorithm.FindValue(checksum);
        if (config.ObjectLock is { } lockCfg)
        {
          put.ObjectLockMode = ObjectLockMode.FindValue(lockCfg.Mode);
          put.ObjectLockRetainUntilDate = DateTime.UtcNow.AddDays(lockCfg.RetainDays);
        }
        await GetClient().PutObjectAsync(put, ct);
        if (abortCts.IsCancellationRequested)
        {
          try { await GetClient().DeleteObjectAsync(new DeleteObjectRequest { BucketName = bucket, Key = id }, CancellationToken.None); }
          catch (Exception) { }
          throw new UploadAbortedError();
        }
        return;
      }

      var initReq = new InitiateMultipartUploadRequest
      {
        BucketName = bucket,
        Key = id,
        ContentType = contentType,
      };
      initReq.Headers.ContentDisposition = "attachment";
      if (!string.IsNullOrEmpty(config.StorageClass)) initReq.StorageClass = S3StorageClass.FindValue(config.StorageClass);
      if (EffectiveChecksum() is { } mpChecksum) initReq.ChecksumAlgorithm = Amazon.S3.ChecksumAlgorithm.FindValue(mpChecksum);
      if (config.ObjectLock is { } mpLock)
      {
        initReq.ObjectLockMode = ObjectLockMode.FindValue(mpLock.Mode);
        initReq.ObjectLockRetainUntilDate = DateTime.UtcNow.AddDays(mpLock.RetainDays);
      }

      var init = await GetClient().InitiateMultipartUploadAsync(initReq, ct);
      uploadId = init.UploadId;
      state.UploadId = uploadId;

      var parts = new List<PartETag>();
      int partNumber = 1;
      byte[]? current = first;
      byte[]? next = second;

      while (current != null && current.Length > 0)
      {
        if (abortCts.IsCancellationRequested) throw new UploadAbortedError();
        using var partStream = new MemoryStream(current, writable: false);
        var uploadResp = await GetClient().UploadPartAsync(new UploadPartRequest
        {
          BucketName = bucket,
          Key = id,
          UploadId = uploadId,
          PartNumber = partNumber,
          InputStream = partStream,
          PartSize = current.Length,
          IsLastPart = next == null || next.Length == 0,
        }, ct);
        parts.Add(new PartETag(partNumber, uploadResp.ETag));
        partNumber++;
        current = next;
        next = current != null && current.Length == partSize ? await ReadChunkAsync(stream, partSize, ct) : null;
      }

      if (abortCts.IsCancellationRequested) throw new UploadAbortedError();
      await GetClient().CompleteMultipartUploadAsync(new CompleteMultipartUploadRequest
      {
        BucketName = bucket,
        Key = id,
        UploadId = uploadId,
        PartETags = parts,
      }, ct);
      uploadId = null;

      if (abortCts.IsCancellationRequested)
      {
        try { await GetClient().DeleteObjectAsync(new DeleteObjectRequest { BucketName = bucket, Key = id }, CancellationToken.None); }
        catch (Exception) { }
        throw new UploadAbortedError();
      }
    }
    catch (OperationCanceledException) when (abortCts.IsCancellationRequested)
    {
      if (uploadId != null)
      {
        try { await GetClient().AbortMultipartUploadAsync(new AbortMultipartUploadRequest { BucketName = bucket, Key = id, UploadId = uploadId }, CancellationToken.None); }
        catch (Exception) { }
      }
      throw new UploadAbortedError();
    }
    catch (Exception ex)
    {
      if (uploadId != null)
      {
        try { await GetClient().AbortMultipartUploadAsync(new AbortMultipartUploadRequest { BucketName = bucket, Key = id, UploadId = uploadId }, CancellationToken.None); }
        catch (Exception) { }
      }
      if (ex is not OperationCanceledException || !cancel.IsCancellationRequested)
        await TrackFailure("upload", ex);
      throw;
    }
    finally
    {
      inFlight.TryRemove(id, out _);
      abortCts.Dispose();
    }
  }

  public PendingUpload StartUpload(Stream stream, UploadInfo info, bool allowActiveTypes = false, CancellationToken cancel = default)
  {
    if (Uploads.BlockedTypeRefusal(info.MimeType, allowActiveTypes) is { } refusal) throw refusal;
    _ = RequireBucket();
    var id = prefix + Guid.NewGuid().ToString("D");
    if (!IsFileId(id)) throw new InvalidOperationException("The upload prefix is too long.");
    var abortCts = new CancellationTokenSource();
    inFlight[id] = new InFlightS3(abortCts);
    var task = UploadCoreAsync(id, stream, info.MimeType, abortCts, cancel);
    var file = new UploadedFile(id, info.Fieldname, info.Filename, "binary", info.MimeType, 0, Uploaded: false);
    return new PendingUpload(file, task);
  }

  public async Task<string> UploadAsync(Stream stream, string contentType, bool allowActiveTypes = false, CancellationToken cancel = default)
  {
    if (Uploads.BlockedTypeRefusal(contentType, allowActiveTypes) is { } refusal) throw refusal;
    _ = RequireBucket();
    var id = prefix + Guid.NewGuid().ToString("D");
    if (!IsFileId(id)) throw new InvalidOperationException("The upload prefix is too long.");
    var abortCts = new CancellationTokenSource();
    inFlight[id] = new InFlightS3(abortCts);
    await UploadCoreAsync(id, stream, contentType, abortCts, cancel);
    return id;
  }

  public async Task AbortUpload(string id)
  {
    if (inFlight.TryGetValue(id, out var state))
    {
      try { state.Cts.Cancel(); }
      catch (ObjectDisposedException) { }
      if (state.UploadId is { Length: > 0 } uploadId && !string.IsNullOrWhiteSpace(Bucket))
      {
        try { await GetClient().AbortMultipartUploadAsync(new AbortMultipartUploadRequest { BucketName = Bucket, Key = id, UploadId = uploadId }, CancellationToken.None); }
        catch (Exception) { }
      }
    }
  }

  public Task AbortUploadAsync(UploadedFile file, CancellationToken cancel = default) => AbortUpload(file.Id);

  public async Task<Stream?> GetFileStream(string id, CancellationToken cancel = default)
  {
    if (!IsFileId(id)) return null;
    try
    {
      var response = await GetClient().GetObjectAsync(new GetObjectRequest { BucketName = Bucket, Key = id }, cancel);
      return new OwnedResponseStream(response);
    }
    catch (AmazonS3Exception e) when (e.ErrorCode == "NoSuchKey")
    {
      return null;
    }
    catch (Exception e)
    {
      await TrackFailure("get", e);
      throw;
    }
  }

  public async Task<bool> GetFileAsync(string id, Stream destination, CancellationToken cancel = default)
  {
    await using var source = await GetFileStream(id, cancel);
    if (source == null) return false;
    await source.CopyToAsync(destination, cancel);
    return true;
  }

  public async Task<S3FileHead?> HeadFileAsync(string id, CancellationToken cancel = default)
  {
    if (!IsFileId(id)) return null;
    var bucket = Bucket;
    try
    {
      var response = await GetClient().GetObjectMetadataAsync(new GetObjectMetadataRequest { BucketName = bucket, Key = id }, cancel);
      long? length = response.ContentLength;
      DateTime? modified = response.LastModified;
      return new S3FileHead(length ?? 0, string.IsNullOrEmpty(response.ETag) ? null : response.ETag, modified);
    }
    catch (AmazonS3Exception e) when (e.StatusCode == HttpStatusCode.NotFound || e.ErrorCode is "NotFound" or "NoSuchKey")
    {
      try
      {
        await GetClient().HeadBucketAsync(new HeadBucketRequest { BucketName = bucket }, cancel);
      }
      catch (AmazonS3Exception bucketError) when (bucketError.StatusCode == HttpStatusCode.NotFound || bucketError.ErrorCode is "NotFound" or "NoSuchBucket")
      {
        var missing = new InvalidOperationException($"The bucket \"{bucket}\" does not exist.", bucketError);
        await TrackFailure("head", missing);
        throw missing;
      }
      catch (Exception) { }
      return null;
    }
    catch (Exception e)
    {
      await TrackFailure("head", e);
      throw;
    }
  }

  public async Task<bool> ExistsAsync(string id, CancellationToken cancel = default) =>
    await HeadFileAsync(id, cancel) != null;

  public async Task DeleteFileAsync(string id, CancellationToken cancel = default)
  {
    if (!IsFileId(id)) return;
    try
    {
      await GetClient().DeleteObjectAsync(new DeleteObjectRequest { BucketName = Bucket, Key = id }, cancel);
    }
    catch (Exception e)
    {
      await TrackFailure("delete", e);
      throw;
    }
  }

  public async Task Ping(CancellationToken cancel = default)
  {
    var bucket = RequireBucket();
    await GetClient().HeadBucketAsync(new HeadBucketRequest { BucketName = bucket }, cancel);
  }

  public async Task<BucketProtection> DescribeBucketProtectionAsync(CancellationToken cancel = default)
  {
    var bucket = RequireBucket();
    string versioning;
    try
    {
      var res = await GetClient().GetBucketVersioningAsync(new GetBucketVersioningRequest { BucketName = bucket }, cancel);
      var status = res.VersioningConfig?.Status;
      versioning = status == VersionStatus.Enabled ? "Enabled" : status == VersionStatus.Suspended ? "Suspended" : "off";
    }
    catch (Exception e)
    {
      await TrackFailure("describe-protection", e);
      throw;
    }

    BucketObjectLock objectLock;
    try
    {
      var res = await GetClient().GetObjectLockConfigurationAsync(new GetObjectLockConfigurationRequest { BucketName = bucket }, cancel);
      var cfg = res.ObjectLockConfiguration;
      var retention = cfg?.Rule?.DefaultRetention;
      int? days = retention?.Days;
      int? years = retention?.Years;
      objectLock = new BucketObjectLock(
        Enabled: cfg?.ObjectLockEnabled == ObjectLockEnabled.Enabled,
        Mode: retention?.Mode?.Value,
        Days: days,
        Years: years);
    }
    catch (AmazonS3Exception e) when (e.ErrorCode == "ObjectLockConfigurationNotFoundError" || (e.StatusCode == HttpStatusCode.NotFound && e.ErrorCode != "NoSuchBucket"))
    {
      objectLock = new BucketObjectLock(false);
    }
    catch (Exception e)
    {
      await TrackFailure("describe-protection", e);
      throw;
    }

    return new BucketProtection(versioning, objectLock, DateTime.UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture));
  }

  public (Action UnregisterReadiness, Action UnregisterShutdown) RegisterLifecycle(ProcessLifecycle lifecycle)
  {
    var ready = lifecycle.RegisterReadinessCheck(new LifecycleCheck(
      "storage",
      async () => { await Ping(); return new CheckResult(true); },
      TimeoutMs: 2_000,
      Critical: false,
      Description: "S3 bucket answers a HEAD request"));
    var shutdown = lifecycle.RegisterShutdownHook(new LifecycleHook(
      "storage",
      async _ => { if (ClientCreated) await CloseAsync(); },
      Order: 30,
      TimeoutMs: 5_000));
    return (ready, shutdown);
  }

  public Task CloseAsync()
  {
    IAmazonS3? toDispose = null;
    lock (clientGate)
    {
      if (ownsClient && client != null)
      {
        toDispose = client;
        client = null;
      }
    }
    toDispose?.Dispose();
    return Task.CompletedTask;
  }

  public void Dispose() => CloseAsync().GetAwaiter().GetResult();

  public async Task PutAsync(string key, Stream stream, string contentType, CancellationToken cancel = default)
  {
    await GetClient().PutObjectAsync(new PutObjectRequest { BucketName = Bucket, Key = key, InputStream = stream, ContentType = contentType, AutoCloseStream = false }, cancel);
  }

  public async Task DownloadAsync(string key, Stream destination, CancellationToken cancel = default)
  {
    using var response = await GetClient().GetObjectAsync(new GetObjectRequest { BucketName = Bucket, Key = key }, cancel);
    await response.ResponseStream.CopyToAsync(destination, cancel);
  }

  public async Task DeleteAsync(string key, CancellationToken cancel = default) =>
    await GetClient().DeleteObjectAsync(new DeleteObjectRequest { BucketName = Bucket, Key = key }, cancel);
}

public sealed class SmtpTransport(string host, int port, bool secure = true) : IEmailTransport, IDisposable
{
  private readonly SmtpSession session = SmtpSession.ConnectSmtp(new(host, port, RequireTLS: secure));
  public Task SendAsync(Mail mail, CancellationToken cancel = default) => session.SendAsync(mail, cancel);
  public Task<EmailSendResult> SendMail(EmailMessage message) => session.SendMail(message);
  public void Dispose() => session.Dispose();
}
