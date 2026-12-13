using System.Globalization;
using System.IO.Compression;
using System.Net;
using System.Net.Http.Headers;
using System.Net.WebSockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using System.Xml.Linq;
using Microsoft.Extensions.Configuration;

namespace Molecule.Core;

// ============================================================================
// 3. Fly.io Machines Code Sandbox Provider (@molecule/api-code-sandbox-flyio 1.5.6)
// ============================================================================

public sealed record FlyPrivateService(string App, int Port);

public sealed record FlyNetworkPolicyPort(string Protocol, int Port);

public sealed record FlyNetworkPolicyRule(string Action, string Direction, IReadOnlyList<FlyNetworkPolicyPort> Ports);

public sealed record FlyNetworkPolicySelector(
  bool? All = null,
  IReadOnlyList<string>? MachineIds = null,
  IReadOnlyDictionary<string, string>? Metadata = null);

public sealed record FlyNetworkPolicy(
  string Name,
  FlyNetworkPolicySelector Selector,
  IReadOnlyList<FlyNetworkPolicyRule> Rules,
  string? Id = null);

public sealed record FlyEgressProbeTarget(string Host, int Port);

public sealed record FlyEgressProbeContext(
  string App,
  IReadOnlyList<FlyEgressProbeTarget> Targets,
  IReadOnlyList<FlyNetworkPolicyPort>? PolicyPorts = null,
  IReadOnlyList<FlyNetworkPolicyPort>? AppliedPolicyPorts = null);

public sealed record FlySandboxExecResponse(
  string? Stdout = null,
  string? Stderr = null,
  int? ExitCode = null,
  int? ExitSignal = null);

public sealed record FlySandboxMachineEvent(string? Type, string? Status, long? Timestamp);

public sealed record FlySandboxMachineGuest(double? Cpus = null, string? CpuKind = null, int? MemoryMB = null);

public sealed record FlySandboxMachineMount(string? Volume = null, string? Name = null, string Path = "/workspace");

public sealed record FlySandboxMachineServicePort(int Port, IReadOnlyList<string>? Handlers = null, bool? ForceHttps = null);

public sealed record FlySandboxMachineService(
  string Protocol,
  int InternalPort,
  IReadOnlyList<FlySandboxMachineServicePort> Ports,
  bool? Autostart = null,
  string? Autostop = null,
  int? MinMachinesRunning = null);

public sealed record FlySandboxMachineRestart(string? Policy = null, int? MaxRetries = null);

public sealed record FlySandboxMachineInit(
  IReadOnlyList<string>? Exec = null,
  IReadOnlyList<string>? Entrypoint = null,
  IReadOnlyList<string>? Cmd = null,
  bool? Tty = null);

public sealed record FlySandboxMachineConfig(
  string Image,
  IReadOnlyDictionary<string, string>? Env = null,
  IReadOnlyDictionary<string, string>? Metadata = null,
  FlySandboxMachineGuest? Guest = null,
  IReadOnlyList<FlySandboxMachineMount>? Mounts = null,
  IReadOnlyList<FlySandboxMachineService>? Services = null,
  FlySandboxMachineRestart? Restart = null,
  bool? AutoDestroy = null,
  FlySandboxMachineInit? Init = null);

public sealed record FlySandboxMachine(
  string Id,
  string? Name = null,
  string? State = null,
  string? Region = null,
  string? PrivateIp = null,
  FlySandboxMachineConfig? Config = null,
  string? CreatedAt = null,
  IReadOnlyList<FlySandboxMachineEvent>? Events = null,
  string? AppName = null);

public sealed record FlySandboxVolume(
  string Id,
  string Name,
  string? State = null,
  int? SizeGb = null,
  string? Region = null,
  string? AttachedMachineId = null,
  string? CreatedAt = null);

public sealed record FlySandboxIpAssignment(
  string? Ip = null,
  string? Network = null,
  string? Region = null,
  string? ServiceName = null,
  bool? Shared = null);

public sealed record FlyCreateVolumeIntent(
  string Name,
  bool Workspace,
  string? Id = null,
  string? LogicalName = null,
  bool? Resolved = null,
  string? CreatedByAttemptId = null,
  string? AdoptedByAttemptId = null);

public sealed record FlyCreateAddressIntent(
  string TargetApp,
  string Network,
  bool Owned,
  bool Resolved,
  string? Ip = null);

public sealed record FlyCreateAttempt(
  string AttemptId,
  string ProjectId,
  string AppName,
  string State,
  IReadOnlyList<FlyCreateVolumeIntent> Volumes,
  IReadOnlyList<FlyCreateAddressIntent> Addresses,
  int? Generation = null,
  string? SandboxId = null,
  bool? MachineCreateFailed = null,
  string? MachineCreateOutcome = null,
  string? MachineId = null,
  string? MachineCreatedByAttemptId = null,
  string? AppCreatedByAttemptId = null,
  bool? AppCreateResolved = null,
  bool? MachineAdopted = null);

public sealed record FlyCreateAttemptBegin(
  string AttemptId,
  string ProjectId,
  string AppName,
  string? OwnerProjectId = null,
  string? State = null,
  string? SandboxId = null,
  bool? MachineAdopted = null);

public sealed record FlyCreateReconcileSummary(int Deleted, int Failed);

public interface IFlyCreateAttemptJournal
{
  bool SupportsLock => true;
  Task BeginAsync(FlyCreateAttemptBegin attempt, CancellationToken cancel = default);
  Task AssertCreateAllowedAsync(CancellationToken cancel = default);
  Task<FlyCreateAttempt?> GetAsync(string attemptId, CancellationToken cancel = default);
  Task<IReadOnlyList<FlyCreateAttempt>> ForAppAsync(string appName, CancellationToken cancel = default);
  Task<FlyCreateVolumeIntent?> FindWorkspaceAsync(string projectId, string logicalName, CancellationToken cancel = default);
  Task RecordAppProvenanceAsync(string attemptId, int generation, string outcome, CancellationToken cancel = default);
  Task RecordVolumeAsync(string attemptId, FlyCreateVolumeIntent volume, CancellationToken cancel = default);
  Task MarkVolumeWorkspaceAsync(string attemptId, string name, bool workspace = true, CancellationToken cancel = default);
  Task RecordAddressAsync(string attemptId, FlyCreateAddressIntent address, CancellationToken cancel = default);
  Task MarkStateAsync(string attemptId, string state, string? sandboxId = null, CancellationToken cancel = default);
  Task MarkMachineAdoptedAsync(string attemptId, CancellationToken cancel = default);
  Task RecordMachineCreateOutcomeAsync(string attemptId, int generation, string outcome, CancellationToken cancel = default);
  Task RecordMachineObservationAsync(string attemptId, int generation, string machineId, CancellationToken cancel = default);
  Task RecordMachineProvenanceAsync(string attemptId, int generation, string machineId, CancellationToken cancel = default);
  Task MarkMachineCreateFailedAsync(string attemptId, int generation, CancellationToken cancel = default);
  Task AssertGenerationAsync(string attemptId, int generation, CancellationToken cancel = default);
  Task RetireAsync(string attemptId, int generation, CancellationToken cancel = default);
  Task AuthorizeDestructionAsync(string attemptId, int generation, CancellationToken cancel = default);
  Task<IReadOnlyList<FlyCreateAttempt>> ReclaimableAsync(DateTimeOffset cutoff, CancellationToken cancel = default);
  Task<T> WithLockAsync<T>(FlyCreateAttempt attempt, Func<CancellationToken, int, Task<T>> body, CancellationToken cancel = default);
  Task ForgetAsync(string attemptId, int? generation = null, CancellationToken cancel = default);
}

public sealed record FlyStoredObject(string Key, long Size, string? LastModified);

public interface IFlyObjectStore
{
  string Describe { get; }
  string Bucket { get; }
  string Prefix { get; }
  bool SupportsPutStream => false;

  Task<IReadOnlyList<FlyStoredObject>> ListAsync(string prefix, CancellationToken cancel = default);
  Task<FlyStoredObject?> HeadAsync(string key, CancellationToken cancel = default);
  Task<string?> GetTextAsync(string key, CancellationToken cancel = default);
  Task PutTextAsync(string key, string body, string contentType, CancellationToken cancel = default);
  Task RemoveAsync(IReadOnlyList<string> keys, CancellationToken cancel = default);
  Task<string> PresignPutAsync(string key, int expiresInSeconds, CancellationToken cancel = default);
  Task<string> PresignGetAsync(string key, int expiresInSeconds, CancellationToken cancel = default);
  Task PutStreamAsync(string key, IAsyncEnumerable<byte[]> body, long length, CancellationToken cancel = default) =>
    throw new NotSupportedException();
}

public sealed record FlyTemplateManifest(
  int Schema,
  string Id,
  IReadOnlyList<string> CapturePaths,
  string CreatedAt,
  long SizeBytes,
  string? Label = null);

public sealed record FlyioCodeSandboxConfig(
  string? ApiToken = null,
  string? ApiUrl = null,
  string? OrgSlug = null,
  string? AppName = null,
  string? AppPrefix = null,
  bool? AppPerProject = null,
  string? Network = null,
  string? Region = null,
  string? BaseImage = null,
  double? DefaultCpu = null,
  string? DefaultCpuKind = null,
  int? DefaultMemoryMB = null,
  int? DefaultVolumeGB = null,
  int? PreviewPort = null,
  string? PreviewUrlTemplate = null,
  bool? PublicService = null,
  string? Autostop = null,
  bool? AssignSharedIpv4 = null,
  string? IpAssignmentType = null,
  string? MetadataPrefix = null,
  IFlyCreateAttemptJournal? CreateAttemptJournal = null,
  int? RequestTimeoutMs = null,
  int? StartTimeoutSeconds = null,
  IReadOnlyList<FlyNetworkPolicyPort>? EgressAllowedPorts = null,
  string? EgressPolicyName = null,
  IReadOnlyList<FlyPrivateService>? PrivateServices = null,
  IReadOnlyDictionary<string, IReadOnlyList<FlyPrivateService>>? PrivateServicesByRegion = null,
  string? PrivateIpAssignmentType = null,
  IReadOnlyList<string>? EgressProbeTargets = null,
  int? EgressProbeTimeoutMs = null,
  string? EgressProbeImage = null,
  string? TemplateBucket = null,
  string? TemplateEndpoint = null,
  string? TemplateRegion = null,
  string? TemplateAccessKeyId = null,
  string? TemplateSecretAccessKey = null,
  string? TemplateSessionToken = null,
  string? TemplatePrefix = null,
  bool? TemplateForcePathStyle = null,
  int? TemplateUrlExpirySeconds = null,
  int? TemplateTransferTimeoutMs = null,
  long? TemplateMaxArchiveBytes = null,
  int? DetachedPollIntervalMs = null);

public sealed class FlyApiError : Exception
{
  public int Status { get; }
  public string Body { get; }
  public string Method { get; }
  public string Path { get; }

  public FlyApiError(string method, string path, int status, string body, Exception? inner = null, ITranslator? translator = null)
    : base(
      CodeSandboxSupport.Translate(
        translator,
        "codeSandbox.flyio.error.apiError",
        new Dictionary<string, string>
        {
          ["method"] = method,
          ["path"] = path,
          ["status"] = status.ToString(CultureInfo.InvariantCulture),
          ["error"] = body
        },
        "Fly API {{method}} {{path}}: {{status}} {{error}}"),
      inner)
  {
    Status = status;
    Body = body;
    Method = method;
    Path = path;
  }
}

public sealed record FlyRequestOptions(
  string Method = "GET",
  JsonNode? Body = null,
  int? TimeoutMs = null,
  CancellationToken Signal = default,
  int? Attempts = null,
  IReadOnlyList<int>? NullOn = null,
  bool RequireJson = false,
  IReadOnlyList<int>? RetryStatuses = null,
  Func<FlyApiError, bool>? RetryWhen = null,
  Func<FlyApiError, Task<(bool Recovered, JsonNode? Value)>>? Reconcile = null);

public sealed class FlyApiClient
{
  private const int DefaultRequestTimeoutMs = 30_000;
  private const int DefaultAttempts = 4;
  private const int MaxRetryDelayMs = 10_000;

  private static readonly SemaphoreSlim PacerGate = new(1, 1);
  private static long flyLastRequestAt;

  private readonly Func<string?> tokenResolver;
  private readonly string baseUrl;
  private readonly int timeoutMs;
  private readonly HttpClient http;
  private readonly Func<string, string?> env;
  private readonly ILogSink? logger;
  private readonly ITranslator? translator;
  public Func<int, CancellationToken, Task> SleepAsync { get; }

  public FlyApiClient(
    Func<string?> token,
    string baseUrl,
    int? timeoutMs = null,
    HttpClient? httpClient = null,
    Func<int, CancellationToken, Task>? sleep = null,
    Func<string, string?>? env = null,
    ILogSink? logger = null,
    ITranslator? translator = null)
  {
    tokenResolver = token;
    this.baseUrl = baseUrl;
    this.timeoutMs = timeoutMs ?? DefaultRequestTimeoutMs;
    http = httpClient ?? new HttpClient { Timeout = Timeout.InfiniteTimeSpan };
    SleepAsync = sleep ?? ((ms, ct) => Task.Delay(ms, ct));
    this.env = env ?? Environment.GetEnvironmentVariable;
    this.logger = logger;
    this.translator = translator;
  }

  public static bool IsRetryableStatus(int status) =>
    status == 0 || status == 429 || status >= 500;

  public static int RetryDelayMs(int attempt, string? retryAfter = null)
  {
    if (!string.IsNullOrEmpty(retryAfter) &&
        double.TryParse(retryAfter, NumberStyles.Float, CultureInfo.InvariantCulture, out var seconds) &&
        double.IsFinite(seconds) && seconds >= 0)
    {
      return (int)Math.Min(seconds * 1000.0, MaxRetryDelayMs);
    }
    var pow = Math.Pow(2, attempt - 1);
    return (int)Math.Min(1000.0 * pow, MaxRetryDelayMs);
  }

  public static string NormalizeApiUrl(string? value, ITranslator? translator = null)
  {
    var raw = value?.Trim();
    if (string.IsNullOrEmpty(raw)) return "https://api.machines.dev/v1";
    var withoutSlash = raw.TrimEnd('/');
    if (!Uri.TryCreate(withoutSlash, UriKind.Absolute, out var uri) ||
        uri.Scheme is not ("http" or "https"))
    {
      throw new ArgumentException(CodeSandboxSupport.Translate(
        translator,
        "codeSandbox.flyio.error.badApiUrl",
        new Dictionary<string, string> { ["value"] = raw },
        "Invalid Fly API URL \"{{value}}\" — expected an absolute URL."));
    }
    if (uri.AbsolutePath is "" or "/") return $"{withoutSlash}/v1";
    return withoutSlash;
  }

  public static void ResetFlyPacerForTests() => Interlocked.Exchange(ref flyLastRequestAt, 0);

  private int MinRequestGapMs()
  {
    var raw = env("FLY_API_MIN_REQUEST_GAP_MS");
    if (!string.IsNullOrEmpty(raw) && int.TryParse(raw, NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsed) && parsed >= 0)
      return parsed;
    return 220;
  }

  private async Task PaceRequestAsync(CancellationToken cancel)
  {
    var gap = MinRequestGapMs();
    if (gap <= 0) return;
    await PacerGate.WaitAsync(cancel);
    try
    {
      var now = Environment.TickCount64;
      var last = Interlocked.Read(ref flyLastRequestAt);
      var wait = last > 0 ? (int)Math.Max(0, last + gap - now) : 0;
      if (wait > 0) await SleepAsync(wait, cancel);
      Interlocked.Exchange(ref flyLastRequestAt, Environment.TickCount64);
    }
    finally
    {
      PacerGate.Release();
    }
  }

  public async Task<JsonNode?> RequestAsync(string path, FlyRequestOptions? options = null)
  {
    var opts = options ?? new FlyRequestOptions();
    var method = opts.Method;
    var attempts = opts.Attempts ?? DefaultAttempts;
    var token = tokenResolver();
    if (string.IsNullOrEmpty(token))
    {
      throw new InvalidOperationException(CodeSandboxSupport.Translate(
        translator,
        "codeSandbox.flyio.error.noToken",
        null,
        "No Fly API token — set FLY_API_TOKEN (or FLY_ACCESS_TOKEN), or pass config.apiToken."));
    }

    FlyApiError? lastError = null;
    for (var attempt = 1; attempt <= attempts; attempt++)
    {
      opts.Signal.ThrowIfCancellationRequested();
      await PaceRequestAsync(opts.Signal);
      opts.Signal.ThrowIfCancellationRequested();

      using var timeoutCts = new CancellationTokenSource(opts.TimeoutMs ?? timeoutMs);
      using var linked = opts.Signal.CanBeCanceled
        ? CancellationTokenSource.CreateLinkedTokenSource(timeoutCts.Token, opts.Signal)
        : null;
      var ct = linked?.Token ?? timeoutCts.Token;

      var status = 0;
      string? retryAfter = null;
      try
      {
        using var req = new HttpRequestMessage(new HttpMethod(method), $"{baseUrl}{path}");
        req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        if (opts.Body is not null)
        {
          var bytes = Encoding.UTF8.GetBytes(opts.Body.ToJsonString(CodeSandboxSupport.CompactJson));
          req.Content = new ByteArrayContent(bytes);
          req.Content.Headers.ContentType = new MediaTypeHeaderValue("application/json");
        }
        using var res = await http.SendAsync(req, ct);
        status = (int)res.StatusCode;
        if (res.Headers.TryGetValues("Retry-After", out var raVals))
          retryAfter = raVals.FirstOrDefault();
        var text = await res.Content.ReadAsStringAsync(ct);
        opts.Signal.ThrowIfCancellationRequested();

        if (status is >= 200 and < 300)
        {
          if (string.IsNullOrWhiteSpace(text) && !opts.RequireJson) return null;
          try
          {
            var parsed = JsonNode.Parse(text);
            if (opts.RequireJson && parsed is null) throw new JsonException("Null JSON response");
            return parsed;
          }
          catch (Exception ex)
          {
            var snippet = text.Length > 500 ? text[..500] : text;
            throw new FlyApiError(method, path, status, $"Invalid JSON response: {snippet}", ex, translator);
          }
        }
        if (opts.NullOn is not null && opts.NullOn.Contains(status)) return null;
        lastError = new FlyApiError(method, path, status, text.Length > 500 ? text[..500] : text, null, translator);
      }
      catch (Exception ex)
      {
        if (opts.Signal.IsCancellationRequested) opts.Signal.ThrowIfCancellationRequested();
        if (ex is FlyApiError) throw;
        lastError = new FlyApiError(method, path, 0, ex.Message, ex, translator);
      }

      var extraRetry = opts.RetryStatuses is not null &&
        opts.RetryStatuses.Contains(status) &&
        lastError is not null &&
        (opts.RetryWhen?.Invoke(lastError) ?? true);
      var retryable = IsRetryableStatus(status) || extraRetry;

      if (retryable && lastError is not null && opts.Reconcile is not null)
      {
        var (recovered, val) = await opts.Reconcile(lastError);
        if (recovered) return val;
      }

      if (!retryable || attempt == attempts) break;
      var delay = RetryDelayMs(attempt, retryAfter);
      logger?.Warn($"Fly API transient failure on {method} {path} — retrying", new { attempt, attempts, status, delay });
      await SleepAsync(delay, opts.Signal);
    }

    throw lastError ?? new FlyApiError(method, path, 0, "unknown failure", null, translator);
  }
}

public sealed record FlyTemplateStorageSettings(
  string Bucket,
  string? Endpoint,
  string Region,
  string AccessKeyId,
  string SecretAccessKey,
  string? SessionToken,
  bool ForcePathStyle,
  string Prefix);

public sealed class S3FlyObjectStore : IFlyObjectStore
{
  public const string DefaultTemplatePrefix = "molecule-sandbox-templates";
  public const string DefaultTemplateRegion = "auto";
  public const int MaxPresignExpirySeconds = 7 * 24 * 60 * 60;

  private readonly FlyTemplateStorageSettings settings;
  private readonly HttpClient http;
  private readonly TimeProvider clock;

  public string Describe => $"s3://{settings.Bucket}/{settings.Prefix} at {settings.Endpoint ?? $"region {settings.Region}"}";
  public string Bucket => settings.Bucket;
  public string Prefix => settings.Prefix;
  public bool SupportsPutStream => true;

  public S3FlyObjectStore(FlyTemplateStorageSettings settings, HttpClient? httpClient = null, TimeProvider? clock = null)
  {
    this.settings = settings;
    this.clock = clock ?? TimeProvider.System;
    if (httpClient is not null)
    {
      http = httpClient;
    }
    else
    {
      var target = settings.Endpoint ?? $"https://s3.{settings.Region}.amazonaws.com";
      var proxyHandler = ProxyAgent.GetProxyAgent(target);
      http = proxyHandler is not null ? new HttpClient(proxyHandler, disposeHandler: false) : new HttpClient();
    }
  }

  public static FlyTemplateStorageSettings? ResolveTemplateStorage(FlyioCodeSandboxConfig config, Func<string, string?>? envLookup = null)
  {
    var lookup = envLookup ?? Environment.GetEnvironmentVariable;
    string? Resolve(string? configured, params string[] names)
    {
      var explicitVal = configured?.Trim();
      if (!string.IsNullOrEmpty(explicitVal)) return explicitVal;
      foreach (var name in names)
      {
        var v = lookup(name)?.Trim();
        if (!string.IsNullOrEmpty(v)) return v;
      }
      return null;
    }

    var bucket = Resolve(config.TemplateBucket, "SANDBOX_TEMPLATE_BUCKET", "BUCKET_NAME");
    var accessKey = Resolve(config.TemplateAccessKeyId, "SANDBOX_TEMPLATE_ACCESS_KEY_ID", "AWS_ACCESS_KEY_ID");
    var secretKey = Resolve(config.TemplateSecretAccessKey, "SANDBOX_TEMPLATE_SECRET_ACCESS_KEY", "AWS_SECRET_ACCESS_KEY");
    if (string.IsNullOrEmpty(bucket) || string.IsNullOrEmpty(accessKey) || string.IsNullOrEmpty(secretKey))
      return null;

    var forcePathStyleRaw = Resolve(
      config.TemplateForcePathStyle.HasValue ? (config.TemplateForcePathStyle.Value ? "true" : "false") : null,
      "SANDBOX_TEMPLATE_FORCE_PATH_STYLE");
    return new FlyTemplateStorageSettings(
      Bucket: bucket,
      Endpoint: Resolve(config.TemplateEndpoint, "SANDBOX_TEMPLATE_ENDPOINT", "AWS_ENDPOINT_URL_S3"),
      Region: Resolve(config.TemplateRegion, "SANDBOX_TEMPLATE_REGION", "AWS_REGION") ?? DefaultTemplateRegion,
      AccessKeyId: accessKey,
      SecretAccessKey: secretKey,
      SessionToken: Resolve(config.TemplateSessionToken, "SANDBOX_TEMPLATE_SESSION_TOKEN", "AWS_SESSION_TOKEN"),
      ForcePathStyle: forcePathStyleRaw == "true",
      Prefix: (Resolve(config.TemplatePrefix, "SANDBOX_TEMPLATE_PREFIX") ?? DefaultTemplatePrefix).TrimEnd('/'));
  }

  private (Uri BaseUri, string Host, string PathPrefix) ResolveEndpoint()
  {
    if (!string.IsNullOrEmpty(settings.Endpoint))
    {
      var ep = new Uri(settings.Endpoint.TrimEnd('/'));
      if (settings.ForcePathStyle)
        return (ep, ep.IsDefaultPort ? ep.Host : $"{ep.Host}:{ep.Port}", $"/{Uri.EscapeDataString(settings.Bucket)}");
      var vhost = $"{settings.Bucket}.{ep.Host}";
      var vUri = new Uri($"{ep.Scheme}://{vhost}{(ep.IsDefaultPort ? "" : $":{ep.Port}")}");
      return (vUri, ep.IsDefaultPort ? vhost : $"{vhost}:{ep.Port}", "");
    }
    if (settings.ForcePathStyle)
    {
      var host = $"s3.{settings.Region}.amazonaws.com";
      return (new Uri($"https://{host}"), host, $"/{Uri.EscapeDataString(settings.Bucket)}");
    }
    var awsHost = $"{settings.Bucket}.s3.{settings.Region}.amazonaws.com";
    return (new Uri($"https://{awsHost}"), awsHost, "");
  }

  private static string UriEncodePath(string key) =>
    string.Join("/", key.Split('/').Select(Uri.EscapeDataString));

  private static string AwsUrlEncode(string value)
  {
    var sb = new StringBuilder(value.Length);
    foreach (var b in Encoding.UTF8.GetBytes(value))
    {
      var c = (char)b;
      if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c is '_' or '-' or '~' or '.')
        sb.Append(c);
      else
        sb.Append('%').Append(b.ToString("X2", CultureInfo.InvariantCulture));
    }
    return sb.ToString();
  }

  private static byte[] HmacSha256(byte[] key, string data)
  {
    using var hmac = new HMACSHA256(key);
    return hmac.ComputeHash(Encoding.UTF8.GetBytes(data));
  }

  private static string HexSha256(byte[] data) =>
    Convert.ToHexString(SHA256.HashData(data)).ToLowerInvariant();

  private byte[] SigningKey(string dateStamp)
  {
    var kDate = HmacSha256(Encoding.UTF8.GetBytes("AWS4" + settings.SecretAccessKey), dateStamp);
    var kRegion = HmacSha256(kDate, settings.Region);
    var kService = HmacSha256(kRegion, "s3");
    return HmacSha256(kService, "aws4_request");
  }

  private async Task<HttpResponseMessage> SendSignedAsync(
    HttpMethod method,
    string? key,
    IReadOnlyDictionary<string, string>? query,
    byte[]? payload,
    string? contentType,
    CancellationToken cancel)
  {
    var (baseUri, host, pathPrefix) = ResolveEndpoint();
    var canonicalPath = string.IsNullOrEmpty(key)
      ? (string.IsNullOrEmpty(pathPrefix) ? "/" : pathPrefix)
      : $"{pathPrefix}/{UriEncodePath(key)}";

    var sortedQuery = new SortedDictionary<string, string>(StringComparer.Ordinal);
    if (query is not null)
    {
      foreach (var (k, v) in query) sortedQuery[k] = v;
    }
    var canonicalQuery = string.Join("&", sortedQuery.Select(kv => $"{AwsUrlEncode(kv.Key)}={AwsUrlEncode(kv.Value)}"));

    var now = clock.GetUtcNow().UtcDateTime;
    var amzDate = now.ToString("yyyyMMddTHHmmssZ", CultureInfo.InvariantCulture);
    var dateStamp = now.ToString("yyyyMMdd", CultureInfo.InvariantCulture);
    var payloadHash = HexSha256(payload ?? []);

    var signedHeaders = new SortedDictionary<string, string>(StringComparer.Ordinal)
    {
      ["host"] = host,
      ["x-amz-content-sha256"] = payloadHash,
      ["x-amz-date"] = amzDate
    };
    if (!string.IsNullOrEmpty(settings.SessionToken))
      signedHeaders["x-amz-security-token"] = settings.SessionToken;

    var canonicalHeaders = string.Join("", signedHeaders.Select(kv => $"{kv.Key}:{kv.Value}\n"));
    var signedHeaderNames = string.Join(";", signedHeaders.Keys);
    var canonicalRequest = $"{method.Method}\n{canonicalPath}\n{canonicalQuery}\n{canonicalHeaders}\n{signedHeaderNames}\n{payloadHash}";
    var credentialScope = $"{dateStamp}/{settings.Region}/s3/aws4_request";
    var stringToSign = $"AWS4-HMAC-SHA256\n{amzDate}\n{credentialScope}\n{HexSha256(Encoding.UTF8.GetBytes(canonicalRequest))}";
    var signature = Convert.ToHexString(HmacSha256(SigningKey(dateStamp), stringToSign)).ToLowerInvariant();
    var auth = $"AWS4-HMAC-SHA256 Credential={settings.AccessKeyId}/{credentialScope}, SignedHeaders={signedHeaderNames}, Signature={signature}";

    var uriStr = $"{baseUri.GetLeftPart(UriPartial.Authority)}{canonicalPath}{(string.IsNullOrEmpty(canonicalQuery) ? "" : "?" + canonicalQuery)}";
    using var req = new HttpRequestMessage(method, uriStr);
    req.Headers.TryAddWithoutValidation("Authorization", auth);
    req.Headers.TryAddWithoutValidation("x-amz-date", amzDate);
    req.Headers.TryAddWithoutValidation("x-amz-content-sha256", payloadHash);
    if (!string.IsNullOrEmpty(settings.SessionToken))
      req.Headers.TryAddWithoutValidation("x-amz-security-token", settings.SessionToken);
    if (payload is not null)
    {
      req.Content = new ByteArrayContent(payload);
      if (!string.IsNullOrEmpty(contentType))
        req.Content.Headers.ContentType = MediaTypeHeaderValue.Parse(contentType);
    }
    return await http.SendAsync(req, cancel);
  }

  private string Presign(string method, string key, int expiresInSeconds)
  {
    var expires = Math.Max(1, Math.Min(expiresInSeconds, MaxPresignExpirySeconds));
    var (baseUri, host, pathPrefix) = ResolveEndpoint();
    var canonicalPath = $"{pathPrefix}/{UriEncodePath(key)}";
    var now = clock.GetUtcNow().UtcDateTime;
    var amzDate = now.ToString("yyyyMMddTHHmmssZ", CultureInfo.InvariantCulture);
    var dateStamp = now.ToString("yyyyMMdd", CultureInfo.InvariantCulture);
    var credentialScope = $"{dateStamp}/{settings.Region}/s3/aws4_request";

    var query = new SortedDictionary<string, string>(StringComparer.Ordinal)
    {
      ["X-Amz-Algorithm"] = "AWS4-HMAC-SHA256",
      ["X-Amz-Credential"] = $"{settings.AccessKeyId}/{credentialScope}",
      ["X-Amz-Date"] = amzDate,
      ["X-Amz-Expires"] = expires.ToString(CultureInfo.InvariantCulture),
      ["X-Amz-SignedHeaders"] = "host"
    };
    if (!string.IsNullOrEmpty(settings.SessionToken))
      query["X-Amz-Security-Token"] = settings.SessionToken;

    var canonicalQuery = string.Join("&", query.Select(kv => $"{AwsUrlEncode(kv.Key)}={AwsUrlEncode(kv.Value)}"));
    var canonicalRequest = $"{method}\n{canonicalPath}\n{canonicalQuery}\nhost:{host}\n\nhost\nUNSIGNED-PAYLOAD";
    var stringToSign = $"AWS4-HMAC-SHA256\n{amzDate}\n{credentialScope}\n{HexSha256(Encoding.UTF8.GetBytes(canonicalRequest))}";
    var signature = Convert.ToHexString(HmacSha256(SigningKey(dateStamp), stringToSign)).ToLowerInvariant();
    return $"{baseUri.GetLeftPart(UriPartial.Authority)}{canonicalPath}?{canonicalQuery}&X-Amz-Signature={signature}";
  }

  public async Task<IReadOnlyList<FlyStoredObject>> ListAsync(string prefix, CancellationToken cancel = default)
  {
    var objects = new List<FlyStoredObject>();
    string? token = null;
    do
    {
      var query = new Dictionary<string, string>(StringComparer.Ordinal)
      {
        ["list-type"] = "2",
        ["prefix"] = prefix
      };
      if (!string.IsNullOrEmpty(token)) query["continuation-token"] = token;
      using var res = await SendSignedAsync(HttpMethod.Get, null, query, null, null, cancel);
      var xml = await res.Content.ReadAsStringAsync(cancel);
      if ((int)res.StatusCode >= 400)
        throw new InvalidOperationException($"S3 ListObjectsV2 failed ({(int)res.StatusCode}): {xml}");
      var doc = XDocument.Parse(xml);
      var ns = doc.Root?.Name.Namespace ?? XNamespace.None;
      foreach (var item in doc.Descendants(ns + "Contents"))
      {
        var key = item.Element(ns + "Key")?.Value;
        if (string.IsNullOrEmpty(key)) continue;
        var size = long.TryParse(item.Element(ns + "Size")?.Value, NumberStyles.Integer, CultureInfo.InvariantCulture, out var s) ? s : 0;
        var lm = item.Element(ns + "LastModified")?.Value;
        objects.Add(new FlyStoredObject(key, size, string.IsNullOrEmpty(lm) ? null : lm));
      }
      var truncated = string.Equals(doc.Root?.Element(ns + "IsTruncated")?.Value, "true", StringComparison.OrdinalIgnoreCase);
      token = truncated ? doc.Root?.Element(ns + "NextContinuationToken")?.Value : null;
    } while (!string.IsNullOrEmpty(token));
    return objects;
  }

  public async Task<FlyStoredObject?> HeadAsync(string key, CancellationToken cancel = default)
  {
    using var res = await SendSignedAsync(HttpMethod.Head, key, null, null, null, cancel);
    if (res.StatusCode == HttpStatusCode.NotFound) return null;
    if ((int)res.StatusCode >= 400)
      throw new InvalidOperationException($"S3 HeadObject failed ({(int)res.StatusCode})");
    var size = res.Content.Headers.ContentLength ?? 0;
    var lm = res.Content.Headers.LastModified?.UtcDateTime.ToString("yyyy-MM-ddTHH:mm:ss.fffZ", CultureInfo.InvariantCulture);
    return new FlyStoredObject(key, size, lm);
  }

  public async Task<string?> GetTextAsync(string key, CancellationToken cancel = default)
  {
    using var res = await SendSignedAsync(HttpMethod.Get, key, null, null, null, cancel);
    if (res.StatusCode == HttpStatusCode.NotFound) return null;
    var text = await res.Content.ReadAsStringAsync(cancel);
    if ((int)res.StatusCode >= 400)
      throw new InvalidOperationException($"S3 GetObject failed ({(int)res.StatusCode}): {text}");
    return text;
  }

  public async Task PutTextAsync(string key, string body, string contentType, CancellationToken cancel = default)
  {
    using var res = await SendSignedAsync(HttpMethod.Put, key, null, Encoding.UTF8.GetBytes(body), contentType, cancel);
    if ((int)res.StatusCode >= 400)
      throw new InvalidOperationException($"S3 PutObject failed ({(int)res.StatusCode}): {await res.Content.ReadAsStringAsync(cancel)}");
  }

  public async Task PutStreamAsync(string key, IAsyncEnumerable<byte[]> body, long length, CancellationToken cancel = default)
  {
    using var ms = new MemoryStream();
    await foreach (var chunk in body.WithCancellation(cancel))
    {
      if (chunk.Length > 0) ms.Write(chunk, 0, chunk.Length);
    }
    if (ms.Length != length)
      throw new InvalidOperationException("the source read did not match its declared length");
    using var res = await SendSignedAsync(HttpMethod.Put, key, null, ms.ToArray(), "application/octet-stream", cancel);
    if ((int)res.StatusCode >= 400)
      throw new InvalidOperationException($"S3 PutObject stream failed ({(int)res.StatusCode}): {await res.Content.ReadAsStringAsync(cancel)}");
  }

  public async Task RemoveAsync(IReadOnlyList<string> keys, CancellationToken cancel = default)
  {
    for (var i = 0; i < keys.Count; i += 1000)
    {
      var batch = keys.Skip(i).Take(1000).ToArray();
      if (batch.Length == 0) continue;
      var xml = new XElement("Delete",
        new XElement("Quiet", "true"),
        batch.Select(k => new XElement("Object", new XElement("Key", k)))).ToString(SaveOptions.DisableFormatting);
      using var res = await SendSignedAsync(
        HttpMethod.Post,
        null,
        new Dictionary<string, string> { ["delete"] = "" },
        Encoding.UTF8.GetBytes(xml),
        "application/xml",
        cancel);
      if ((int)res.StatusCode >= 400)
        throw new InvalidOperationException($"S3 DeleteObjects failed ({(int)res.StatusCode}): {await res.Content.ReadAsStringAsync(cancel)}");
    }
  }

  public Task<string> PresignPutAsync(string key, int expiresInSeconds, CancellationToken cancel = default)
  {
    cancel.ThrowIfCancellationRequested();
    return Task.FromResult(Presign("PUT", key, expiresInSeconds));
  }

  public Task<string> PresignGetAsync(string key, int expiresInSeconds, CancellationToken cancel = default)
  {
    cancel.ThrowIfCancellationRequested();
    return Task.FromResult(Presign("GET", key, expiresInSeconds));
  }
}

public sealed class FlyioCodeSandboxProvider :
  ICodeSandboxProvider,
  ITemplateSandboxProvider,
  IFindableSandboxProvider,
  IEgressVerifiableSandboxProvider,
  IActivatableSandboxProvider,
  IAgentSandboxProvider
{
  public const string DefaultImage = "registry.fly.io/molecule-sandbox:latest";
  public const string DefaultRegion = "iad";
  public const string DefaultAppPrefix = "mol-sandbox";
  public const string DefaultMetadataPrefix = "molecule-sandbox";
  public const int DefaultPreviewPort = 5173;
  public const string WorkspacePath = "/workspace";
  public const int DefaultVolumeGB = 10;
  public const string FlycastSuffix = ".flycast";
  public const string PrivateRoutesMetadataSuffix = "privateRoutes";
  public const string DefaultPrivateIpType = "private_v6";
  public const string DefaultEgressPolicyName = "molecule-sandbox-egress";
  public const int EgressProbeExitReached = 9;
  public const int EgressProbeExitBlocked = 0;
  public const string DefaultEgressProbeTargets = "1.1.1.1:443,[2606:4700:4700::1111]:443";
  public const int FlyExecMaxTimeoutSeconds = 60;
  public const int DirectExecBudgetSeconds = 55;
  public const int LaunchWaitSeconds = 20;
  public const int MaxCapturedOutputBytes = 5 * 1024 * 1024;
  public const int FlyExecMaxArgBytes = 15_000;
  public const int IndeterminateExitCode = -1;
  public const long MaxTemplateArchiveBytes = 5L * 1024 * 1024 * 1024;
  public const int DefaultTemplateTransferTimeoutMs = 900_000;
  public const int DefaultTemplatePresignExpirySeconds = 3600;
  public const int LeaseGraceMs = 120_000;
  public const int ExitArchiveTooLarge = 90;
  public const int ExitSetuidSurvived = 91;
  public const int ExitTarFailed = 92;
  public const string TarChangedMarker = "MOL_TAR_FILES_CHANGED";

  private const int ControlExecTimeoutSeconds = 30;
  private const string LaunchDoneMarker = "mol-exec-done";
  private const int DefaultExecTimeoutMs = 600_000;
  private const int CollectChunkBytes = 128 * 1024;
  private const int MinCollectChunkBytes = 16 * 1024;
  private const int CollectAttempts = 4;
  private const int ScriptSpillChunkBase64 = 12_000;
  private const string FlyExecRejection = "Rejection([";
  private const string ExecWorkDir = "/tmp/.mol-exec";
  private const int WriteChunkBase64 = 12_000;
  private const int ImportWriteChunkBase64 = 12_000;
  private const int FileOpTimeoutMs = 30_000;
  private const int MaxWaitSeconds = 60;
  private const int DefaultStartTimeoutSeconds = 180;
  private const int ProbeMemoryMB = 256;
  private const int ProbeLifetimeSeconds = 300;
  private const int DefaultProbeTimeoutMs = 3_000;
  private const int ProbeExecHeadroomSeconds = 10;
  private const int ImportExtractTimeoutMs = 55_000;
  private const int ImportNotStartedExit = 75;
  private const string ImportExtractingMarker = "mol-import-extracting";
  private const int ImportPresignExpirySeconds = 3600;
  private const int MachineCreateAttempts = 6;
  private const int CreateReconcileAttempts = 3;
  private const int ListPageSize = 200;
  private const int ListMaxPages = 50;
  private const int ExecPreconditionAttempts = 4;
  private const int ExecPreconditionBudgetMs = 60_000;
  private const int DnsPort = 53;
  private const int ManifestSchema = 1;
  private const string ManifestObject = "manifest.json";
  private const string ArchiveObject = "archive.tar.gz";
  private const string LeasesSegment = "leases";

  private static readonly int[] MachineCreateRetryStatuses = [400, 404, 412];
  private static readonly int[] ExecPreconditionBackoffMs = [1_000, 3_000, 7_000];
  private static readonly string[] ActiveMachineStates = ["creating", "starting", "started", "restarting", "updating", "replacing", "migrated"];

  private static readonly Regex EnvNamePattern = new(@"^[A-Za-z_][A-Za-z0-9_]*$", RegexOptions.CultureInvariant);
  private static readonly Regex AppNamePattern = new(@"^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$", RegexOptions.CultureInvariant);
  private static readonly Regex ValidTemplateIdPattern = new(@"^[A-Za-z0-9_][A-Za-z0-9._-]{0,110}$", RegexOptions.CultureInvariant);
  private static readonly Regex CapturePathBadChars = new(@"[\0\n\r*?[\]]", RegexOptions.CultureInvariant);
  private static readonly Regex Ipv4LiteralPattern = new(@"^\d{1,3}(\.\d{1,3}){3}$", RegexOptions.CultureInvariant);
  private static readonly Regex Ipv6BracketedPattern = new(@"^\[[0-9a-fA-F:]+\]$", RegexOptions.CultureInvariant);
  private static readonly Regex ExecBodyDroppedConnection = new(@"exec request failed", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  private static readonly Regex ExecBodyMachineNotRunning = new(@"machine not running", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  private static readonly Regex LaunchDoneRegex = new($@"^{LaunchDoneMarker} (\S+) (\d+) (\d+)$", RegexOptions.Multiline | RegexOptions.CultureInvariant);
  private static readonly Regex ImportLimitRegex = new(@"^mol-import-limit (compressed|tar|members) (over|\d+) (\d+)$", RegexOptions.Multiline | RegexOptions.CultureInvariant);

  private readonly FlyioCodeSandboxConfig config;
  private readonly FlyApiClient client;
  private readonly string metadataPrefix;
  private readonly Func<string, string?> env;
  private readonly ILogSink? logger;
  private readonly ITranslator? translator;
  private readonly TimeProvider clock;
  private readonly HttpClient transferHttp;
  private readonly int detachedPollIntervalMs;

  private bool warnedNoFileWatch;
  private bool templateStoreResolved;
  private IFlyObjectStore? templateStoreCache;

  public bool SupportsRegionalEgressReconciliation => true;
  public string Name => "flyio";
  public ProductionHostingCapabilities HostingCapabilities { get; } = new(LongLived: true, Routable: true);
  public string DefaultIdleAction { get; }

  public FlyioCodeSandboxProvider(
    FlyioCodeSandboxConfig? config = null,
    FlyApiClient? client = null,
    IFlyObjectStore? store = null,
    bool storeExplicitlyProvided = false,
    HttpClient? httpClient = null,
    IConfiguration? configuration = null,
    Func<string, string?>? env = null,
    ILogSink? logger = null,
    ITranslator? translator = null,
    TimeProvider? clock = null)
  {
    this.config = config ?? new FlyioCodeSandboxConfig();
    this.env = CodeSandboxSupport.EnvLookup(configuration, env);
    this.logger = logger;
    this.translator = translator;
    this.clock = clock ?? TimeProvider.System;
    DefaultIdleAction = this.config.Autostop ?? "off";
    metadataPrefix = this.config.MetadataPrefix ?? DefaultMetadataPrefix;
    detachedPollIntervalMs = this.config.DetachedPollIntervalMs ?? 2_000;
    transferHttp = httpClient ?? new HttpClient();

    if (storeExplicitlyProvided || store is not null)
    {
      templateStoreResolved = true;
      templateStoreCache = store;
    }

    this.client = client ?? new FlyApiClient(
      token: () => this.config.ApiToken ?? this.env("FLY_API_TOKEN") ?? this.env("FLY_ACCESS_TOKEN"),
      baseUrl: FlyApiClient.NormalizeApiUrl(this.config.ApiUrl ?? this.env("FLY_API_HOSTNAME"), this.translator),
      timeoutMs: this.config.RequestTimeoutMs,
      httpClient: httpClient,
      env: this.env,
      logger: this.logger,
      translator: this.translator);
  }

  // -------------------------------------------------------------------------
  // Pure helpers (ids.ts, utilities.ts, flycast.ts, egress.ts, exec.ts, templates.ts)
  // -------------------------------------------------------------------------

  public static string ToSandboxId(string app, string machineId) => $"{app}:{machineId}";

  public static (string App, string MachineId) ParseSandboxId(string id, ITranslator? translator = null)
  {
    var idx = id.IndexOf(':');
    if (idx <= 0 || idx == id.Length - 1)
    {
      throw new ArgumentException(CodeSandboxSupport.Translate(
        translator,
        "codeSandbox.flyio.error.badSandboxId",
        new Dictionary<string, string> { ["id"] = id },
        "Invalid Fly sandbox id \"{{id}}\" — expected \"<app>:<machineId>\". Fly Machine ids are only unique within an app, so a bare Machine id cannot be addressed."));
    }
    return (id[..idx], id[(idx + 1)..]);
  }

  private static string SanitizeAppNamePart(string value)
  {
    var lower = value.ToLowerInvariant();
    var replaced = Regex.Replace(lower, @"[^a-z0-9-]+", "-");
    var collapsed = Regex.Replace(replaced, @"-+", "-");
    return collapsed.Trim('-');
  }

  public static (string Prefix, string HashedPrefix, string[] SearchPrefixes) AppNameNamespace(string prefix)
  {
    var safePrefix = SanitizeAppNamePart(prefix);
    if (string.IsNullOrEmpty(safePrefix)) safePrefix = "mol-sandbox";
    var hashedPrefix = (safePrefix.Length > 42 ? safePrefix[..42] : safePrefix).TrimEnd('-');
    var searchPrefixes = new HashSet<string>(StringComparer.Ordinal) { $"{safePrefix}-", $"{hashedPrefix}-" };
    return (safePrefix, hashedPrefix, [.. searchPrefixes]);
  }

  public static string AppNameForProject(string prefix, string projectId, ITranslator? translator = null)
  {
    var ns = AppNameNamespace(prefix);
    var safeProject = SanitizeAppNamePart(projectId);
    if (string.IsNullOrEmpty(safeProject))
    {
      throw new ArgumentException(CodeSandboxSupport.Translate(
        translator,
        "codeSandbox.flyio.error.badProjectId",
        new Dictionary<string, string> { ["projectId"] = projectId },
        "Cannot derive a Fly app name from projectId \"{{projectId}}\" — no DNS-safe characters."));
    }
    var readable = $"{ns.Prefix}-{safeProject}";
    if (readable.Length <= 63) return readable;
    var digest = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes($"{prefix}\0{projectId}"))).ToLowerInvariant()[..20];
    return $"{ns.HashedPrefix}-{digest}";
  }

  public string AppNameForProject(string projectId) => AppNameForProject(AppPrefix(), projectId, translator);

  public static string MapMachineState(string? state) => state switch
  {
    "started" => "running",
    "suspended" or "suspending" => "sleeping",
    "creating" or "starting" or "restarting" or "updating" or "replacing" or "migrated" => "creating",
    _ => "stopped"
  };

  public static bool IsFailedState(string? state) =>
    state is "failed" or "launch_failed";

  public static string[] RenderEnvExports(IReadOnlyDictionary<string, string>? envMap, ITranslator? translator = null)
  {
    if (envMap is null || envMap.Count == 0) return [];
    var lines = new List<string>(envMap.Count);
    foreach (var (name, value) in envMap)
    {
      if (!EnvNamePattern.IsMatch(name))
      {
        throw new ArgumentException(CodeSandboxSupport.Translate(
          translator,
          "codeSandbox.flyio.error.badEnvName",
          new Dictionary<string, string> { ["name"] = name },
          "Invalid environment variable name \"{{name}}\" — must match [A-Za-z_][A-Za-z0-9_]*."));
      }
      lines.Add($"export {name}={CodeSandboxSupport.ShellQuote(value)}");
    }
    return [.. lines];
  }

  public static string FlycastHost(string app) => $"{app}{FlycastSuffix}";

  public static FlyPrivateService[]? ParsePrivateServices(string? raw, ITranslator? translator = null)
  {
    var entries = (raw ?? "").Split(',').Select(s => s.Trim()).Where(s => s.Length > 0).ToArray();
    if (entries.Length == 0) return null;
    var services = new List<FlyPrivateService>();
    foreach (var entry in entries)
    {
      var index = entry.LastIndexOf(':');
      var app = index > 0 ? entry[..index] : "";
      var port = 0;
      var portOk = index > 0 && int.TryParse(entry[(index + 1)..], NumberStyles.None, CultureInfo.InvariantCulture, out port);
      if (!AppNamePattern.IsMatch(app) || app.Length > 63 || !portOk || port < 1 || port > 65535)
      {
        throw new ArgumentException(CodeSandboxSupport.Translate(
          translator,
          "codeSandbox.flyio.error.badPrivateService",
          new Dictionary<string, string> { ["entry"] = entry },
          "Invalid Fly private service \"{{entry}}\" — expected \"<fly-app>:<port>\", e.g. \"molecule-pg-tenant:5432\". The app is the Fly app a Flycast address is allocated on; the port is the one a sandbox dials it at."));
      }
      if (!services.Any(s => s.App == app && s.Port == port))
        services.Add(new FlyPrivateService(app, port));
    }
    return [.. services];
  }

  public static IReadOnlyList<FlyNetworkPolicyPort>? MergeEgressPorts(
    IReadOnlyList<FlyNetworkPolicyPort>? ports,
    IReadOnlyList<FlyPrivateService>? services)
  {
    if (ports is null) return null;
    if (services is null || services.Count == 0) return ports;
    var merged = new List<FlyNetworkPolicyPort>(ports);
    foreach (var svc in services)
    {
      if (!merged.Any(p => p.Protocol == "tcp" && p.Port == svc.Port))
        merged.Add(new FlyNetworkPolicyPort("tcp", svc.Port));
    }
    return merged;
  }

  public static string EncodePrivateRoutes(IReadOnlyDictionary<string, string> routes) =>
    string.Join(",", routes.Select(kv => $"{kv.Key}={kv.Value}"));

  public static Dictionary<string, string> DecodePrivateRoutes(string? raw)
  {
    var routes = new Dictionary<string, string>(StringComparer.Ordinal);
    foreach (var entry in (raw ?? "").Split(','))
    {
      var idx = entry.IndexOf('=');
      if (idx <= 0) continue;
      var app = entry[..idx].Trim();
      var ip = entry[(idx + 1)..].Trim();
      if (!string.IsNullOrEmpty(app) && !string.IsNullOrEmpty(ip)) routes[app] = ip;
    }
    return routes;
  }

  public static void AssertPrivateRoutesForEnv(
    IReadOnlyDictionary<string, string>? envMap,
    IReadOnlyList<FlyPrivateService>? services,
    ITranslator? translator = null)
  {
    if (envMap is null) return;
    var declared = services ?? [];
    foreach (var (key, value) in envMap)
    {
      if (string.IsNullOrEmpty(value) || !value.Contains(FlycastSuffix, StringComparison.OrdinalIgnoreCase)) continue;
      if (!Uri.TryCreate(value, UriKind.Absolute, out var uri)) continue;
      var host = uri.Host.ToLowerInvariant();
      if (!host.EndsWith(FlycastSuffix, StringComparison.Ordinal)) continue;
      var app = host[..^FlycastSuffix.Length];
      if (string.IsNullOrEmpty(app)) continue;
      int? explicitPort = uri.IsDefaultPort ? ParseExplicitPort(value) : uri.Port;

      var forApp = declared.Where(s => s.App == app).ToArray();
      if (forApp.Length == 0)
      {
        throw new InvalidOperationException(CodeSandboxSupport.Translate(
          translator,
          "codeSandbox.flyio.error.undeclaredPrivateRoute",
          new Dictionary<string, string> { ["key"] = key, ["app"] = app, ["host"] = FlycastHost(app) },
          "{{key}} points at \"{{host}}\", but \"{{app}}\" is not a declared Fly private service, so no Flycast address is allocated into this project's 6PN and the name will not resolve inside the sandbox. Add \"{{app}}:<port>\" to FLY_SANDBOX_PRIVATE_SERVICES (or config.privateServices)."));
      }
      if (explicitPort.HasValue && !forApp.Any(s => s.Port == explicitPort.Value))
      {
        throw new InvalidOperationException(CodeSandboxSupport.Translate(
          translator,
          "codeSandbox.flyio.error.privateRoutePortMismatch",
          new Dictionary<string, string>
          {
            ["key"] = key,
            ["app"] = app,
            ["port"] = explicitPort.Value.ToString(CultureInfo.InvariantCulture),
            ["host"] = FlycastHost(app),
            ["declaredPorts"] = string.Join(", ", forApp.Select(s => s.Port.ToString(CultureInfo.InvariantCulture)))
          },
          "{{key}} dials \"{{host}}\" on port {{port}}, but the declared Fly private service for \"{{app}}\" is on port {{declaredPorts}}. The sandbox egress policy allows the declared port, so the connection would be dropped. Make the two match."));
      }
    }
  }

  private static int? ParseExplicitPort(string url)
  {
    var schemeEnd = url.IndexOf("://", StringComparison.Ordinal);
    if (schemeEnd < 0) return null;
    var authorityStart = schemeEnd + 3;
    var pathStart = url.IndexOfAny(['/', '?', '#'], authorityStart);
    var authority = pathStart >= 0 ? url[authorityStart..pathStart] : url[authorityStart..];
    var at = authority.LastIndexOf('@');
    if (at >= 0) authority = authority[(at + 1)..];
    var colon = authority.LastIndexOf(':');
    if (colon <= 0) return null;
    return int.TryParse(authority[(colon + 1)..], NumberStyles.None, CultureInfo.InvariantCulture, out var p) ? p : null;
  }

  public static string FormatEgressProbeTarget(FlyEgressProbeTarget target)
  {
    var host = target.Host.Contains(':', StringComparison.Ordinal) ? $"[{target.Host}]" : target.Host;
    return $"{host}:{target.Port}";
  }

  public static FlyEgressProbeTarget[] ParseEgressProbeTargets(string? raw) =>
    ParseEgressProbeTargets((raw ?? "").Split(','));

  public static FlyEgressProbeTarget[] ParseEgressProbeTargets(IEnumerable<string>? entries)
  {
    if (entries is null) return [];
    var targets = new List<FlyEgressProbeTarget>();
    foreach (var entry in entries)
    {
      var trimmed = entry.Trim();
      var idx = trimmed.LastIndexOf(':');
      if (idx <= 0) continue;
      var host = trimmed[..idx];
      if (!int.TryParse(trimmed[(idx + 1)..], NumberStyles.None, CultureInfo.InvariantCulture, out var port) || port < 1 || port > 65535)
        continue;
      if (Ipv4LiteralPattern.IsMatch(host)) targets.Add(new FlyEgressProbeTarget(host, port));
      else if (Ipv6BracketedPattern.IsMatch(host)) targets.Add(new FlyEgressProbeTarget(host[1..^1], port));
    }
    return [.. targets];
  }

  public static FlyNetworkPolicyPort[]? ParseEgressAllowedPorts(string? raw)
  {
    var entries = (raw ?? "").Split(',').Select(e => e.Trim()).Where(e => e.Length > 0).ToArray();
    if (entries.Length == 0) return null;
    var ports = new List<FlyNetworkPolicyPort>();
    foreach (var entry in entries)
    {
      string left, right;
      var colon = entry.IndexOf(':');
      if (colon >= 0)
      {
        left = entry[..colon];
        right = entry[(colon + 1)..];
      }
      else
      {
        left = "tcp";
        right = entry;
      }
      var protocol = left.ToLowerInvariant();
      if ((protocol is not ("tcp" or "udp")) ||
          !int.TryParse(right, NumberStyles.None, CultureInfo.InvariantCulture, out var port) ||
          port < 1 || port > 65535)
      {
        throw new ArgumentException($"Invalid Fly egress port \"{entry}\" — expected \"tcp:443\", \"udp:53\" or a bare port number.");
      }
      ports.Add(new FlyNetworkPolicyPort(protocol, port));
    }
    return [.. ports];
  }

  public static string BuildEgressProbeCommand(IReadOnlyList<FlyEgressProbeTarget> targets, int timeoutMs)
  {
    var arr = new JsonArray();
    foreach (var t in targets) arr.Add(new JsonObject { ["host"] = t.Host, ["port"] = t.Port });
    var script =
      $"const net=require('net');const ts={arr.ToJsonString(CodeSandboxSupport.CompactJson)};" +
      "if(!ts.length)process.exit(1);" +
      "let open=0,left=ts.length;" +
      $"const done=()=>{{if(--left===0)process.exit(open>0?{EgressProbeExitReached}:{EgressProbeExitBlocked})}};" +
      "for(const t of ts){const s=net.connect({host:t.host,port:t.port});" +
      $"s.setTimeout({timeoutMs});" +
      "s.on('connect',()=>{open++;s.destroy();done()});" +
      "s.on('timeout',()=>{s.destroy();done()});" +
      "s.on('error',()=>done())}";
    return $"node -e {CodeSandboxSupport.ShellQuote(script)}";
  }

  private static string FormatPorts(IEnumerable<FlyNetworkPolicyPort> ports) =>
    string.Join(", ", ports.Select(p => $"{p.Protocol}/{p.Port}"));

  public static string DescribePublicReach(IReadOnlyList<FlyNetworkPolicyPort>? policyPorts)
  {
    var reachable = (policyPorts ?? []).Where(p => p.Protocol != "udp" || p.Port != DnsPort).ToArray();
    if (reachable.Length == 0) return "";
    return
      "Every allowed port is open to EVERY host, not only to the private service it exists for — " +
      "a Fly network policy matches protocol and port with no destination field of any kind — so " +
      $"code in this app can still reach an arbitrary public host on {FormatPorts(reachable)}. " +
      "Route what must be filtered by host through an egress proxy on one of those ports.";
  }

  public static FlyNetworkPolicyPort[] UnexpectedPolicyPorts(
    IReadOnlyList<FlyNetworkPolicyPort>? applied,
    IReadOnlyList<FlyNetworkPolicyPort>? intended)
  {
    if (applied is null) return [];
    var wanted = intended ?? [];
    return applied.Where(p => !wanted.Any(w => w.Protocol == p.Protocol && w.Port == p.Port)).ToArray();
  }

  public static EgressVerdict VerdictForProbeExit(int exitCode, FlyEgressProbeContext context)
  {
    var targets = string.Join(", ", context.Targets.Select(FormatEgressProbeTarget));
    var policy = context.PolicyPorts is null
      ? "no Fly network policy applied by this provider"
      : $"a Fly network policy allowing egress on {FormatPorts(context.PolicyPorts)}";
    var reach = DescribePublicReach(context.AppliedPolicyPorts ?? context.PolicyPorts);

    var unexpected = UnexpectedPolicyPorts(context.AppliedPolicyPorts, context.PolicyPorts);
    if (unexpected.Length > 0)
    {
      return new EgressVerdict(
        State: "open",
        Detail: (
          $"The Fly network policy in force on app \"{context.App}\" allows " +
          $"{FormatPorts(unexpected)}, which this provider never configured (it applies " +
          $"{policy}). {DescribePublicReach(context.AppliedPolicyPorts)}").Trim(),
        Remediation:
          "Something outside this provider widened the policy. Inspect it with " +
          $"`GET /v1/apps/{context.App}/network_policies`, remove the rule that does not belong, " +
          "and restart the Machines — Fly applies a policy at boot, so an already-running Machine " +
          "keeps the wider one until it is recreated.");
    }

    if (exitCode == EgressProbeExitReached)
    {
      return new EgressVerdict(
        State: "open",
        Detail:
          $"A Machine in Fly app \"{context.App}\" ({policy}) opened a raw TCP connection to " +
          $"{targets} — sandbox egress is NOT filtered.",
        Remediation: context.PolicyPorts is not null
          ? "The policy that is in force still permits the probe\u2019s ports. A Fly network policy " +
            "matches protocol and port ONLY — it has no host or CIDR matching — so it cannot be a " +
            "host allowlist. Allow only the port of an egress proxy you control and route sandbox " +
            "traffic through it. See https://fly.io/docs/machines/guides-examples/network-policies/."
          : "Set config.egressAllowedPorts (or FLY_SANDBOX_EGRESS_ALLOWED_PORTS, e.g. " +
            "\"tcp:3128,udp:53\") so this provider applies a Fly network policy to every sandbox app. " +
            "Fly drops everything else in that direction once one egress rule exists. See " +
            "https://fly.io/docs/machines/guides-examples/network-policies/.");
    }

    if (exitCode == EgressProbeExitBlocked)
    {
      return new EgressVerdict(
        State: "filtered",
        Detail:
          $"Raw TCP connects to {targets} from a Machine in Fly app \"{context.App}\" " +
          $"({policy}) were refused or timed out.{(string.IsNullOrEmpty(reach) ? "" : " " + reach)}");
    }

    return new EgressVerdict(
      State: "inconclusive",
      Detail:
        $"The egress probe in Fly app \"{context.App}\" exited {exitCode}, which is neither " +
        $"{EgressProbeExitBlocked} (every attempt blocked) nor {EgressProbeExitReached} " +
        "(a target was reached) — it did not complete its connection attempts, so nothing was " +
        "observed about egress.",
      Remediation:
        "Check that the probe image can run `node -e` (override it with config.egressProbeImage), " +
        "and that the Fly API token may create Machines in the probe app.");
  }

  private static JsonObject? FindPolicyEntry(JsonNode? response, string name)
  {
    JsonArray? list = response as JsonArray;
    if (list is null && response is JsonObject obj)
    {
      list = obj["policies"] as JsonArray ?? obj["network_policies"] as JsonArray ?? obj["data"] as JsonArray;
    }
    if (list is null) return null;
    foreach (var item in list)
    {
      if (item is JsonObject entry && CodeSandboxSupport.ReadJsonString(entry["name"]) == name)
        return entry;
    }
    return null;
  }

  public static string? ExtractPolicyId(JsonNode? response, string name)
  {
    var id = CodeSandboxSupport.ReadJsonString(FindPolicyEntry(response, name)?["id"]);
    return string.IsNullOrEmpty(id) ? null : id;
  }

  public static FlyNetworkPolicyPort[]? ExtractPolicyPorts(JsonNode? response, string name)
  {
    var entry = FindPolicyEntry(response, name);
    if (entry?["rules"] is not JsonArray rules) return null;
    var ports = new List<FlyNetworkPolicyPort>();
    foreach (var r in rules)
    {
      if (r is not JsonObject rule || CodeSandboxSupport.ReadJsonString(rule["direction"]) != "egress") continue;
      if (rule["ports"] is not JsonArray pArr) continue;
      foreach (var p in pArr)
      {
        if (p is not JsonObject po) continue;
        var proto = CodeSandboxSupport.ReadJsonString(po["protocol"]);
        var val = CodeSandboxSupport.ReadJsonInt32(po["port"]);
        if (proto is not ("tcp" or "udp") || !val.HasValue) continue;
        if (!ports.Any(seen => seen.Protocol == proto && seen.Port == val.Value))
          ports.Add(new FlyNetworkPolicyPort(proto, val.Value));
      }
    }
    return [.. ports];
  }

  public static bool IsMachineWarmingUp(string? state) =>
    state is "started" or "starting" or "replacing";

  public static bool IsTransientExecPrecondition(Exception error, string? machineState = null)
  {
    if (error is not FlyApiError { Status: 412 } apiErr) return false;
    if (ExecBodyDroppedConnection.IsMatch(apiErr.Body)) return true;
    return ExecBodyMachineNotRunning.IsMatch(apiErr.Body) && IsMachineWarmingUp(machineState);
  }

  public static SandboxExecResult ToExecResult(FlySandboxExecResponse response)
  {
    var stdout = response.Stdout ?? "";
    var stderr = response.Stderr ?? "";
    if (stderr.Contains(FlyExecRejection, StringComparison.Ordinal) || stdout.Contains(FlyExecRejection, StringComparison.Ordinal))
      return new SandboxExecResult(stdout, stderr, IndeterminateExitCode);
    var exitCode = response.ExitCode ?? (response.ExitSignal is > 0 ? 128 + response.ExitSignal.Value : IndeterminateExitCode);
    return new SandboxExecResult(stdout, stderr, exitCode);
  }

  public static string BuildScript(string command, SandboxExecOptions? opts, string defaultCwd, ITranslator? translator = null)
  {
    var cwd = opts?.Cwd ?? defaultCwd;
    var lines = new List<string> { $"cd {CodeSandboxSupport.ShellQuote(cwd)} || exit 127" };
    lines.AddRange(RenderEnvExports(opts?.Env, translator));
    lines.Add(command);
    return string.Join('\n', lines);
  }

  // -------------------------------------------------------------------------
  // Template helpers
  // -------------------------------------------------------------------------

  public static void AssertTemplateId(string templateId, ITranslator? translator = null)
  {
    if (!ValidTemplateIdPattern.IsMatch(templateId))
    {
      var preview = templateId.Length > 32 ? templateId[..32] : templateId;
      throw new ArgumentException(CodeSandboxSupport.Translate(
        translator,
        "codeSandbox.flyio.error.badTemplateId",
        new Dictionary<string, string>
        {
          ["templateId"] = preview,
          ["pattern"] = "/^[A-Za-z0-9_][A-Za-z0-9._-]{0,110}$/"
        },
        "Invalid template id \"{{templateId}}\": must match {{pattern}} so it can be used verbatim as an object-storage key segment. Ids are rejected rather than sanitized, because sanitizing would let two distinct ids collide onto one template."));
    }
  }

  public static void AssertCapturePath(string path, ITranslator? translator = null)
  {
    if (!path.StartsWith('/') || path.Contains("..", StringComparison.Ordinal) || CapturePathBadChars.IsMatch(path))
    {
      var preview = path.Length > 64 ? path[..64] : path;
      throw new ArgumentException(CodeSandboxSupport.Translate(
        translator,
        "codeSandbox.flyio.error.badCapturePath",
        new Dictionary<string, string> { ["path"] = preview },
        "Invalid capture path \"{{path}}\": must be an absolute path with no \"..\" segment and no glob characters."));
    }
  }

  public static string ArchiveMember(string path) => path.Trim('/');
  public static string ManifestKey(IFlyObjectStore store, string templateId) => $"{store.Prefix}/{templateId}/{ManifestObject}";
  public static string ArchiveKey(IFlyObjectStore store, string templateId) => $"{store.Prefix}/{templateId}/{ArchiveObject}";
  public static string LeaseKey(IFlyObjectStore store, string templateId, string leaseId) => $"{store.Prefix}/{templateId}/{LeasesSegment}/{leaseId}";
  public static string TemplateRef(IFlyObjectStore store, string templateId) => $"s3://{store.Bucket}/{ArchiveKey(store, templateId)}";

  public static bool HasLiveLease(IEnumerable<FlyStoredObject> leases, long ttlMs, long nowMs)
  {
    foreach (var lease in leases)
    {
      if (string.IsNullOrEmpty(lease.LastModified)) return true;
      if (!DateTimeOffset.TryParse(lease.LastModified, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out var dt))
        return true;
      if (nowMs - dt.ToUnixTimeMilliseconds() < ttlMs) return true;
    }
    return false;
  }

  public static string BuildCaptureCommand(IReadOnlyList<string> paths, string url, long maxBytes)
  {
    var members = string.Join(" ", paths.Select(p => CodeSandboxSupport.ShellQuote(ArchiveMember(p))));
    return string.Join('\n',
    [
      "set -e",
      "archive=$(mktemp /tmp/mol-template-capture-XXXXXX.tar.gz)",
      $"tar -C / --numeric-owner --owner=0 --group=0 --mode='a-s' --exclude='node_modules' -czf \"$archive\" {members} || tar_rc=$?",
      $"if [ \"${{tar_rc:-0}}\" -eq 1 ]; then echo {CodeSandboxSupport.ShellQuote(TarChangedMarker)} >&2; fi",
      $"if [ \"${{tar_rc:-0}}\" -gt 1 ]; then rm -f \"$archive\"; exit {ExitTarFailed}; fi",
      "bytes=$(wc -c < \"$archive\")",
      $"if [ \"$bytes\" -gt {maxBytes} ]; then rm -f \"$archive\"; echo \"archive is $bytes bytes, over the {maxBytes} byte limit\" >&2; exit {ExitArchiveTooLarge}; fi",
      $"curl --fail-with-body -sS --retry 3 --retry-connrefused --upload-file \"$archive\" {CodeSandboxSupport.ShellQuote(url)}",
      "rm -f \"$archive\"",
      "printf %s \"$bytes\""
    ]);
  }

  public static string BuildRestoreCommand(IReadOnlyList<string> paths, string url)
  {
    var members = string.Join(" ", paths.Select(p => CodeSandboxSupport.ShellQuote(ArchiveMember(p))));
    var roots = string.Join(" ", paths.Select(CodeSandboxSupport.ShellQuote));
    return string.Join('\n',
    [
      "set -e",
      "umask 022",
      "archive=$(mktemp /tmp/mol-template-restore-XXXXXX.tar.gz)",
      $"curl --fail-with-body -sS --retry 3 --retry-connrefused -o \"$archive\" {CodeSandboxSupport.ShellQuote(url)}",
      $"tar -C / --no-same-owner --no-same-permissions -xzf \"$archive\" {members}",
      "rm -f \"$archive\"",
      $"find {roots} -xdev -type f -perm /6000 -exec chmod a-s {{}} + 2>/dev/null || true",
      $"leftover=$(find {roots} -xdev -type f -perm /6000 -print 2>/dev/null | head -n 1 || true)",
      $"if [ -n \"$leftover\" ]; then echo \"setuid/setgid survived restore: $leftover\" >&2; exit {ExitSetuidSurvived}; fi"
    ]);
  }

  // -------------------------------------------------------------------------
  // Config resolution & JSON parsing
  // -------------------------------------------------------------------------

  private string OrgSlug() => config.OrgSlug ?? env("FLY_ORG_SLUG") ?? "personal";
  private string Region(string? createRegion = null) => createRegion ?? config.Region ?? DefaultRegion;
  private bool AppPerProject() => config.AppPerProject ?? (env("FLY_SANDBOX_APP_PER_PROJECT") != "false");
  private string AppPrefix() => config.AppPrefix ?? env("FLY_SANDBOX_APP_PREFIX") ?? DefaultAppPrefix;

  private string ResolveApp(string projectId)
  {
    if (AppPerProject()) return AppNameForProject(AppPrefix(), projectId, translator);
    var shared = config.AppName ?? env("FLY_SANDBOX_APP");
    if (env("NODE_ENV") == "production")
    {
      throw new InvalidOperationException(
        "Shared-app mode is forbidden in production (via FLY_SANDBOX_APP_PER_PROJECT=false or " +
        "config.appPerProject=false): every Machine in one Fly app shares a 6PN private " +
        "network, so one tenant's sandbox can reach another tenant's dev-server ports by " +
        "private IPv6. Use the default per-project apps, each on its own custom 6PN.");
    }
    if (string.IsNullOrEmpty(shared))
    {
      throw new InvalidOperationException(CodeSandboxSupport.Translate(
        translator,
        "codeSandbox.flyio.error.noAppName",
        null,
        "Shared-app mode needs an app name — set FLY_SANDBOX_APP or config.appName, or leave config.appPerProject at its default (true)."));
    }
    logger?.Warn(
      "Fly sandboxes are running in shared-app mode — every tenant shares one 6PN private " +
      "network and can reach every other tenant sandbox by private IPv6. Use per-project apps.",
      new { app = shared });
    return shared;
  }

  private string? NetworkFor(string app) => AppPerProject() ? (config.Network ?? app) : null;

  private IReadOnlyList<FlyPrivateService>? PrivateServices(string? createRegion = null)
  {
    if (!AppPerProject()) return null;
    var fallback = config.PrivateServices ?? ParsePrivateServices(env("FLY_SANDBOX_PRIVATE_SERVICES"), translator);
    if (string.IsNullOrEmpty(createRegion) || createRegion == DefaultRegion) return fallback;
    var suffix = createRegion.Replace('-', '_').ToUpperInvariant();
    var variable = $"FLY_SANDBOX_PRIVATE_SERVICES_{suffix}";
    IReadOnlyList<FlyPrivateService>? regional = null;
    if (config.PrivateServicesByRegion is not null && config.PrivateServicesByRegion.TryGetValue(createRegion, out var configuredRegional))
      regional = configuredRegional;
    else
      regional = ParsePrivateServices(env(variable), translator);

    if (regional is null && fallback is { Count: > 0 })
    {
      throw new InvalidOperationException(
        $"No Fly private services are configured for create region \"{createRegion}\"; " +
        $"set {variable} (or config.privateServicesByRegion.{createRegion}). " +
        "Refusing to reuse another region's tenant route.");
    }
    return regional ?? fallback;
  }

  private IReadOnlyList<FlyNetworkPolicyPort>? ConfiguredEgressPorts()
  {
    if (config.EgressAllowedPorts is not null)
    {
      if (config.EgressAllowedPorts.Count == 0)
      {
        throw new InvalidOperationException(CodeSandboxSupport.Translate(
          translator,
          "codeSandbox.flyio.error.emptyEgressPorts",
          null,
          "config.egressAllowedPorts is empty. Fly derives its deny-all default from an existing allow rule and does not document a rule with no ports, so this provider refuses to send one. Omit the option for no policy, or allow at least one port."));
      }
      return config.EgressAllowedPorts;
    }
    return ParseEgressAllowedPorts(env("FLY_SANDBOX_EGRESS_ALLOWED_PORTS"));
  }

  private IReadOnlyList<FlyNetworkPolicyPort>? EgressAllowedPorts(string? createRegion = null) =>
    MergeEgressPorts(ConfiguredEgressPorts(), PrivateServices(createRegion));

  private JsonObject? PreviewServiceJson(string? action = null)
  {
    if (config.PublicService == false) return null;
    return new JsonObject
    {
      ["protocol"] = "tcp",
      ["internal_port"] = config.PreviewPort ?? DefaultPreviewPort,
      ["ports"] = new JsonArray
      {
        new JsonObject { ["port"] = 80, ["handlers"] = new JsonArray { "http" }, ["force_https"] = true },
        new JsonObject { ["port"] = 443, ["handlers"] = new JsonArray { "tls", "http" } }
      },
      ["autostart"] = true,
      ["autostop"] = action ?? DefaultIdleAction,
      ["min_machines_running"] = 0
    };
  }

  private string RenderPreviewUrl(string app, string machineId, int? port = null)
  {
    var template = config.PreviewUrlTemplate ?? "https://{app}.fly.dev";
    return template
      .Replace("{app}", app, StringComparison.Ordinal)
      .Replace("{machineId}", machineId, StringComparison.Ordinal)
      .Replace("{port}", (port ?? config.PreviewPort ?? DefaultPreviewPort).ToString(CultureInfo.InvariantCulture), StringComparison.Ordinal);
  }

  private static FlySandboxMachine? ParseMachine(JsonNode? node)
  {
    if (node is not JsonObject obj) return null;
    var id = CodeSandboxSupport.ReadJsonString(obj["id"]);
    if (string.IsNullOrEmpty(id)) return null;
    FlySandboxMachineConfig? cfg = null;
    if (obj["config"] is JsonObject cfgObj)
    {
      var mounts = new List<FlySandboxMachineMount>();
      if (cfgObj["mounts"] is JsonArray mArr)
      {
        foreach (var m in mArr)
        {
          if (m is not JsonObject mo) continue;
          mounts.Add(new FlySandboxMachineMount(
            Volume: CodeSandboxSupport.ReadJsonString(mo["volume"]),
            Name: CodeSandboxSupport.ReadJsonString(mo["name"]),
            Path: CodeSandboxSupport.ReadJsonString(mo["path"]) ?? "/workspace"));
        }
      }
      var services = new List<FlySandboxMachineService>();
      if (cfgObj["services"] is JsonArray sArr)
      {
        foreach (var s in sArr)
        {
          if (s is not JsonObject so) continue;
          var ports = new List<FlySandboxMachineServicePort>();
          if (so["ports"] is JsonArray pArr)
          {
            foreach (var p in pArr)
            {
              if (p is not JsonObject po) continue;
              var handlers = (po["handlers"] as JsonArray)?.Select(CodeSandboxSupport.ReadJsonString).Where(x => x is not null).Cast<string>().ToArray();
              ports.Add(new FlySandboxMachineServicePort(
                CodeSandboxSupport.ReadJsonInt32(po["port"]) ?? 0,
                handlers,
                CodeSandboxSupport.ReadJsonBool(po["force_https"])));
            }
          }
          services.Add(new FlySandboxMachineService(
            CodeSandboxSupport.ReadJsonString(so["protocol"]) ?? "tcp",
            CodeSandboxSupport.ReadJsonInt32(so["internal_port"]) ?? DefaultPreviewPort,
            ports,
            CodeSandboxSupport.ReadJsonBool(so["autostart"]),
            CodeSandboxSupport.ReadJsonString(so["autostop"]),
            CodeSandboxSupport.ReadJsonInt32(so["min_machines_running"])));
        }
      }
      FlySandboxMachineInit? init = null;
      if (cfgObj["init"] is JsonObject io)
      {
        init = new FlySandboxMachineInit(
          Exec: (io["exec"] as JsonArray)?.Select(CodeSandboxSupport.ReadJsonString).Where(x => x is not null).Cast<string>().ToArray(),
          Entrypoint: (io["entrypoint"] as JsonArray)?.Select(CodeSandboxSupport.ReadJsonString).Where(x => x is not null).Cast<string>().ToArray(),
          Cmd: (io["cmd"] as JsonArray)?.Select(CodeSandboxSupport.ReadJsonString).Where(x => x is not null).Cast<string>().ToArray(),
          Tty: CodeSandboxSupport.ReadJsonBool(io["tty"]));
      }
      cfg = new FlySandboxMachineConfig(
        Image: CodeSandboxSupport.ReadJsonString(cfgObj["image"]) ?? "",
        Env: CodeSandboxSupport.ReadStringMap(cfgObj["env"]),
        Metadata: CodeSandboxSupport.ReadStringMap(cfgObj["metadata"]),
        Mounts: mounts.Count > 0 ? mounts : null,
        Services: services.Count > 0 ? services : null,
        Init: init);
    }
    var events = new List<FlySandboxMachineEvent>();
    if (obj["events"] is JsonArray eArr)
    {
      foreach (var e in eArr)
      {
        if (e is not JsonObject eo) continue;
        events.Add(new FlySandboxMachineEvent(
          CodeSandboxSupport.ReadJsonString(eo["type"]),
          CodeSandboxSupport.ReadJsonString(eo["status"]),
          CodeSandboxSupport.ReadJsonInt64(eo["timestamp"])));
      }
    }
    return new FlySandboxMachine(
      Id: id,
      Name: CodeSandboxSupport.ReadJsonString(obj["name"]),
      State: CodeSandboxSupport.ReadJsonString(obj["state"]),
      Region: CodeSandboxSupport.ReadJsonString(obj["region"]),
      PrivateIp: CodeSandboxSupport.ReadJsonString(obj["private_ip"]),
      Config: cfg,
      CreatedAt: CodeSandboxSupport.ReadJsonString(obj["created_at"]),
      Events: events.Count > 0 ? events : null,
      AppName: CodeSandboxSupport.ReadJsonString(obj["app_name"]));
  }

  private static List<FlySandboxMachine> ParseMachines(JsonNode? node)
  {
    var list = new List<FlySandboxMachine>();
    if (node is JsonArray arr)
    {
      foreach (var item in arr)
        if (ParseMachine(item) is { } m) list.Add(m);
    }
    return list;
  }

  private static List<FlySandboxVolume> ParseVolumes(JsonNode? node)
  {
    var list = new List<FlySandboxVolume>();
    if (node is JsonArray arr)
    {
      foreach (var item in arr)
      {
        if (item is not JsonObject vo) continue;
        var id = CodeSandboxSupport.ReadJsonString(vo["id"]);
        var name = CodeSandboxSupport.ReadJsonString(vo["name"]);
        if (string.IsNullOrEmpty(id) || string.IsNullOrEmpty(name)) continue;
        list.Add(new FlySandboxVolume(
          Id: id,
          Name: name,
          State: CodeSandboxSupport.ReadJsonString(vo["state"]),
          SizeGb: CodeSandboxSupport.ReadJsonInt32(vo["size_gb"]),
          Region: CodeSandboxSupport.ReadJsonString(vo["region"]),
          AttachedMachineId: CodeSandboxSupport.ReadJsonString(vo["attached_machine_id"]),
          CreatedAt: CodeSandboxSupport.ReadJsonString(vo["created_at"])));
      }
    }
    return list;
  }

  private static string? FirstStartedAt(FlySandboxMachine machine)
  {
    if (machine.Events is null) return null;
    long? min = null;
    foreach (var ev in machine.Events)
    {
      if (ev.Type == "start" && ev.Timestamp.HasValue)
      {
        if (!min.HasValue || ev.Timestamp.Value < min.Value) min = ev.Timestamp.Value;
      }
    }
    return min.HasValue
      ? DateTimeOffset.FromUnixTimeMilliseconds(min.Value).UtcDateTime.ToString("yyyy-MM-ddTHH:mm:ss.fffZ", CultureInfo.InvariantCulture)
      : null;
  }

  // -------------------------------------------------------------------------
  // Object store & templates
  // -------------------------------------------------------------------------

  private IFlyObjectStore? ResolveTemplateStore()
  {
    if (!templateStoreResolved)
    {
      templateStoreResolved = true;
      var settings = S3FlyObjectStore.ResolveTemplateStorage(config, env);
      templateStoreCache = settings is not null ? new S3FlyObjectStore(settings, transferHttp, clock) : null;
      if (templateStoreCache is not null)
        logger?.Info("Fly sandbox templates are enabled", new { store = templateStoreCache.Describe });
    }
    return templateStoreCache;
  }

  private IFlyObjectStore RequireTemplateStore()
  {
    var store = ResolveTemplateStore();
    if (store is null)
    {
      throw new InvalidOperationException(CodeSandboxSupport.Translate(
        translator,
        "codeSandbox.flyio.error.noTemplateStore",
        null,
        "No template store is configured for the Fly.io sandbox provider. Fly cannot commit a running Machine to an image, so templates are tar archives in S3-compatible object storage: set templateBucket/templateAccessKeyId/templateSecretAccessKey (or BUCKET_NAME/AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY, which `fly storage create` sets) plus templateEndpoint (AWS_ENDPOINT_URL_S3) for a non-AWS endpoint such as Tigris."));
    }
    return store;
  }

  private int PresignExpirySeconds => Math.Max(60, Math.Min(config.TemplateUrlExpirySeconds ?? DefaultTemplatePresignExpirySeconds, S3FlyObjectStore.MaxPresignExpirySeconds));
  private int TransferTimeoutMs => Math.Max(1_000, config.TemplateTransferTimeoutMs ?? DefaultTemplateTransferTimeoutMs);
  private long MaxArchiveBytes => Math.Max(1L, Math.Min(config.TemplateMaxArchiveBytes ?? MaxTemplateArchiveBytes, MaxTemplateArchiveBytes));
  private long LeaseTtlMs => (long)TransferTimeoutMs + LeaseGraceMs;

  private sealed class TemplateObjectsBucket
  {
    public FlyStoredObject? Manifest;
    public FlyStoredObject? Archive;
    public List<FlyStoredObject> Leases = [];
  }

  private static Dictionary<string, TemplateObjectsBucket> GroupByTemplate(IFlyObjectStore store, IReadOnlyList<FlyStoredObject> objects)
  {
    var grouped = new Dictionary<string, TemplateObjectsBucket>(StringComparer.Ordinal);
    var prefixSlash = store.Prefix + "/";
    foreach (var obj in objects)
    {
      if (!obj.Key.StartsWith(prefixSlash, StringComparison.Ordinal)) continue;
      var rest = obj.Key[prefixSlash.Length..];
      var slash = rest.IndexOf('/');
      if (slash <= 0) continue;
      var id = rest[..slash];
      var tail = rest[(slash + 1)..];
      if (!grouped.TryGetValue(id, out var entry))
      {
        entry = new TemplateObjectsBucket();
        grouped[id] = entry;
      }
      if (tail == ManifestObject) entry.Manifest = obj;
      else if (tail == ArchiveObject) entry.Archive = obj;
      else if (tail.StartsWith(LeasesSegment + "/", StringComparison.Ordinal)) entry.Leases.Add(obj);
    }
    return grouped;
  }

  private FlyTemplateManifest? ParseManifest(string body, string templateId)
  {
    JsonObject? obj;
    try { obj = JsonNode.Parse(body) as JsonObject; }
    catch (Exception ex)
    {
      logger?.Warn("Fly sandbox template manifest is not valid JSON — treating the template as absent", new { templateId, error = ex.Message });
      return null;
    }
    if (obj is null || CodeSandboxSupport.ReadJsonInt32(obj["schema"]) != ManifestSchema || obj["capturePaths"] is not JsonArray pathsArr || pathsArr.Count == 0)
    {
      logger?.Warn("Fly sandbox template manifest is unusable — treating the template as absent", new { templateId });
      return null;
    }
    var paths = pathsArr.Select(CodeSandboxSupport.ReadJsonString).Where(x => !string.IsNullOrEmpty(x)).Cast<string>().ToArray();
    if (paths.Length == 0) return null;
    return new FlyTemplateManifest(
      Schema: ManifestSchema,
      Id: CodeSandboxSupport.ReadJsonString(obj["id"]) ?? templateId,
      CapturePaths: paths,
      CreatedAt: CodeSandboxSupport.ReadJsonString(obj["createdAt"]) ?? "",
      SizeBytes: CodeSandboxSupport.ReadJsonInt64(obj["sizeBytes"]) ?? 0,
      Label: CodeSandboxSupport.ReadJsonString(obj["label"]));
  }

  private static SandboxTemplate ToSandboxTemplate(IFlyObjectStore store, FlyTemplateManifest manifest, TemplateObjectsBucket bucket, bool inUse) =>
    new(
      Id: manifest.Id,
      Ref: TemplateRef(store, manifest.Id),
      CreatedAt: !string.IsNullOrEmpty(manifest.CreatedAt) ? manifest.CreatedAt : (bucket.Archive?.LastModified ?? ""),
      SizeBytes: bucket.Archive is not null ? bucket.Archive.Size : null,
      InUse: inUse,
      Label: manifest.Label);

  private async Task<(SandboxTemplate Template, FlyTemplateManifest Manifest)?> ReadTemplateInternalAsync(string templateId, CancellationToken cancel)
  {
    AssertTemplateId(templateId, translator);
    var store = RequireTemplateStore();
    var grouped = GroupByTemplate(store, await store.ListAsync($"{store.Prefix}/{templateId}/", cancel));
    if (!grouped.TryGetValue(templateId, out var entry) || entry.Manifest is null) return null;
    var body = await store.GetTextAsync(ManifestKey(store, templateId), cancel);
    if (body is null) return null;
    var manifest = ParseManifest(body, templateId);
    if (manifest is null) return null;
    if (entry.Archive is null)
    {
      logger?.Warn("Fly sandbox template has a manifest but no archive — treating it as absent", new { templateId });
      return null;
    }
    var inUse = HasLiveLease(entry.Leases, LeaseTtlMs, clock.GetUtcNow().ToUnixTimeMilliseconds());
    return (ToSandboxTemplate(store, manifest, entry, inUse), manifest);
  }

  public async Task<SandboxTemplate?> GetTemplateAsync(string templateId, CancellationToken cancel = default) =>
    (await ReadTemplateInternalAsync(templateId, cancel))?.Template;

  public async Task<IReadOnlyList<SandboxTemplate>> ListTemplatesAsync(ListTemplatesOptions? options = null, CancellationToken cancel = default)
  {
    var store = RequireTemplateStore();
    var grouped = GroupByTemplate(store, await store.ListAsync($"{store.Prefix}/", cancel));
    var now = clock.GetUtcNow().ToUnixTimeMilliseconds();
    var result = new List<SandboxTemplate>();
    foreach (var (id, entry) in grouped)
    {
      if (!string.IsNullOrEmpty(options?.IdPrefix) && !id.StartsWith(options.IdPrefix, StringComparison.Ordinal)) continue;
      if (entry.Manifest is null || entry.Archive is null) continue;
      if (!ValidTemplateIdPattern.IsMatch(id))
      {
        logger?.Warn("Ignoring an object-store key that is not a valid Fly sandbox template id", new { id });
        continue;
      }
      var body = await store.GetTextAsync(ManifestKey(store, id), cancel);
      if (body is null) continue;
      var manifest = ParseManifest(body, id);
      if (manifest is null) continue;
      result.Add(ToSandboxTemplate(store, manifest, entry, HasLiveLease(entry.Leases, LeaseTtlMs, now)));
    }
    return result;
  }

  public async Task<SandboxTemplate> CommitTemplateAsync(CommitTemplateOptions options, CancellationToken cancel = default)
  {
    AssertTemplateId(options.TemplateId, translator);
    var store = RequireTemplateStore();
    var capturePaths = options.CapturePaths ?? [];
    if (capturePaths.Count == 0)
    {
      throw new ArgumentException(CodeSandboxSupport.Translate(
        translator,
        "codeSandbox.flyio.error.noCapturePaths",
        null,
        "commitTemplate on Fly requires capturePaths: the template IS the archive of those paths, so committing none would store an empty template that later boots successfully into an empty workspace. Pass the project root, e.g. [\"/workspace\"]."));
    }
    foreach (var path in capturePaths) AssertCapturePath(path, translator);

    var (app, machineId) = ParseSandboxId(options.SandboxId, translator);
    await StartMachineAsync(app, machineId, cancel);

    var key = ArchiveKey(store, options.TemplateId);
    var url = await store.PresignPutAsync(key, PresignExpirySeconds, cancel);

    SandboxExecResult result;
    try
    {
      result = await ExecCommandAsync(
        RawExec(app, machineId),
        BuildCaptureCommand(capturePaths, url, MaxArchiveBytes),
        new SandboxExecOptions(Cwd: "/", Timeout: TransferTimeoutMs),
        "/",
        cancel);
    }
    catch
    {
      await DiscardStoreKeysAsync(store, [key]);
      throw;
    }

    if (result.Stderr.Contains(TarChangedMarker, StringComparison.Ordinal))
    {
      logger?.Warn(
        "Files changed while the Fly sandbox template was being archived — the template may hold a torn copy of them. Quiesce the sandbox before committing if that matters.",
        new { templateId = options.TemplateId, sandboxId = options.SandboxId });
    }

    if (result.ExitCode != 0)
    {
      await DiscardStoreKeysAsync(store, [key]);
      var output = !string.IsNullOrEmpty(result.Stderr)
        ? (result.Stderr.Length > 500 ? result.Stderr[..500] : result.Stderr)
        : (result.Stdout.Length > 500 ? result.Stdout[..500] : result.Stdout);
      throw new InvalidOperationException(CodeSandboxSupport.Translate(
        translator,
        "codeSandbox.flyio.error.templateCaptureFailed",
        new Dictionary<string, string>
        {
          ["templateId"] = options.TemplateId,
          ["exitCode"] = result.ExitCode.ToString(CultureInfo.InvariantCulture),
          ["output"] = output
        },
        "Capturing template \"{{templateId}}\" failed inside the sandbox (exit {{exitCode}}): {{output}}"));
    }

    var stored = await store.HeadAsync(key, cancel);
    if (stored is null)
    {
      throw new InvalidOperationException(CodeSandboxSupport.Translate(
        translator,
        "codeSandbox.flyio.error.templateArchiveMissing",
        new Dictionary<string, string> { ["templateId"] = options.TemplateId },
        "Template \"{{templateId}}\" reported a successful capture but no archive is in the store. Check that the sandbox can reach the storage endpoint — an egress policy that does not allow it will block the upload."));
    }

    var manifestObj = new JsonObject
    {
      ["schema"] = ManifestSchema,
      ["id"] = options.TemplateId,
      ["capturePaths"] = new JsonArray(capturePaths.Select(p => JsonValue.Create(p)).ToArray()),
      ["createdAt"] = clock.GetUtcNow().UtcDateTime.ToString("yyyy-MM-ddTHH:mm:ss.fffZ", CultureInfo.InvariantCulture),
      ["sizeBytes"] = stored.Size
    };
    if (!string.IsNullOrEmpty(options.Label)) manifestObj["label"] = options.Label;

    try
    {
      await store.PutTextAsync(ManifestKey(store, options.TemplateId), manifestObj.ToJsonString(CodeSandboxSupport.CompactJson), "application/json", cancel);
    }
    catch
    {
      await DiscardStoreKeysAsync(store, [key]);
      throw;
    }

    var template = await GetTemplateAsync(options.TemplateId, cancel);
    if (template is null)
    {
      throw new InvalidOperationException(CodeSandboxSupport.Translate(
        translator,
        "codeSandbox.flyio.error.templateReadBackFailed",
        new Dictionary<string, string> { ["templateId"] = options.TemplateId, ["ref"] = TemplateRef(store, options.TemplateId) },
        "Template \"{{templateId}}\" was written to {{ref}} but cannot be read back."));
    }
    return template;
  }

  public async Task RemoveTemplateAsync(string templateId, CancellationToken cancel = default)
  {
    AssertTemplateId(templateId, translator);
    var store = RequireTemplateStore();
    var objects = await store.ListAsync($"{store.Prefix}/{templateId}/", cancel);
    if (objects.Count == 0) return;

    var grouped = GroupByTemplate(store, objects);
    if (grouped.TryGetValue(templateId, out var entry) && HasLiveLease(entry.Leases, LeaseTtlMs, clock.GetUtcNow().ToUnixTimeMilliseconds()))
    {
      throw new InvalidOperationException(CodeSandboxSupport.Translate(
        translator,
        "codeSandbox.flyio.error.templateInUse",
        new Dictionary<string, string> { ["templateId"] = templateId },
        "Refusing to remove template \"{{templateId}}\": a sandbox is restoring from it right now, and removing it would fail that boot."));
    }
    await store.RemoveAsync(objects.Select(o => o.Key).ToArray(), cancel);
  }

  private async Task DiscardStoreKeysAsync(IFlyObjectStore store, IReadOnlyList<string> keys)
  {
    try { await store.RemoveAsync(keys, CancellationToken.None); }
    catch (Exception ex) { logger?.Warn("Failed to clean up a partial Fly sandbox template capture", new { keys, error = ex.Message }); }
  }

  // -------------------------------------------------------------------------
  // App, egress policy, Flycast, volume provisioning
  // -------------------------------------------------------------------------

  private sealed record AttemptContext(string AttemptId, int Generation, CancellationToken Signal);

  private async Task<JsonNode?> RequestForAttemptAsync(AttemptContext attempt, string path, FlyRequestOptions options)
  {
    attempt.Signal.ThrowIfCancellationRequested();
    if (config.CreateAttemptJournal is not null)
      await config.CreateAttemptJournal.AssertGenerationAsync(attempt.AttemptId, attempt.Generation, attempt.Signal);
    attempt.Signal.ThrowIfCancellationRequested();
    var result = await client.RequestAsync(path, options with { Signal = attempt.Signal });
    attempt.Signal.ThrowIfCancellationRequested();
    if (config.CreateAttemptJournal is not null)
      await config.CreateAttemptJournal.AssertGenerationAsync(attempt.AttemptId, attempt.Generation, attempt.Signal);
    return result;
  }

  private async Task<JsonNode?> DeleteRetiredAsync(FlyCreateAttempt intent, int generation, string path, CancellationToken signal)
  {
    var journal = config.CreateAttemptJournal ?? throw new InvalidOperationException("Retired deletion requires its durable create-attempt journal");
    await journal.AuthorizeDestructionAsync(intent.AttemptId, generation, signal);
    return await RequestForDestructionAsync(path, new FlyRequestOptions(Method: "DELETE", NullOn: [404]), signal);
  }

  private async Task<JsonNode?> RequestForDestructionAsync(string path, FlyRequestOptions options, CancellationToken signal)
  {
    signal.ThrowIfCancellationRequested();
    return await client.RequestAsync(path, options with { Signal = signal });
  }

  private async Task<(Dictionary<string, string> Routes, Dictionary<string, string> Allocated, bool Created)> EnsureAppAsync(
    string app,
    bool privateRoutes = true,
    AttemptContext? attempt = null,
    string? createRegion = null,
    bool requireCreated = false,
    bool[]? ownershipCreated = null,
    CancellationToken cancel = default)
  {
    var existing = await client.RequestAsync($"/apps/{app}", new FlyRequestOptions(NullOn: [404], Signal: attempt?.Signal ?? cancel));
    var createdHere = false;
    if (existing is not null && requireCreated)
      return (new Dictionary<string, string>(), new Dictionary<string, string>(), false);

    if (existing is null)
    {
      var body = new JsonObject { ["name"] = app, ["org_slug"] = OrgSlug() };
      var network = NetworkFor(app);
      if (!string.IsNullOrEmpty(network)) body["network"] = network;

      var created = true;
      var journal = config.CreateAttemptJournal;
      if (attempt is not null && journal is not null)
        await journal.RecordAppProvenanceAsync(attempt.AttemptId, attempt.Generation, "pending", attempt.Signal);
      try
      {
        if (attempt is not null)
          await RequestForAttemptAsync(attempt, "/apps", new FlyRequestOptions(Method: "POST", Body: body));
        else
          await client.RequestAsync("/apps", new FlyRequestOptions(Method: "POST", Body: body, Signal: cancel));

        if (ownershipCreated is { Length: > 0 }) ownershipCreated[0] = true;
        if (attempt is not null && journal is not null)
          await journal.RecordAppProvenanceAsync(attempt.AttemptId, attempt.Generation, "created", attempt.Signal);
        logger?.Info("Created Fly sandbox app", new { app, network });
      }
      catch (FlyApiError ex) when (ex.Status is 409 or 422)
      {
        if (attempt is not null && journal is not null)
          await journal.RecordAppProvenanceAsync(attempt.AttemptId, attempt.Generation, "adopted", attempt.Signal);
        logger?.Debug("Fly sandbox app already exists", new { app });
        created = false;
      }
      createdHere = created;
    }

    if (requireCreated && !createdHere)
      return (new Dictionary<string, string>(), new Dictionary<string, string>(), false);

    if (createdHere && config.AssignSharedIpv4 == true)
      await AssignSharedIpv4Async(app, attempt, cancel);

    await ApplyEgressPolicyAsync(app, attempt, createRegion, cancel);
    if (!privateRoutes)
      return (new Dictionary<string, string>(), new Dictionary<string, string>(), createdHere);

    var (routes, allocated) = await EnsurePrivateRoutesAsync(app, existing is not null, attempt, createRegion, cancel);
    return (routes, allocated, createdHere);
  }

  private async Task AssignSharedIpv4Async(string app, AttemptContext? attempt, CancellationToken cancel)
  {
    try
    {
      var req = new FlyRequestOptions(
        Method: "POST",
        Body: new JsonObject { ["type"] = config.IpAssignmentType ?? "shared_v4" },
        Signal: attempt?.Signal ?? cancel);
      if (attempt is not null) await RequestForAttemptAsync(attempt, $"/apps/{app}/ip_assignments", req);
      else await client.RequestAsync($"/apps/{app}/ip_assignments", req);
    }
    catch (Exception ex)
    {
      if (attempt is not null && attempt.Signal.IsCancellationRequested) attempt.Signal.ThrowIfCancellationRequested();
      if (attempt is not null && config.CreateAttemptJournal is not null)
        await config.CreateAttemptJournal.AssertGenerationAsync(attempt.AttemptId, attempt.Generation, attempt.Signal);
      logger?.Warn("Failed to assign a shared IPv4 to the Fly sandbox app — the public preview URL will not resolve until an address is allocated", new { app, error = ex.Message });
    }
  }

  private async Task ApplyEgressPolicyAsync(string app, AttemptContext? attempt, string? createRegion, CancellationToken cancel)
  {
    var ports = EgressAllowedPorts(createRegion);
    if (ports is null) return;

    var name = config.EgressPolicyName ?? DefaultEgressPolicyName;
    string? id = null;
    try
    {
      var listed = await client.RequestAsync($"/apps/{app}/network_policies", new FlyRequestOptions(NullOn: [404], Signal: attempt?.Signal ?? cancel));
      id = ExtractPolicyId(listed, name);
    }
    catch (Exception ex)
    {
      logger?.Warn("Could not list Fly network policies — applying the egress policy as a create", new { app, error = ex.Message });
    }

    var portsArr = new JsonArray();
    foreach (var p in ports)
      portsArr.Add(new JsonObject { ["protocol"] = p.Protocol, ["port"] = p.Port });

    var policyBody = new JsonObject
    {
      ["name"] = name,
      ["selector"] = new JsonObject { ["all"] = true },
      ["rules"] = new JsonArray
      {
        new JsonObject
        {
          ["action"] = "allow",
          ["direction"] = "egress",
          ["ports"] = portsArr
        }
      }
    };
    if (!string.IsNullOrEmpty(id)) policyBody["id"] = id;

    var req = new FlyRequestOptions(Method: "POST", Body: policyBody, Signal: attempt?.Signal ?? cancel);
    if (attempt is not null) await RequestForAttemptAsync(attempt, $"/apps/{app}/network_policies", req);
    else await client.RequestAsync($"/apps/{app}/network_policies", req);

    logger?.Info("Applied Fly egress network policy", new { app, name, updated = !string.IsNullOrEmpty(id), publicReach = DescribePublicReach(ports) });
  }

  public async Task<IReadOnlyList<FlyNetworkPolicyPort>?> ReconcileEgressPolicyAsync(
    string app,
    string? recordedRegion = null,
    CancellationToken cancel = default)
  {
    var region = Region(recordedRegion);
    var ports = EgressAllowedPorts(region);
    if (ports is null) return null;
    await ApplyEgressPolicyAsync(app, null, region, cancel);
    return ports;
  }

  private async Task<IReadOnlyList<FlyNetworkPolicyPort>?> ReadAppliedPolicyPortsAsync(string app, CancellationToken cancel)
  {
    var name = config.EgressPolicyName ?? DefaultEgressPolicyName;
    try
    {
      var listed = await client.RequestAsync($"/apps/{app}/network_policies", new FlyRequestOptions(NullOn: [404], Signal: cancel));
      return ExtractPolicyPorts(listed, name);
    }
    catch (Exception ex)
    {
      logger?.Warn("Could not read the Fly egress policy back — reporting on the probe alone", new { app, error = ex.Message });
      return null;
    }
  }

  private async Task<(Dictionary<string, string> Routes, Dictionary<string, string> Allocated)> EnsurePrivateRoutesAsync(
    string app,
    bool appExisted,
    AttemptContext? attempt,
    string? createRegion,
    CancellationToken cancel)
  {
    var services = PrivateServices(createRegion);
    var network = NetworkFor(app);
    if (services is null || services.Count == 0 || string.IsNullOrEmpty(network))
      return (new Dictionary<string, string>(), new Dictionary<string, string>());

    var routes = appExisted ? await RecordedPrivateRoutesAsync(app, cancel) : new Dictionary<string, string>(StringComparer.Ordinal);
    var allocated = new Dictionary<string, string>(StringComparer.Ordinal);
    foreach (var service in services)
    {
      if (routes.ContainsKey(service.App)) continue;
      if (attempt is not null && config.CreateAttemptJournal is not null)
      {
        await config.CreateAttemptJournal.RecordAddressAsync(attempt.AttemptId, new FlyCreateAddressIntent(service.App, network, false, false), attempt.Signal);
      }
      var ip = await AllocatePrivateAddressAsync(service, network, attempt, cancel);
      if (attempt is not null && config.CreateAttemptJournal is not null)
      {
        await config.CreateAttemptJournal.RecordAddressAsync(attempt.AttemptId, new FlyCreateAddressIntent(service.App, network, !string.IsNullOrEmpty(ip), true, ip), attempt.Signal);
      }
      if (!string.IsNullOrEmpty(ip))
      {
        routes[service.App] = ip;
        allocated[service.App] = ip;
      }
    }
    return (routes, allocated);
  }

  private async Task<Dictionary<string, string>> RecordedPrivateRoutesAsync(string app, CancellationToken cancel)
  {
    var key = $"{metadataPrefix}.{PrivateRoutesMetadataSuffix}";
    try
    {
      var listed = await client.RequestAsync($"/apps/{app}/machines", new FlyRequestOptions(NullOn: [404], Signal: cancel));
      foreach (var machine in ParseMachines(listed))
      {
        if (machine.Config?.Metadata is not null && machine.Config.Metadata.TryGetValue(key, out var recorded) && !string.IsNullOrEmpty(recorded))
          return DecodePrivateRoutes(recorded);
      }
    }
    catch (Exception ex)
    {
      logger?.Warn("Could not read the Fly sandbox app\u2019s Machines for recorded private routes — reallocating", new { app, error = ex.Message });
    }
    return new Dictionary<string, string>(StringComparer.Ordinal);
  }

  private async Task<List<FlySandboxIpAssignment>?> ListPrivateAssignmentsAsync(string app, CancellationToken signal)
  {
    var listed = await client.RequestAsync($"/apps/{app}/ip_assignments", new FlyRequestOptions(Signal: signal));
    var arr = listed as JsonArray ?? (listed as JsonObject)?["ips"] as JsonArray ?? (listed as JsonObject)?["ip_assignments"] as JsonArray;
    if (arr is null) return null;
    var result = new List<FlySandboxIpAssignment>();
    var org = OrgSlug();
    foreach (var item in arr)
    {
      if (item is not JsonObject obj) continue;
      string? network = null;
      var netNode = obj["network"];
      if (netNode?.GetValueKind() == JsonValueKind.String)
      {
        network = netNode.GetValue<string>();
      }
      else if (netNode is JsonObject netObj)
      {
        if (CodeSandboxSupport.ReadJsonString(netObj["org_slug"]) == org)
          network = CodeSandboxSupport.ReadJsonString(netObj["name"]) ?? "";
      }
      result.Add(new FlySandboxIpAssignment(
        Ip: CodeSandboxSupport.ReadJsonString(obj["ip"]),
        Network: network,
        Region: CodeSandboxSupport.ReadJsonString(obj["region"]),
        ServiceName: CodeSandboxSupport.ReadJsonString(obj["service_name"]),
        Shared: CodeSandboxSupport.ReadJsonBool(obj["shared"])));
    }
    return result;
  }

  private async Task<string?> AllocatePrivateAddressAsync(FlyPrivateService service, string network, AttemptContext? attempt, CancellationToken cancel)
  {
    JsonNode? assignment;
    try
    {
      var req = new FlyRequestOptions(
        Method: "POST",
        Body: new JsonObject
        {
          ["type"] = config.PrivateIpAssignmentType ?? DefaultPrivateIpType,
          ["network"] = network
        },
        Signal: attempt?.Signal ?? cancel);
      assignment = attempt is not null
        ? await RequestForAttemptAsync(attempt, $"/apps/{service.App}/ip_assignments", req)
        : await client.RequestAsync($"/apps/{service.App}/ip_assignments", req);
    }
    catch (FlyApiError ex) when (ex.Status is 409 or 422)
    {
      var assignments = await ListPrivateAssignmentsAsync(service.App, attempt?.Signal ?? cancel);
      var existing = assignments?.FirstOrDefault(c => c.Network == network);
      if (!string.IsNullOrEmpty(existing?.Ip)) return existing.Ip;
      throw new InvalidOperationException(
        $"Fly rejected a private-address allocation for \"{service.App}\" on \"{network}\", but no matching assignment could be resolved",
        ex);
    }
    catch (Exception ex)
    {
      throw new InvalidOperationException(
        CodeSandboxSupport.Translate(
          translator,
          "codeSandbox.flyio.error.privateRouteFailed",
          new Dictionary<string, string>
          {
            ["app"] = service.App,
            ["network"] = network,
            ["host"] = FlycastHost(service.App),
            ["port"] = service.Port.ToString(CultureInfo.InvariantCulture),
            ["org"] = OrgSlug()
          },
          "Could not allocate a Flycast private address on Fly app \"{{app}}\" for network \"{{network}}\", so a sandbox in that network cannot reach \"{{host}}:{{port}}\". Check that the API token may allocate IPs on \"{{app}}\", that the app exists in organization \"{{org}}\", and that it declares an [http_service] or [services] section — Flycast routes through Fly Proxy and does nothing without one."),
        ex);
    }

    var ip = CodeSandboxSupport.ReadJsonString((assignment as JsonObject)?["ip"]);
    if (string.IsNullOrEmpty(ip))
    {
      throw new InvalidOperationException(CodeSandboxSupport.Translate(
        translator,
        "codeSandbox.flyio.error.privateRouteNoAddress",
        new Dictionary<string, string> { ["app"] = service.App, ["network"] = network },
        "Fly allocated a private address on app \"{{app}}\" for network \"{{network}}\" but returned no address, so it can never be released. Check `fly ips list --app {{app}}` and remove the orphan."));
    }
    return ip;
  }

  private async Task<bool> PrivateRouteMatchesNetworkAsync(string target, string ip, string? network, CancellationToken signal)
  {
    if (string.IsNullOrEmpty(network)) return false;
    var assignments = await ListPrivateAssignmentsAsync(target, signal);
    return assignments?.Any(c => c.Ip == ip && c.Network == network) == true;
  }

  private async Task<bool> ReleasePrivateRoutesAsync(IReadOnlyDictionary<string, string> routes, CancellationToken signal, string? network)
  {
    var released = true;
    foreach (var (target, ip) in routes)
    {
      try
      {
        if (!await PrivateRouteMatchesNetworkAsync(target, ip, network, signal))
        {
          released = false;
          logger?.Warn("Kept a Fly private (Flycast) address with unvalidated network ownership", new { target, ip, network });
          continue;
        }
        await RequestForDestructionAsync(
          $"/apps/{target}/ip_assignments/{Uri.EscapeDataString(ip)}",
          new FlyRequestOptions(Method: "DELETE", NullOn: [404]),
          signal);
      }
      catch (Exception ex)
      {
        if (signal.IsCancellationRequested) signal.ThrowIfCancellationRequested();
        released = false;
        logger?.Warn("Failed to release a Fly private (Flycast) address", new { target, ip, error = ex.Message });
      }
    }
    return released;
  }

  private static string VolumeNameStem(string name)
  {
    var sanitized = Regex.Replace(name.ToLowerInvariant(), @"[^a-z0-9_]", "_");
    return $"{(sanitized.Length > 17 ? sanitized[..17] : sanitized)}_";
  }

  private static string AttemptVolumeName(string name, string attemptId)
  {
    var digest = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes($"{name}\0{attemptId}"))).ToLowerInvariant()[..12];
    return $"{VolumeNameStem(name)}{digest}";
  }

  private static string WorkspaceVolumeName(string name)
  {
    var sanitized = Regex.Replace(name.ToLowerInvariant(), @"[^a-z0-9_]", "_");
    if (sanitized.Length <= 30) return sanitized;
    var digest = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(name))).ToLowerInvariant()[..12];
    return $"{sanitized[..17]}_{digest}";
  }

  private async Task<FlySandboxVolume?> FindVolumeAsync(string app, string flyName, CancellationToken signal)
  {
    var node = await client.RequestAsync($"/apps/{app}/volumes", new FlyRequestOptions(NullOn: [404], Signal: signal));
    return ParseVolumes(node).FirstOrDefault(v => v.Name == flyName && v.State is not ("destroyed" or "destroying"));
  }

  private async Task<(string Id, bool Accepted)> CreateFreshVolumeAsync(
    string app,
    string flyName,
    AttemptContext attempt,
    int sizeGB,
    JsonObject compute,
    string region)
  {
    var adopted = false;
    var created = await RequestForAttemptAsync(attempt, $"/apps/{app}/volumes", new FlyRequestOptions(
      Method: "POST",
      Body: new JsonObject
      {
        ["name"] = flyName,
        ["region"] = region,
        ["size_gb"] = sizeGB,
        ["encrypted"] = true,
        ["compute"] = compute.DeepClone()
      },
      Reconcile: async error =>
      {
        if (error.Status != 0 && error.Status < 500) return (false, null);
        for (var lookup = 1; lookup <= CreateReconcileAttempts; lookup++)
        {
          var existing = await FindVolumeAsync(app, flyName, attempt.Signal);
          if (existing is not null)
          {
            adopted = true;
            return (true, new JsonObject { ["id"] = existing.Id, ["name"] = existing.Name });
          }
          if (lookup < CreateReconcileAttempts)
            await client.SleepAsync(FlyApiClient.RetryDelayMs(lookup), attempt.Signal);
        }
        throw new InvalidOperationException($"Fly volume create \"{flyName}\" has an unknown outcome; refusing to replay it", error);
      }));
    var volId = CodeSandboxSupport.ReadJsonString((created as JsonObject)?["id"]);
    if (string.IsNullOrEmpty(volId))
    {
      throw new InvalidOperationException(CodeSandboxSupport.Translate(
        translator,
        "codeSandbox.flyio.error.volumeCreateFailed",
        new Dictionary<string, string> { ["name"] = flyName },
        "Fly volume \"{{name}}\" was created but the API returned no id."));
    }
    return (volId, !adopted);
  }

  private async Task<(string Id, string Name, bool Workspace)> EnsureVolumeAsync(
    string app,
    string projectId,
    string name,
    AttemptContext attempt,
    int sizeGB,
    JsonObject compute,
    string region)
  {
    var journal = config.CreateAttemptJournal;
    var bound = journal is not null ? await journal.FindWorkspaceAsync(projectId, name, attempt.Signal) : null;
    if (!string.IsNullOrEmpty(bound?.Id))
    {
      var node = await client.RequestAsync($"/apps/{app}/volumes", new FlyRequestOptions(Signal: attempt.Signal));
      var existing = ParseVolumes(node).FirstOrDefault(v => v.Id == bound.Id && v.State is not ("destroyed" or "destroying"));
      if (existing is null)
        throw new InvalidOperationException($"Durable workspace volume \"{bound.Id}\" cannot be read; refusing to replace it");
      if (journal is not null)
      {
        await journal.RecordVolumeAsync(attempt.AttemptId, bound with
        {
          Id = existing.Id,
          LogicalName = name,
          Workspace = true,
          Resolved = true,
          CreatedByAttemptId = null,
          AdoptedByAttemptId = attempt.AttemptId
        }, attempt.Signal);
      }
      return (existing.Id, bound.Name, true);
    }

    var durableName = WorkspaceVolumeName(name);
    var legacy = await FindVolumeAsync(app, durableName, attempt.Signal);
    if (legacy is not null)
    {
      if (journal is not null)
      {
        await journal.RecordVolumeAsync(attempt.AttemptId, new FlyCreateVolumeIntent(
          Name: durableName,
          Workspace: true,
          Id: legacy.Id,
          LogicalName: name,
          Resolved: true,
          AdoptedByAttemptId: attempt.AttemptId), attempt.Signal);
      }
      return (legacy.Id, durableName, true);
    }

    var attemptName = AttemptVolumeName(name, attempt.AttemptId);
    if (journal is not null)
    {
      await journal.RecordVolumeAsync(attempt.AttemptId, new FlyCreateVolumeIntent(
        Name: attemptName,
        Workspace: true,
        LogicalName: name,
        Resolved: false,
        CreatedByAttemptId: attempt.AttemptId), attempt.Signal);
    }
    try
    {
      var (volId, accepted) = await CreateFreshVolumeAsync(app, attemptName, attempt, sizeGB, compute, region);
      if (journal is not null)
      {
        await journal.RecordVolumeAsync(attempt.AttemptId, new FlyCreateVolumeIntent(
          Name: attemptName,
          Workspace: false,
          Id: volId,
          LogicalName: name,
          Resolved: true,
          CreatedByAttemptId: accepted ? attempt.AttemptId : null,
          AdoptedByAttemptId: accepted ? null : attempt.AttemptId), attempt.Signal);
      }
      return (volId, attemptName, false);
    }
    catch (FlyApiError ex) when (ex.Method.Equals("POST", StringComparison.OrdinalIgnoreCase) &&
      ex.Path == $"/apps/{app}/volumes" &&
      ex.Status is >= 400 and < 500 &&
      ex.Status is not (409 or 422))
    {
      if (journal is not null)
      {
        await journal.RecordVolumeAsync(attempt.AttemptId, new FlyCreateVolumeIntent(
          Name: attemptName,
          Workspace: false,
          LogicalName: name,
          Resolved: true), attempt.Signal);
      }
      throw;
    }
  }

  // -------------------------------------------------------------------------
  // SandboxProvider core methods
  // -------------------------------------------------------------------------

  public async Task<ICodeSandbox> CreateAsync(SandboxConfig config, CancellationToken cancel = default)
  {
    FlyTemplateManifest? manifest = null;
    if (!string.IsNullOrEmpty(config.TemplateId))
    {
      var found = await ReadTemplateInternalAsync(config.TemplateId, cancel);
      if (found is null)
      {
        throw new InvalidOperationException(CodeSandboxSupport.Translate(
          translator,
          "codeSandbox.flyio.error.templateMissing",
          new Dictionary<string, string> { ["templateId"] = config.TemplateId },
          "Cannot create a sandbox from template \"{{templateId}}\": it does not exist. Commit it first with commitTemplate()."));
      }
      manifest = found.Value.Manifest;
    }

    var createRegion = Region(config.Region);
    var combinedEnv = new Dictionary<string, string>(StringComparer.Ordinal);
    if (config.Env is not null) foreach (var (k, v) in config.Env) combinedEnv[k] = v;
    if (config.SelfDeliveredEnv is not null) foreach (var (k, v) in config.SelfDeliveredEnv) combinedEnv[k] = v;
    AssertPrivateRoutesForEnv(combinedEnv, PrivateServices(createRegion), translator);

    var app = ResolveApp(config.ProjectId);
    var createAttemptId = Guid.NewGuid().ToString("D");
    var journal = this.config.CreateAttemptJournal;
    if (journal is not null)
    {
      await journal.AssertCreateAllowedAsync(cancel);
      var ownerProjectId = config.Labels?.TryGetValue("molecule.production", out var prod) == true ? prod : config.ProjectId;
      await journal.BeginAsync(new FlyCreateAttemptBegin(createAttemptId, config.ProjectId, app, ownerProjectId), cancel);
    }
    var attempt = new AttemptContext(createAttemptId, 1, cancel);
    try
    {
      var (privateRoutes, _, _) = await EnsureAppAsync(app, privateRoutes: true, attempt: attempt, createRegion: createRegion, cancel: cancel);
      var sandbox = await CreateInAppAsync(app, privateRoutes, config, manifest, attempt);
      cancel.ThrowIfCancellationRequested();
      if (journal is not null)
      {
        await journal.AssertGenerationAsync(attempt.AttemptId, attempt.Generation, cancel);
        await journal.MarkStateAsync(createAttemptId, "serving", sandbox.Id, cancel);
      }
      return sandbox;
    }
    catch
    {
      if (journal is not null)
      {
        try { await journal.MarkStateAsync(createAttemptId, "failed", null, CancellationToken.None); }
        catch (Exception jex) { logger?.Warn("Could not mark a Fly create attempt failed", new { app, createAttemptId, error = jex.Message }); }
      }
      throw;
    }
  }

  private async Task<ICodeSandbox> CreateInAppAsync(
    string app,
    IReadOnlyDictionary<string, string> privateRoutes,
    SandboxConfig cfg,
    FlyTemplateManifest? manifest,
    AttemptContext attempt)
  {
    var createAttemptId = attempt.AttemptId;
    var metadata = new Dictionary<string, string>(StringComparer.Ordinal)
    {
      [$"{metadataPrefix}.projectId"] = cfg.ProjectId,
      [$"{metadataPrefix}.managed"] = "true",
      [$"{metadataPrefix}.createAttempt"] = createAttemptId
    };
    if (privateRoutes.Count > 0)
      metadata[$"{metadataPrefix}.{PrivateRoutesMetadataSuffix}"] = EncodePrivateRoutes(privateRoutes);
    if (!string.IsNullOrEmpty(cfg.TemplateId))
      metadata[$"{metadataPrefix}.templateId"] = cfg.TemplateId;
    if (cfg.Labels is not null)
    {
      foreach (var (k, v) in cfg.Labels)
      {
        if (!metadata.ContainsKey(k)) metadata[k] = v;
      }
    }

    var guest = new JsonObject
    {
      ["cpus"] = cfg.Resources?.Cpu ?? config.DefaultCpu ?? 1,
      ["cpu_kind"] = cfg.Resources?.CpuKind ?? config.DefaultCpuKind ?? "shared",
      ["memory_mb"] = cfg.Resources?.MemoryMB ?? config.DefaultMemoryMB ?? 1024
    };

    var machineConfig = new JsonObject
    {
      ["image"] = cfg.Image ?? config.BaseImage ?? env("FLY_SANDBOX_IMAGE") ?? DefaultImage,
      ["guest"] = guest,
      ["restart"] = new JsonObject { ["policy"] = cfg.RestartPolicy ?? "no" },
      ["auto_destroy"] = false
    };
    if (cfg.Env is not null)
    {
      var envObj = new JsonObject();
      foreach (var (k, v) in cfg.Env) envObj[k] = v;
      machineConfig["env"] = envObj;
    }
    if (cfg.Command is { Count: > 0 })
    {
      var execArr = new JsonArray();
      foreach (var arg in cfg.Command) execArr.Add(arg);
      machineConfig["init"] = new JsonObject { ["exec"] = execArr };
    }

    if (!string.IsNullOrEmpty(cfg.VolumeName))
    {
      metadata[$"{metadataPrefix}.volumeName"] = cfg.VolumeName;
      var volumeSizeGB = cfg.Resources?.DiskMB is > 0
        ? Math.Max(1, (int)Math.Ceiling(cfg.Resources.DiskMB.Value / 1024.0))
        : (config.DefaultVolumeGB ?? DefaultVolumeGB);
      var (volId, _, _) = await EnsureVolumeAsync(app, cfg.ProjectId, cfg.VolumeName, attempt, volumeSizeGB, guest, Region(cfg.Region));
      machineConfig["mounts"] = new JsonArray
      {
        new JsonObject { ["volume"] = volId, ["path"] = cfg.VolumeMountPath ?? WorkspacePath }
      };
    }

    var metaObj = new JsonObject();
    foreach (var (k, v) in metadata) metaObj[k] = v;
    machineConfig["metadata"] = metaObj;

    var service = PreviewServiceJson(cfg.IdleAction);
    if (service is not null) machineConfig["services"] = new JsonArray { service };

    if (config.CreateAttemptJournal is not null)
      await config.CreateAttemptJournal.RecordMachineCreateOutcomeAsync(createAttemptId, attempt.Generation, "pending", attempt.Signal);

    JsonNode? machineNode;
    var responseLost = false;
    try
    {
      machineNode = await RequestForAttemptAsync(attempt, $"/apps/{app}/machines", new FlyRequestOptions(
        Method: "POST",
        Body: new JsonObject
        {
          ["name"] = createAttemptId,
          ["region"] = Region(cfg.Region),
          ["config"] = machineConfig
        },
        Attempts: MachineCreateAttempts,
        RetryStatuses: MachineCreateRetryStatuses,
        RetryWhen: err =>
        {
          if (err.Status == 400) return Regex.IsMatch(err.Body, "volume not found", RegexOptions.IgnoreCase);
          if (err.Status != 412) return true;
          return Regex.IsMatch(err.Body, "volume already claimed by machine|volume_placement_capacity", RegexOptions.IgnoreCase);
        },
        Reconcile: async err =>
        {
          if (err.Status == 429 || err.Status is >= 400 and < 500) return (false, null);
          responseLost = true;
          if (config.CreateAttemptJournal is not null)
            await config.CreateAttemptJournal.RecordMachineCreateOutcomeAsync(createAttemptId, attempt.Generation, "unknown", attempt.Signal);
          for (var lookup = 1; lookup <= CreateReconcileAttempts; lookup++)
          {
            var listed = await client.RequestAsync($"/apps/{app}/machines", new FlyRequestOptions(NullOn: [404], Signal: attempt.Signal));
            var existing = ParseMachines(listed).FirstOrDefault(c =>
              c.Name == createAttemptId ||
              (c.Config?.Metadata?.TryGetValue($"{metadataPrefix}.createAttempt", out var ca) == true && ca == createAttemptId));
            if (existing is not null)
            {
              if (config.CreateAttemptJournal is not null)
                await config.CreateAttemptJournal.RecordMachineObservationAsync(createAttemptId, attempt.Generation, existing.Id, attempt.Signal);
              return (true, new JsonObject { ["id"] = existing.Id, ["state"] = existing.State });
            }
            if (lookup < CreateReconcileAttempts)
              await client.SleepAsync(FlyApiClient.RetryDelayMs(lookup), attempt.Signal);
          }
          throw new InvalidOperationException($"Fly Machine create \"{createAttemptId}\" in app \"{app}\" has an unknown outcome; refusing to replay it", err);
        }));
    }
    catch (Exception ex)
    {
      if (attempt.Signal.IsCancellationRequested) attempt.Signal.ThrowIfCancellationRequested();
      if (ex is FlyApiError apiErr &&
          apiErr.Method.Equals("POST", StringComparison.OrdinalIgnoreCase) &&
          apiErr.Path == $"/apps/{app}/machines" &&
          apiErr.Status is >= 400 and < 500 &&
          config.CreateAttemptJournal is not null)
      {
        try { await config.CreateAttemptJournal.MarkMachineCreateFailedAsync(createAttemptId, attempt.Generation, CancellationToken.None); }
        catch (Exception jex) { logger?.Warn("Could not record a definitive Fly Machine-create rejection", new { app, createAttemptId, error = jex.Message }); }
      }
      throw;
    }

    var machineId = CodeSandboxSupport.ReadJsonString((machineNode as JsonObject)?["id"]);
    if (string.IsNullOrEmpty(machineId))
    {
      throw new InvalidOperationException(CodeSandboxSupport.Translate(
        translator,
        "codeSandbox.flyio.error.createFailed",
        new Dictionary<string, string> { ["app"] = app },
        "Fly Machine creation in app \"{{app}}\" returned no Machine id."));
    }

    if (!responseLost && config.CreateAttemptJournal is not null)
      await config.CreateAttemptJournal.RecordMachineProvenanceAsync(createAttemptId, attempt.Generation, machineId, attempt.Signal);

    if (manifest is not null && !string.IsNullOrEmpty(cfg.TemplateId))
    {
      await RestoreTemplateAsync(app, machineId, cfg.TemplateId, manifest, attempt);
      return new FlyioCodeSandbox(this, app, machineId, "running");
    }

    await WaitForStartedAsync(app, machineId, attempt);
    return new FlyioCodeSandbox(this, app, machineId, "running");
  }

  private async Task RestoreTemplateAsync(string app, string machineId, string templateId, FlyTemplateManifest manifest, AttemptContext owner)
  {
    var store = RequireTemplateStore();
    var leaseId = Regex.Replace($"{machineId}-{clock.GetUtcNow().ToUnixTimeMilliseconds():x}", @"[^A-Za-z0-9_.-]", "_");
    string? lease = null;
    try
    {
      await WaitForStartedAsync(app, machineId, owner);
      var key = LeaseKey(store, templateId, leaseId);
      await store.PutTextAsync(key, clock.GetUtcNow().UtcDateTime.ToString("yyyy-MM-ddTHH:mm:ss.fffZ", CultureInfo.InvariantCulture), "text/plain", owner.Signal);
      lease = key;
      var url = await store.PresignGetAsync(ArchiveKey(store, templateId), PresignExpirySeconds, owner.Signal);
      var result = await ExecCommandAsync(
        RawExec(app, machineId, owner),
        BuildRestoreCommand(manifest.CapturePaths, url),
        new SandboxExecOptions(Cwd: "/", Timeout: TransferTimeoutMs),
        "/",
        owner.Signal);
      if (result.ExitCode != 0)
      {
        var output = !string.IsNullOrEmpty(result.Stderr)
          ? (result.Stderr.Length > 500 ? result.Stderr[..500] : result.Stderr)
          : (result.Stdout.Length > 500 ? result.Stdout[..500] : result.Stdout);
        throw new InvalidOperationException(CodeSandboxSupport.Translate(
          translator,
          "codeSandbox.flyio.error.templateRestoreFailed",
          new Dictionary<string, string>
          {
            ["templateId"] = templateId,
            ["machineId"] = machineId,
            ["exitCode"] = result.ExitCode.ToString(CultureInfo.InvariantCulture),
            ["output"] = output
          },
          "Restoring template \"{{templateId}}\" into Fly Machine {{machineId}} failed (exit {{exitCode}}): {{output}}"));
      }
    }
    finally
    {
      if (lease is not null)
      {
        try { await store.RemoveAsync([lease], CancellationToken.None); }
        catch (Exception ex) { logger?.Warn("Failed to release a Fly sandbox template restore lease — it will age out", new { lease, error = ex.Message }); }
      }
    }
  }

  public async Task<ICodeSandbox?> GetAsync(string id, CancellationToken cancel = default)
  {
    string app, machineId;
    try { (app, machineId) = ParseSandboxId(id, translator); }
    catch
    {
      logger?.Warn("Cannot get Fly sandbox — malformed sandbox id", new { id });
      return null;
    }
    try
    {
      var node = await client.RequestAsync($"/apps/{app}/machines/{machineId}", new FlyRequestOptions(NullOn: [404], RequireJson: true, Signal: cancel));
      var machine = ParseMachine(node);
      if (machine is null || machine.State == "destroyed") return null;
      return new FlyioCodeSandbox(this, app, machine.Id, MapMachineState(machine.State ?? "created"));
    }
    catch (Exception ex)
    {
      throw new InvalidOperationException(
        CodeSandboxSupport.Translate(
          translator,
          "codeSandbox.flyio.error.getFailed",
          new Dictionary<string, string> { ["id"] = id },
          "Cannot read Fly sandbox \"{{id}}\": the Fly API lookup failed, so whether it exists is UNKNOWN — the Machine may still be running. This is not an absence answer; retry or surface the error rather than treating the sandbox as gone."),
        ex);
    }
  }

  public async Task<IReadOnlyList<ICodeSandbox>> ListAsync(string userId, CancellationToken cancel = default)
  {
    _ = userId;
    var managedKey = $"{metadataPrefix}.managed";
    if (!AppPerProject())
    {
      var app = ResolveApp("unused");
      var listed = await client.RequestAsync($"/apps/{app}/machines", new FlyRequestOptions(NullOn: [404], Signal: cancel));
      return ParseMachines(listed)
        .Where(m => m.Config?.Metadata?.GetValueOrDefault(managedKey) == "true")
        .Select(m => (ICodeSandbox)new FlyioCodeSandbox(this, app, m.Id, MapMachineState(m.State ?? "created")))
        .ToArray();
    }

    var sandboxes = new List<ICodeSandbox>();
    string? cursor = null;
    for (var page = 0; page < ListMaxPages; page++)
    {
      var q = $"limit={ListPageSize}{(string.IsNullOrEmpty(cursor) ? "" : $"&cursor={Uri.EscapeDataString(cursor)}")}";
      var res = await client.RequestAsync($"/orgs/{OrgSlug()}/machines?{q}", new FlyRequestOptions(Signal: cancel)) as JsonObject;
      foreach (var m in ParseMachines(res?["machines"]))
      {
        if (m.Config?.Metadata?.GetValueOrDefault(managedKey) != "true") continue;
        if (string.IsNullOrEmpty(m.AppName)) continue;
        sandboxes.Add(new FlyioCodeSandbox(this, m.AppName, m.Id, MapMachineState(m.State ?? "created")));
      }
      cursor = CodeSandboxSupport.ReadJsonString(res?["next_cursor"]);
      if (string.IsNullOrEmpty(cursor)) break;
      if (page == ListMaxPages - 1)
        logger?.Warn("Fly org-wide Machine listing hit its page cap and is TRUNCATED", new { org = OrgSlug(), returned = sandboxes.Count });
    }
    return sandboxes;
  }

  public async Task<IReadOnlyList<SandboxDescriptor>> FindAsync(SandboxQuery? query = null, CancellationToken cancel = default)
  {
    var managedKey = $"{metadataPrefix}.managed";
    var projectIdKey = $"{metadataPrefix}.projectId";
    var volumeNameKey = $"{metadataPrefix}.volumeName";
    var templateIdKey = $"{metadataPrefix}.templateId";

    var apps = await AppsToEnumerateAsync(cancel);
    var descriptors = new List<SandboxDescriptor>();

    foreach (var app in apps)
    {
      JsonNode? listed;
      try
      {
        listed = await client.RequestAsync($"/apps/{app}/machines", new FlyRequestOptions(NullOn: [404], RequireJson: true, Signal: cancel));
      }
      catch (Exception ex)
      {
        throw new InvalidOperationException(
          CodeSandboxSupport.Translate(
            translator,
            "codeSandbox.flyio.error.findFailed",
            new Dictionary<string, string> { ["app"] = app },
            "Cannot enumerate Fly sandboxes: listing Machines in app \"{{app}}\" failed. Refusing to report a partial result — a caller reconciling against it would treat every unseen sandbox as gone."),
          ex);
      }

      foreach (var machine in ParseMachines(listed))
      {
        var metadata = machine.Config?.Metadata ?? new Dictionary<string, string>(StringComparer.Ordinal);
        if (metadata.GetValueOrDefault(managedKey) != "true") continue;

        var status = MapMachineState(machine.State ?? "created");
        var projectId = metadata.GetValueOrDefault(projectIdKey);
        if (!string.IsNullOrEmpty(query?.ProjectId) && projectId != query.ProjectId) continue;
        if (query?.Statuses is { Count: > 0 } && !query.Statuses.Contains(status)) continue;
        if (query?.Labels is not null)
        {
          var matches = true;
          foreach (var (k, v) in query.Labels)
          {
            if (metadata.GetValueOrDefault(k) != v) { matches = false; break; }
          }
          if (!matches) continue;
        }

        descriptors.Add(new SandboxDescriptor(
          Id: ToSandboxId(app, machine.Id),
          ProjectId: projectId,
          Status: status,
          Labels: new Dictionary<string, string>(metadata, StringComparer.Ordinal),
          CreatedAt: machine.CreatedAt,
          StartedAt: FirstStartedAt(machine),
          TemplateRef: metadata.GetValueOrDefault(templateIdKey) ?? (string.IsNullOrEmpty(machine.Config?.Image) ? null : machine.Config.Image),
          VolumeName: metadata.GetValueOrDefault(volumeNameKey),
          Ports: []));
      }
    }
    return descriptors;
  }

  private async Task<IReadOnlyList<string>> AppsToEnumerateAsync(CancellationToken cancel)
  {
    if (!AppPerProject()) return [ResolveApp("unused")];
    var org = OrgSlug();
    JsonObject? listing;
    try
    {
      listing = await client.RequestAsync($"/apps?org_slug={Uri.EscapeDataString(org)}", new FlyRequestOptions(RequireJson: true, Signal: cancel)) as JsonObject;
    }
    catch (Exception ex)
    {
      throw new InvalidOperationException(
        CodeSandboxSupport.Translate(
          translator,
          "codeSandbox.flyio.error.appListFailed",
          new Dictionary<string, string> { ["org"] = org },
          "Cannot enumerate Fly sandboxes: listing the apps of org \"{{org}}\" failed. Refusing to report a partial result."),
        ex);
    }

    if (listing is null || listing["apps"] is not JsonArray appsArr)
      throw new InvalidOperationException($"Cannot enumerate Fly sandboxes: invalid app listing response for org \"{org}\"");

    var appNames = new List<string>(appsArr.Count);
    foreach (var item in appsArr)
    {
      var name = CodeSandboxSupport.ReadJsonString((item as JsonObject)?["name"]);
      if (string.IsNullOrWhiteSpace(name))
        throw new InvalidOperationException($"Cannot enumerate Fly sandboxes: invalid app listing response for org \"{org}\"");
      appNames.Add(name);
    }

    var total = CodeSandboxSupport.ReadJsonInt32(listing["total_apps"]);
    var nextCursor = CodeSandboxSupport.ReadJsonString(listing["next_cursor"]);
    if (!string.IsNullOrEmpty(nextCursor) ||
        new HashSet<string>(appNames, StringComparer.Ordinal).Count != appNames.Count ||
        (listing["total_apps"] is not null && (!total.HasValue || total.Value < 0)))
    {
      throw new InvalidOperationException($"Cannot enumerate Fly sandboxes: incomplete or invalid app listing for org \"{org}\"");
    }
    if (total.HasValue && appNames.Count < total.Value)
    {
      throw new InvalidOperationException(CodeSandboxSupport.Translate(
        translator,
        "codeSandbox.flyio.error.appListTruncated",
        new Dictionary<string, string>
        {
          ["org"] = org,
          ["returned"] = appNames.Count.ToString(CultureInfo.InvariantCulture),
          ["total"] = total.Value.ToString(CultureInfo.InvariantCulture)
        },
        "Fly returned {{returned}} of {{total}} apps for org \"{{org}}\" — this listing is TRUNCATED, so some sandboxes would be missing from the result."));
    }

    var maxAppsRaw = env("FLY_FIND_MAX_APPS");
    var maxApps = int.TryParse(maxAppsRaw, NumberStyles.Integer, CultureInfo.InvariantCulture, out var m) && m > 0 ? m : 500;
    var ns = AppNameNamespace(AppPrefix());
    var owned = appNames.Where(n => ns.SearchPrefixes.Any(p => n.StartsWith(p, StringComparison.Ordinal))).ToArray();
    if (owned.Length > maxApps)
    {
      throw new InvalidOperationException(CodeSandboxSupport.Translate(
        translator,
        "codeSandbox.flyio.error.findTooManyApps",
        new Dictionary<string, string>
        {
          ["count"] = owned.Length.ToString(CultureInfo.InvariantCulture),
          ["max"] = maxApps.ToString(CultureInfo.InvariantCulture)
        },
        "Refusing to enumerate {{count}} Fly sandbox apps (cap {{max}}): requests are paced account-wide, so this sweep would take longer than the caller can wait. Raise FLY_FIND_MAX_APPS deliberately rather than reading a partial sweep."));
    }
    return owned;
  }

  // -------------------------------------------------------------------------
  // Lifecycle & destruction
  // -------------------------------------------------------------------------

  private static string DescribeDestroyFailure(string step, string id, Exception error)
  {
    var status = error is FlyApiError apiErr ? $"HTTP {apiErr.Status}" : "no HTTP status";
    return $"Fly sandbox destroy failed at the {step} for {id} ({status}): {error.Message}";
  }

  private async Task<(bool AppGone, List<FlySandboxMachine> Machines, List<FlySandboxVolume> Volumes)> ReadAttemptAppStateAsync(string app, CancellationToken signal)
  {
    var machinesTask = RequestForDestructionAsync($"/apps/{app}/machines", new FlyRequestOptions(NullOn: [404]), signal);
    var volumesTask = RequestForDestructionAsync($"/apps/{app}/volumes", new FlyRequestOptions(NullOn: [404]), signal);
    await Task.WhenAll(machinesTask, volumesTask);
    var mNode = await machinesTask;
    var vNode = await volumesTask;
    if (mNode is JsonArray && vNode is JsonArray)
    {
      return (
        false,
        ParseMachines(mNode),
        ParseVolumes(vNode).Where(v => v.State is not ("destroyed" or "destroying")).ToList());
    }
    var existing = await RequestForDestructionAsync($"/apps/{app}", new FlyRequestOptions(NullOn: [404]), signal);
    if (existing is not null)
      throw new InvalidOperationException($"Fly app \"{app}\" exists but its live-state listing failed");
    return (true, [], []);
  }

  private static string? RecordedMachineId(FlyCreateAttempt intent)
  {
    if (!string.IsNullOrEmpty(intent.MachineId)) return intent.MachineId;
    var prefix = $"{intent.AppName}:";
    if (intent.SandboxId is null || !intent.SandboxId.StartsWith(prefix, StringComparison.Ordinal)) return null;
    var tail = intent.SandboxId[prefix.Length..];
    return tail.Length > 0 ? tail : null;
  }

  private static bool HasUnresolvedMachineIdentity(FlyCreateAttempt intent)
  {
    if (!string.IsNullOrEmpty(RecordedMachineId(intent))) return false;
    var legacyUnknown = intent.MachineCreateOutcome is null &&
      intent.MachineCreateFailed != true &&
      string.IsNullOrEmpty(intent.MachineId) &&
      string.IsNullOrEmpty(intent.SandboxId) &&
      intent.MachineAdopted != true;
    return legacyUnknown ||
      intent.MachineCreateOutcome is "pending" or "unknown" or "accepted" ||
      !string.IsNullOrEmpty(intent.MachineId) ||
      !string.IsNullOrEmpty(intent.SandboxId) ||
      intent.MachineAdopted == true;
  }

  public Task DestroyAsync(string id, CancellationToken cancel = default) =>
    DestroyWithSignalAsync(id, cancel, requireExplicitSignal: false);

  public Task DestroyAsync(string id, CancellationToken? signal) =>
    DestroyWithSignalAsync(id, signal, requireExplicitSignal: true);

  private async Task DestroyWithSignalAsync(string id, CancellationToken? signal, bool requireExplicitSignal)
  {
    if (requireExplicitSignal && signal is null)
      throw new InvalidOperationException("Fly destruction requires its lifecycle lock signal");
    var ct = signal ?? CancellationToken.None;
    var (app, machineId) = ParseSandboxId(id, translator);

    var volumeIds = new List<string>();
    var privateRoutes = new Dictionary<string, string>(StringComparer.Ordinal);
    string? createAttemptId = null;
    FlySandboxMachine? observedMachine = null;

    try
    {
      var node = await RequestForDestructionAsync($"/apps/{app}/machines/{machineId}", new FlyRequestOptions(NullOn: [404]), ct);
      observedMachine = ParseMachine(node);
      if (observedMachine?.Config?.Metadata is { } meta)
      {
        privateRoutes = DecodePrivateRoutes(meta.GetValueOrDefault($"{metadataPrefix}.{PrivateRoutesMetadataSuffix}"));
        meta.TryGetValue($"{metadataPrefix}.createAttempt", out createAttemptId);
      }
      if (!AppPerProject() && observedMachine?.Config?.Mounts is { } mounts)
      {
        foreach (var m in mounts)
          if (!string.IsNullOrEmpty(m.Volume)) volumeIds.Add(m.Volume);
      }
    }
    catch (Exception ex)
    {
      if (ct.IsCancellationRequested) ct.ThrowIfCancellationRequested();
      logger?.Warn("Could not read the Fly Machine before destroy", new { id, error = ex.Message });
    }

    var journal = config.CreateAttemptJournal;
    if (journal is not null)
    {
      var durable = await journal.ForAppAsync(app, ct);
      ct.ThrowIfCancellationRequested();
      var intent = durable.FirstOrDefault(c => c.AttemptId == createAttemptId && RecordedMachineId(c) == machineId)
        ?? durable.FirstOrDefault(c => c.SandboxId == id);
      if (intent is null && observedMachine is not null)
        intent = await JournalLegacyMachineAsync(app, observedMachine, null, ct);
      if (intent is not null)
      {
        var current = await journal.GetAsync(intent.AttemptId, ct);
        ct.ThrowIfCancellationRequested();
        if (current is null) throw new InvalidOperationException($"Fly create attempt \"{intent.AttemptId}\" disappeared");
        var durableMachineId = RecordedMachineId(current);
        if (durableMachineId != machineId)
        {
          throw new InvalidOperationException(
            $"Refusing to retire attempt \"{current.AttemptId}\": caller named Machine \"{machineId}\" but durable identity is \"{durableMachineId ?? "unresolved"}\"");
        }
        var forgotten = await RetireCreateAttemptAsync(current, ct, deleteApp: AppPerProject(), forget: true, expectedAppName: app, expectedMachineId: machineId);
        if (!forgotten)
          throw new InvalidOperationException($"Could not complete every cleanup step for \"{id}\"; its intent was retained");
        return;
      }
      if (durable.Count > 0)
        throw new InvalidOperationException($"Refusing to destroy \"{id}\" without its durable ownership record; {durable.Count} other attempt(s) remain");
      throw new InvalidOperationException($"Refusing to destroy \"{id}\" before its legacy ownership can be journaled");
    }

    try
    {
      await RequestForDestructionAsync($"/apps/{app}/machines/{machineId}?force=true", new FlyRequestOptions(Method: "DELETE", NullOn: [404]), ct);
    }
    catch (Exception ex)
    {
      if (ct.IsCancellationRequested) ct.ThrowIfCancellationRequested();
      logger?.Error("Failed to destroy Fly Machine", new { id, error = ex.Message });
      throw new InvalidOperationException(DescribeDestroyFailure("machine delete", id, ex), ex);
    }

    if (AppPerProject())
    {
      Exception? appError = null;
      try
      {
        var (appGone, machines, _) = await ReadAttemptAppStateAsync(app, ct);
        if (machines.Count > 0) throw new InvalidOperationException($"Refusing to delete Fly app \"{app}\" while a Machine remains");
        if (!appGone)
          await RequestForDestructionAsync($"/apps/{app}", new FlyRequestOptions(Method: "DELETE", NullOn: [404]), ct);
      }
      catch (Exception ex)
      {
        appError = ex;
        logger?.Error("Failed to delete Fly sandbox app — its volumes and 6PN network may leak", new { app, error = ex.Message });
      }
      await ReleasePrivateRoutesAsync(privateRoutes, ct, NetworkFor(app));
      if (appError is not null)
        throw new InvalidOperationException(DescribeDestroyFailure("app delete", id, appError), appError);
      return;
    }

    foreach (var volId in volumeIds)
    {
      try
      {
        await RequestForDestructionAsync($"/apps/{app}/volumes/{volId}", new FlyRequestOptions(Method: "DELETE", NullOn: [404]), ct);
      }
      catch (Exception ex)
      {
        if (ct.IsCancellationRequested) ct.ThrowIfCancellationRequested();
        logger?.Warn("Failed to remove Fly volume", new { app, volId, error = ex.Message });
      }
    }
    await ReleasePrivateRoutesAsync(privateRoutes, ct, NetworkFor(app));
  }

  public async Task DestroyAppAsync(string projectId, string? expectedAppName = null, CancellationToken? signal = null)
  {
    if (signal is null) throw new InvalidOperationException("Fly app destruction requires its lifecycle lock signal");
    var ct = signal.Value;
    if (!AppPerProject())
      throw new InvalidOperationException("Refusing to delete a shared Fly app as though a caller exclusively owned it");
    var app = AppNameForProject(AppPrefix(), projectId, translator);
    if (expectedAppName is not null && expectedAppName != app)
      throw new InvalidOperationException($"Refusing to delete Fly app \"{expectedAppName}\": its durable identity resolves to \"{app}\"");

    var listed = await RequestForDestructionAsync($"/apps/{app}/machines", new FlyRequestOptions(NullOn: [404]), ct);
    var machines = ParseMachines(listed);
    var routes = new Dictionary<string, string>(StringComparer.Ordinal);
    foreach (var m in machines)
    {
      foreach (var (k, v) in DecodePrivateRoutes(m.Config?.Metadata?.GetValueOrDefault($"{metadataPrefix}.{PrivateRoutesMetadataSuffix}")))
        routes[k] = v;
    }

    var journal = config.CreateAttemptJournal;
    if (journal is not null)
    {
      var durable = new Dictionary<string, FlyCreateAttempt>(StringComparer.Ordinal);
      foreach (var intent in await journal.ForAppAsync(app, ct)) durable[intent.AttemptId] = intent;
      foreach (var m in machines)
      {
        var createAttemptId = m.Config?.Metadata?.GetValueOrDefault($"{metadataPrefix}.createAttempt");
        var known = durable.Values.Any(i => i.AppName == app && ((i.AttemptId == createAttemptId && RecordedMachineId(i) == m.Id) || i.SandboxId == $"{app}:{m.Id}"));
        if (!known)
        {
          var adopted = await JournalLegacyMachineAsync(app, m, projectId, ct);
          durable[adopted.AttemptId] = adopted;
        }
      }
      if (durable.Count == 0)
      {
        var adopted = await JournalLegacyAppAsync(app, projectId, ct);
        durable[adopted.AttemptId] = adopted;
      }
      if (!journal.SupportsLock)
        throw new InvalidOperationException($"Refusing to retire Fly app \"{app}\" without its lifecycle lock");
      foreach (var deleteApp in new[] { false, true })
      {
        foreach (var snap in durable.Values.ToArray())
        {
          var current = await journal.GetAsync(snap.AttemptId, ct);
          ct.ThrowIfCancellationRequested();
          if (current is null) continue;
          await RetireCreateAttemptAsync(current, ct, deleteApp: deleteApp, forget: deleteApp, expectedAppName: app);
        }
      }
      foreach (var attemptId in durable.Keys)
      {
        if (await journal.GetAsync(attemptId, ct) is not null)
          throw new InvalidOperationException($"Fly app \"{app}\" retirement has not fully settled");
      }
      return;
    }

    foreach (var m in machines)
      await RequestForDestructionAsync($"/apps/{app}/machines/{m.Id}?force=true", new FlyRequestOptions(Method: "DELETE", NullOn: [404]), ct);
    await ReleasePrivateRoutesAsync(routes, ct, NetworkFor(app));
    var (appGone, remainingMachines, _) = await ReadAttemptAppStateAsync(app, ct);
    if (remainingMachines.Count > 0)
      throw new InvalidOperationException($"Refusing to delete Fly app \"{app}\" while a Machine remains");
    if (!appGone)
      await RequestForDestructionAsync($"/apps/{app}", new FlyRequestOptions(Method: "DELETE", NullOn: [404]), ct);
  }

  public async Task DestroyAttemptAsync(string attemptId, CancellationToken? signal = null)
  {
    if (signal is null) throw new InvalidOperationException("Fly attempt destruction requires its lifecycle lock signal");
    if (AppPerProject())
      throw new InvalidOperationException("Use explicit per-project app destruction for a per-project Fly attempt");
    var journal = config.CreateAttemptJournal ?? throw new InvalidOperationException("Fly attempt destruction requires its durable journal");
    var snapshot = await journal.GetAsync(attemptId, signal.Value);
    signal.Value.ThrowIfCancellationRequested();
    if (snapshot is null) return;
    var forgotten = await RetireCreateAttemptAsync(snapshot, signal.Value, deleteApp: false, forget: true, recordedResourcesOnly: true);
    if (!forgotten)
      throw new InvalidOperationException($"Could not complete exact-resource cleanup for attempt \"{attemptId}\"; its intent was retained");
  }

  public async Task<FlyCreateReconcileSummary> ReconcileCreateAttemptsAsync(
    long? nowMs = null,
    int? createTimeoutMs = null,
    string? attemptId = null,
    CancellationToken cancel = default)
  {
    var journal = config.CreateAttemptJournal;
    if (journal is null) return new FlyCreateReconcileSummary(0, 0);
    var now = nowMs ?? clock.GetUtcNow().ToUnixTimeMilliseconds();
    var cutoff = DateTimeOffset.FromUnixTimeMilliseconds(now - (createTimeoutMs ?? 15 * 60_000));
    var intents = (await journal.ReclaimableAsync(cutoff, cancel))
      .Where(i => string.IsNullOrEmpty(attemptId) || i.AttemptId == attemptId)
      .ToArray();
    var expiredCreatingIds = new HashSet<string>(intents.Where(i => i.State == "creating").Select(i => i.AttemptId), StringComparer.Ordinal);
    var deleted = 0;
    var failed = 0;
    foreach (var intent in intents)
    {
      try
      {
        if (!journal.SupportsLock) throw new InvalidOperationException("Attempt settlement requires its lifecycle lock");
        var forgotten = await journal.WithLockAsync(intent, async (signal, generation) =>
        {
          var current = await journal.GetAsync(intent.AttemptId, signal);
          if (current is null || current.State == "serving") return false;
          if (current.State == "creating")
          {
            var stillExpired = (await journal.ReclaimableAsync(cutoff, signal)).Any(c => c.AttemptId == intent.AttemptId);
            if (!stillExpired) return false;
          }
          signal.ThrowIfCancellationRequested();
          var failedMachineSweep = current.MachineCreateFailed == true;
          if (current.State is "failed" or "creating")
            await journal.RetireAsync(current.AttemptId, generation, signal);
          signal.ThrowIfCancellationRequested();
          var settled = await SettleCreateAttemptAsync(current, signal, generation, automatic: true, retire: failedMachineSweep, failedMachineSweep: failedMachineSweep, deleteApp: true, forget: true, expiredCreatingIds: expiredCreatingIds);
          if (failedMachineSweep && !settled)
            throw new InvalidOperationException($"Fly failed-create sweep for \"{current.AttemptId}\" remains incomplete");
          return settled;
        }, cancel);
        if (forgotten) deleted++;
      }
      catch (Exception ex) when (!ex.Message.Contains("no longer settleable", StringComparison.Ordinal))
      {
        failed++;
        logger?.Warn("Could not reconcile a Fly create attempt; retaining its durable intent", new { attemptId = intent.AttemptId, app = intent.AppName, error = ex.Message });
      }
    }
    return new FlyCreateReconcileSummary(deleted, failed);
  }

  private async Task<FlyCreateAttempt> JournalLegacyMachineAsync(string app, FlySandboxMachine machine, string? fallbackProjectId, CancellationToken cancel)
  {
    var journal = config.CreateAttemptJournal ?? throw new InvalidOperationException("Legacy Machine adoption requires its durable journal");
    var meta = machine.Config?.Metadata ?? new Dictionary<string, string>(StringComparer.Ordinal);
    var projectId = meta.GetValueOrDefault($"{metadataPrefix}.projectId") ?? fallbackProjectId;
    if (string.IsNullOrEmpty(projectId) && AppPerProject())
    {
      var prefix = $"{AppPrefix()}-";
      if (app.StartsWith(prefix, StringComparison.Ordinal))
      {
        var candidate = app[prefix.Length..];
        if (!string.IsNullOrEmpty(candidate) && AppNameForProject(AppPrefix(), candidate, translator) == app)
          projectId = candidate;
      }
    }
    if (string.IsNullOrEmpty(projectId))
      throw new InvalidOperationException($"Refusing to destroy legacy Machine \"{machine.Id}\" without its project identity");
    var sandboxId = $"{app}:{machine.Id}";
    var attemptId = $"legacy:{sandboxId}";
    var existing = await journal.GetAsync(attemptId, cancel);
    if (existing is not null)
    {
      await journal.MarkMachineAdoptedAsync(attemptId, cancel);
      if (string.IsNullOrEmpty(existing.SandboxId))
        await journal.MarkStateAsync(attemptId, existing.State == "creating" ? "serving" : existing.State, sandboxId, cancel);
      return await journal.GetAsync(attemptId, cancel) ?? throw new InvalidOperationException($"Could not persist legacy ownership for \"{sandboxId}\"");
    }
    await journal.BeginAsync(new FlyCreateAttemptBegin(attemptId, projectId, app, meta.GetValueOrDefault("molecule.production") ?? projectId, "serving", sandboxId, true), cancel);
    return await journal.GetAsync(attemptId, cancel) ?? throw new InvalidOperationException($"Could not persist legacy ownership for \"{sandboxId}\"");
  }

  private async Task<FlyCreateAttempt> JournalLegacyAppAsync(string app, string projectId, CancellationToken cancel)
  {
    var journal = config.CreateAttemptJournal ?? throw new InvalidOperationException("Legacy app adoption requires its durable journal");
    var attemptId = $"legacy:{app}:app";
    var existing = await journal.GetAsync(attemptId, cancel);
    if (existing is not null) return existing;
    await journal.BeginAsync(new FlyCreateAttemptBegin(attemptId, projectId, app), cancel);
    await journal.MarkStateAsync(attemptId, "serving", null, cancel);
    return await journal.GetAsync(attemptId, cancel) ?? throw new InvalidOperationException($"Could not persist legacy ownership for app \"{app}\"");
  }

  private async Task<bool> RetireCreateAttemptAsync(
    FlyCreateAttempt snapshot,
    CancellationToken outerSignal,
    bool deleteApp,
    bool forget,
    bool recordedResourcesOnly = false,
    string? expectedAppName = null,
    string? expectedMachineId = null)
  {
    var journal = config.CreateAttemptJournal;
    if (journal is null || !journal.SupportsLock)
      throw new InvalidOperationException("Attempt settlement requires its lifecycle lock");
    return await journal.WithLockAsync(snapshot, async (lockSignal, generation) =>
    {
      using var linked = CancellationTokenSource.CreateLinkedTokenSource(outerSignal, lockSignal);
      var signal = linked.Token;
      signal.ThrowIfCancellationRequested();
      var current = await journal.GetAsync(snapshot.AttemptId, signal);
      signal.ThrowIfCancellationRequested();
      if (current is null) return false;
      if ((expectedAppName is not null && current.AppName != expectedAppName) ||
          (expectedMachineId is not null && RecordedMachineId(current) != expectedMachineId))
      {
        throw new InvalidOperationException($"Fly create attempt \"{snapshot.AttemptId}\" changed outside the caller-validated scope");
      }
      if (current.State != "abandoned")
      {
        await journal.RetireAsync(current.AttemptId, generation, signal);
        signal.ThrowIfCancellationRequested();
      }
      return await SettleCreateAttemptAsync(current, signal, generation, automatic: false, retire: true, failedMachineSweep: false, deleteApp: deleteApp, forget: forget, recordedResourcesOnly: recordedResourcesOnly, expectedAppName: expectedAppName, expectedMachineId: expectedMachineId);
    }, outerSignal);
  }

  private async Task<bool> SettleCreateAttemptAsync(
    FlyCreateAttempt snapshot,
    CancellationToken signal,
    int generation,
    bool automatic,
    bool retire,
    bool failedMachineSweep,
    bool deleteApp,
    bool forget,
    HashSet<string>? expiredCreatingIds = null,
    bool recordedResourcesOnly = false,
    string? expectedAppName = null,
    string? expectedMachineId = null)
  {
    var journal = config.CreateAttemptJournal ?? throw new InvalidOperationException("A durable create-attempt journal is required for settlement");
    var appRequired = deleteApp && AppPerProject();
    var mayDeleteApp = appRequired && !automatic;

    async Task<FlyCreateAttempt> FreshAsync()
    {
      signal.ThrowIfCancellationRequested();
      await journal.AssertGenerationAsync(snapshot.AttemptId, generation, signal);
      var current = await journal.GetAsync(snapshot.AttemptId, signal);
      signal.ThrowIfCancellationRequested();
      if (current is null || (current.Generation ?? 1) != generation)
        throw new InvalidOperationException($"Fly create attempt \"{snapshot.AttemptId}\" was superseded");
      if (current.State is not ("failed" or "abandoned"))
        throw new InvalidOperationException($"Fly create attempt \"{snapshot.AttemptId}\" is no longer settleable");
      if ((expectedAppName is not null && current.AppName != expectedAppName) ||
          (expectedMachineId is not null && RecordedMachineId(current) != expectedMachineId))
        throw new InvalidOperationException($"Fly create attempt \"{snapshot.AttemptId}\" changed outside the caller-validated scope");
      return current;
    }

    FlySandboxMachine? OwnMachine(List<FlySandboxMachine> machines, FlyCreateAttempt intent)
    {
      var recId = RecordedMachineId(intent);
      if (!string.IsNullOrEmpty(recId)) return machines.FirstOrDefault(m => m.Id == recId);
      if (recordedResourcesOnly) return null;
      return machines.FirstOrDefault(m => m.Name == intent.AttemptId || m.Config?.Metadata?.GetValueOrDefault($"{metadataPrefix}.createAttempt") == intent.AttemptId);
    }

    async Task<bool> HasActiveSiblingAsync(FlyCreateAttempt intent)
    {
      var siblings = await journal.ForAppAsync(intent.AppName, signal);
      return siblings.Any(c => c.AttemptId != intent.AttemptId && (c.State == "serving" || (c.State == "creating" && !(expiredCreatingIds?.Contains(c.AttemptId) ?? false))));
    }

    var releasedMachineIds = new HashSet<string>(StringComparer.Ordinal);
    var releasedVolumeIds = new HashSet<string>(StringComparer.Ordinal);

    var intent = await FreshAsync();
    var (appGone, machines, volumes) = await ReadAttemptAppStateAsync(intent.AppName, signal);
    var machine = OwnMachine(machines, intent);
    if (machine is not null && string.IsNullOrEmpty(RecordedMachineId(intent)))
    {
      await journal.RecordMachineObservationAsync(intent.AttemptId, generation, machine.Id, signal);
      intent = await FreshAsync();
    }
    if (automatic && machine is not null && (intent.MachineCreatedByAttemptId != intent.AttemptId || intent.MachineId != machine.Id))
      throw new InvalidOperationException($"Fly Machine \"{machine.Id}\" for attempt \"{intent.AttemptId}\" has no matching accepted-POST provenance; KEEP");
    if (failedMachineSweep && machine is not null)
      throw new InvalidOperationException($"Fly Machine \"{machine.Id}\" appeared during failed-create sweep; KEEP");
    if (!retire && machine is not null && (ActiveMachineStates.Contains(machine.State ?? "created") || intent.Volumes.Any(v => v.Workspace)))
      return false;

    if (machine is not null)
    {
      intent = await FreshAsync();
      await DeleteRetiredAsync(intent, generation, $"/apps/{intent.AppName}/machines/{machine.Id}?force=true", signal);
      releasedMachineIds.Add(machine.Id);
    }

    foreach (var rec in intent.Volumes.ToArray())
    {
      intent = await FreshAsync();
      var volIntent = intent.Volumes.FirstOrDefault(c => c.Name == rec.Name || (rec.Id is not null && c.Id == rec.Id));
      if (volIntent is null || (volIntent.Resolved == true && string.IsNullOrEmpty(volIntent.Id))) continue;
      (appGone, machines, volumes) = await ReadAttemptAppStateAsync(intent.AppName, signal);
      if (appGone) continue;
      if (automatic && (volIntent.CreatedByAttemptId != intent.AttemptId || volIntent.Resolved != true))
        throw new InvalidOperationException($"Fly volume \"{volIntent.Id ?? volIntent.Name}\" for attempt \"{intent.AttemptId}\" has no matching accepted-POST provenance; KEEP");
      if (string.IsNullOrEmpty(volIntent.Id) || (!retire && volIntent.Workspace)) continue;
      var liveVol = volumes.FirstOrDefault(v => v.Id == volIntent.Id);
      if (!string.IsNullOrEmpty(liveVol?.AttachedMachineId)) continue;
      await DeleteRetiredAsync(intent, generation, $"/apps/{intent.AppName}/volumes/{volIntent.Id}", signal);
      releasedVolumeIds.Add(volIntent.Id);
    }

    intent = await FreshAsync();
    (appGone, machines, volumes) = await ReadAttemptAppStateAsync(intent.AppName, signal);
    if (intent.Addresses.Count > 0 && (machines.Any(m => m.Id != machine?.Id) || await HasActiveSiblingAsync(intent)))
      return false;

    foreach (var recAddr in intent.Addresses.ToArray())
    {
      intent = await FreshAsync();
      var addr = intent.Addresses.FirstOrDefault(c => c.TargetApp == recAddr.TargetApp && c.Network == recAddr.Network);
      if (addr is null || (addr.Resolved && !addr.Owned)) continue;
      if (!addr.Owned || string.IsNullOrEmpty(addr.Ip)) continue;
      await DeleteRetiredAsync(intent, generation, $"/apps/{addr.TargetApp}/ip_assignments/{Uri.EscapeDataString(addr.Ip)}", signal);
      await journal.RecordAddressAsync(intent.AttemptId, addr with { Owned = false, Resolved = true }, signal);
    }

    intent = await FreshAsync();
    (appGone, machines, volumes) = await ReadAttemptAppStateAsync(intent.AppName, signal);
    var appSettled = appGone;
    if (mayDeleteApp && !appGone)
    {
      if (await HasActiveSiblingAsync(intent)) return false;
      if (machines.Count > 0 || ((automatic || !retire) && volumes.Count > 0)) return false;
      await DeleteRetiredAsync(intent, generation, $"/apps/{intent.AppName}", signal);
      appSettled = true;
    }

    if (automatic && appRequired && !appSettled && !HasUnresolvedMachineIdentity(intent)) return false;
    if (!forget) return false;
    intent = await FreshAsync();
    if (!appSettled && HasUnresolvedMachineIdentity(intent))
      throw new InvalidOperationException($"Fly Machine identity for attempt \"{intent.AttemptId}\" is unresolved; forgetting is KEEP");
    if (intent.Addresses.Any(a => !a.Resolved || a.Owned))
      throw new InvalidOperationException($"Fly addresses for attempt \"{intent.AttemptId}\" are not settled; KEEP");
    if (appRequired && !appSettled)
      throw new InvalidOperationException($"Fly app \"{intent.AppName}\" has no authoritative absence result; KEEP");
    await journal.ForgetAsync(intent.AttemptId, generation, signal);
    return true;
  }

  // -------------------------------------------------------------------------
  // Egress verification
  // -------------------------------------------------------------------------

  public async Task<EgressVerdict> VerifyEgressAsync(CancellationToken cancel = default)
  {
    var targets = config.EgressProbeTargets is not null
      ? ParseEgressProbeTargets(config.EgressProbeTargets)
      : ParseEgressProbeTargets(env("SANDBOX_EGRESS_PROBE_TARGETS") ?? DefaultEgressProbeTargets);

    if (targets.Length == 0)
    {
      return new EgressVerdict(
        State: "inconclusive",
        Detail: "No valid literal ip:port egress probe targets are configured.",
        Remediation:
          "Set SANDBOX_EGRESS_PROBE_TARGETS (or config.egressProbeTargets) to comma-separated " +
          "literal ip:port values — hostnames are rejected, and IPv6 literals must be bracketed.");
    }

    var timeoutMs = config.EgressProbeTimeoutMs
      ?? (int.TryParse(env("SANDBOX_EGRESS_PROBE_TIMEOUT_MS"), NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsed) ? parsed : DefaultProbeTimeoutMs);
    timeoutMs = Math.Min(15_000, Math.Max(500, timeoutMs));

    string? app = null;
    string? machineId = null;
    var ownsProbeApp = false;
    IReadOnlyList<FlyNetworkPolicyPort>? policyPorts = null;
    try
    {
      policyPorts = EgressAllowedPorts();
      for (var attempt = 0; attempt < 5; attempt++)
      {
        app = ResolveApp($"egress-probe-{Guid.NewGuid().ToString("N")[..12]}");
        var ownership = new[] { false };
        await EnsureAppAsync(app, privateRoutes: false, requireCreated: AppPerProject(), ownershipCreated: ownership, cancel: cancel);
        ownsProbeApp = ownership[0];
        if (!AppPerProject() || ownsProbeApp) break;
      }
      if (AppPerProject() && !ownsProbeApp)
        throw new InvalidOperationException("Could not allocate a fresh Fly egress probe app name");
      if (string.IsNullOrEmpty(app))
        throw new InvalidOperationException("Could not resolve a Fly egress probe app");

      machineId = await CreateProbeMachineAsync(app, cancel);
      await WaitForStartedAsync(app, machineId, null, cancel);
      var seconds = Math.Min(MaxWaitSeconds, Math.Max(1, (int)Math.Ceiling(timeoutMs / 1000.0) + ProbeExecHeadroomSeconds));
      var result = ToExecResult(await RawExec(app, machineId)(["sh", "-c", BuildEgressProbeCommand(targets, timeoutMs)], seconds, cancel));
      var appliedPolicyPorts = await ReadAppliedPolicyPortsAsync(app, cancel);
      return VerdictForProbeExit(result.ExitCode, new FlyEgressProbeContext(app, targets, policyPorts, appliedPolicyPorts));
    }
    catch (Exception ex)
    {
      return new EgressVerdict(
        State: "inconclusive",
        Detail: $"The Fly egress probe could not run: {ex.Message}",
        Remediation:
          "Check that FLY_API_TOKEN can create apps and Machines in the organization, and that " +
          "the probe image is pullable by Fly and contains `node` and `sleep`.");
    }
    finally
    {
      await DestroyProbeAsync(app, machineId, ownsProbeApp);
    }
  }

  private async Task<string> CreateProbeMachineAsync(string app, CancellationToken cancel)
  {
    var machineCfg = new JsonObject
    {
      ["image"] = config.EgressProbeImage ?? config.BaseImage ?? env("FLY_SANDBOX_IMAGE") ?? DefaultImage,
      ["env"] = new JsonObject
      {
        ["HTTP_PROXY"] = "",
        ["HTTPS_PROXY"] = "",
        ["http_proxy"] = "",
        ["https_proxy"] = "",
        ["NO_PROXY"] = "",
        ["no_proxy"] = ""
      },
      ["metadata"] = new JsonObject { [$"{metadataPrefix}.egressProbe"] = "true" },
      ["guest"] = new JsonObject { ["cpus"] = 1, ["cpu_kind"] = "shared", ["memory_mb"] = ProbeMemoryMB },
      ["init"] = new JsonObject { ["exec"] = new JsonArray { "sleep", ProbeLifetimeSeconds.ToString(CultureInfo.InvariantCulture) } },
      ["restart"] = new JsonObject { ["policy"] = "no" },
      ["auto_destroy"] = true
    };
    var node = await client.RequestAsync($"/apps/{app}/machines", new FlyRequestOptions(
      Method: "POST",
      Body: new JsonObject { ["region"] = Region(), ["config"] = machineCfg },
      Signal: cancel)) as JsonObject;
    var id = CodeSandboxSupport.ReadJsonString(node?["id"]);
    if (string.IsNullOrEmpty(id))
    {
      throw new InvalidOperationException(CodeSandboxSupport.Translate(
        translator,
        "codeSandbox.flyio.error.probeCreateFailed",
        new Dictionary<string, string> { ["app"] = app },
        "Fly egress probe Machine creation in app \"{{app}}\" returned no id."));
    }
    return id;
  }

  private async Task DestroyProbeAsync(string? app, string? machineId, bool appCreated)
  {
    if (string.IsNullOrEmpty(app)) return;
    if (!string.IsNullOrEmpty(machineId))
    {
      try { await client.RequestAsync($"/apps/{app}/machines/{machineId}?force=true", new FlyRequestOptions(Method: "DELETE", NullOn: [404])); }
      catch (Exception ex) { logger?.Warn("Failed to remove the Fly egress probe Machine", new { app, machineId, error = ex.Message }); }
    }
    if (!AppPerProject() || !appCreated) return;
    try { await client.RequestAsync($"/apps/{app}", new FlyRequestOptions(Method: "DELETE", NullOn: [404])); }
    catch (Exception ex) { logger?.Warn("Failed to delete the Fly egress probe app", new { app, error = ex.Message }); }
  }

  // -------------------------------------------------------------------------
  // Exec transport & detach-and-poll engine
  // -------------------------------------------------------------------------

  private delegate Task<FlySandboxExecResponse> RawExecFunc(string[] command, int timeoutSeconds, CancellationToken cancel);

  private static int ExecPreconditionDelayMs(int attempt)
  {
    var last = ExecPreconditionBackoffMs.Length - 1;
    return ExecPreconditionBackoffMs[Math.Min(Math.Max(attempt - 1, 0), last)];
  }

  private async Task<string?> ReadMachineStateAsync(string app, string machineId, CancellationToken cancel)
  {
    try
    {
      var node = await client.RequestAsync($"/apps/{app}/machines/{machineId}", new FlyRequestOptions(NullOn: [404], Signal: cancel));
      return CodeSandboxSupport.ReadJsonString((node as JsonObject)?["state"]);
    }
    catch
    {
      return null;
    }
  }

  private async Task<Exception> WithMachineStateAsync(Exception error, string app, string machineId, string? knownState, CancellationToken cancel)
  {
    if (error is not FlyApiError { Status: 412 } apiErr) return error;
    if (Regex.IsMatch(apiErr.Message, "machine state:", RegexOptions.IgnoreCase)) return error;
    var state = knownState ?? await ReadMachineStateAsync(app, machineId, cancel) ?? "unreadable";
    return new FlyApiError(apiErr.Method, apiErr.Path, apiErr.Status, $"{apiErr.Body} (machine {machineId} state: {state})", apiErr, translator);
  }

  private RawExecFunc RawExec(string app, string machineId, AttemptContext? owner = null)
  {
    return async (command, timeoutSeconds, cancel) =>
    {
      var deadline = clock.GetUtcNow().ToUnixTimeMilliseconds() + ExecPreconditionBudgetMs;
      for (var attempt = 1; ; attempt++)
      {
        try
        {
          var cmdArr = new JsonArray();
          foreach (var part in command) cmdArr.Add(part);
          var req = new FlyRequestOptions(
            Method: "POST",
            Body: new JsonObject { ["command"] = cmdArr, ["timeout"] = timeoutSeconds },
            TimeoutMs: (timeoutSeconds + 15) * 1000,
            RetryStatuses: [404],
            Signal: owner?.Signal ?? cancel);
          var path = $"/apps/{app}/machines/{machineId}/exec";
          var node = owner is not null
            ? await RequestForAttemptAsync(owner, path, req)
            : await client.RequestAsync(path, req);
          if (node is not JsonObject obj) return new FlySandboxExecResponse();
          return new FlySandboxExecResponse(
            Stdout: CodeSandboxSupport.ReadJsonString(obj["stdout"]),
            Stderr: CodeSandboxSupport.ReadJsonString(obj["stderr"]),
            ExitCode: CodeSandboxSupport.ReadJsonInt32(obj["exit_code"]),
            ExitSignal: CodeSandboxSupport.ReadJsonInt32(obj["exit_signal"]));
        }
        catch (Exception ex)
        {
          var state = ex is FlyApiError { Status: 412 } ? await ReadMachineStateAsync(app, machineId, cancel) : null;
          if (!IsTransientExecPrecondition(ex, state))
            throw await WithMachineStateAsync(ex, app, machineId, state, cancel);
          if (attempt >= ExecPreconditionAttempts || clock.GetUtcNow().ToUnixTimeMilliseconds() >= deadline)
            throw await WithMachineStateAsync(ex, app, machineId, state, cancel);
          if (state != "started")
          {
            try { await WaitForStartedAsync(app, machineId, owner, cancel); }
            catch { /* retry anyway */ }
          }
          await client.SleepAsync(ExecPreconditionDelayMs(attempt), cancel);
        }
      }
    };
  }

  private async Task WriteScriptChunkedAsync(RawExecFunc rawExec, string path, string script, CancellationToken cancel)
  {
    var b64 = Convert.ToBase64String(Encoding.UTF8.GetBytes(script));
    for (var i = 0; i < b64.Length || i == 0; i += ScriptSpillChunkBase64)
    {
      var first = i == 0;
      var chunk = b64.Length == 0 ? "" : b64.Substring(i, Math.Min(ScriptSpillChunkBase64, b64.Length - i));
      var write = $"printf %s {CodeSandboxSupport.ShellQuote(chunk)} | base64 -d {(first ? ">" : ">>")} {path}";
      var written = ToExecResult(await rawExec(["sh", "-c", first ? $"mkdir -p {ExecWorkDir} && {write}" : write], ControlExecTimeoutSeconds, cancel));
      if (written.ExitCode != 0)
      {
        var detail = !string.IsNullOrEmpty(written.Stderr) ? written.Stderr : written.Stdout;
        throw new InvalidOperationException(first
          ? $"Failed to create the Fly exec work dir or stage the script: {detail}"
          : $"Failed to stage a Fly exec script chunk: {detail}");
      }
    }
  }

  private async Task<SandboxExecResult> ExecCommandAsync(
    RawExecFunc rawExec,
    string command,
    SandboxExecOptions? opts,
    string defaultCwd,
    CancellationToken cancel)
  {
    var budgetMs = opts?.Timeout ?? DefaultExecTimeoutMs;
    var script = BuildScript(command, opts, defaultCwd, translator);

    if (budgetMs <= DirectExecBudgetSeconds * 1000)
    {
      var seconds = Math.Max(1, Math.Min((int)Math.Ceiling(budgetMs / 1000.0), FlyExecMaxTimeoutSeconds));
      if (script.Length > FlyExecMaxArgBytes)
      {
        var path = $"{ExecWorkDir}/direct-{Guid.NewGuid().ToString("N")[..16]}.sh";
        await WriteScriptChunkedAsync(rawExec, path, script, cancel);
        return ToExecResult(await rawExec(["sh", "-c", $"sh {path}; ec=$?; rm -f {path}; exit $ec"], seconds, cancel));
      }
      return ToExecResult(await rawExec(["sh", "-c", script], seconds, cancel));
    }

    return await ExecDetachedAsync(rawExec, script, budgetMs, cancel);
  }

  private async Task<(int Stdout, int Stderr)> SpoolSizesAsync(RawExecFunc rawExec, string outPath, string errPath, CancellationToken cancel)
  {
    var sizes = ToExecResult(await rawExec(
      ["sh", "-c", $"stat -c %s {outPath} 2>/dev/null || echo 0; stat -c %s {errPath} 2>/dev/null || echo 0"],
      ControlExecTimeoutSeconds,
      cancel));
    if (sizes.ExitCode != 0)
      throw new InvalidOperationException($"Failed to inspect the detached command's output files: {(string.IsNullOrEmpty(sizes.Stderr) ? sizes.Stdout : sizes.Stderr)}");
    var lines = sizes.Stdout.Trim().Split('\n');
    var outSize = lines.Length > 0 && int.TryParse(lines[0].Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var o) ? o : 0;
    var errSize = lines.Length > 1 && int.TryParse(lines[1].Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var e) ? e : 0;
    return (outSize, errSize);
  }

  private async Task<string> CollectSpoolAsync(RawExecFunc rawExec, string path, int size, CancellationToken cancel)
  {
    using var ms = new MemoryStream();
    var chunkBytes = CollectChunkBytes;
    for (var offset = 0; offset < size;)
    {
      byte[]? received = null;
      var want = 0;
      var receivedBytes = 0;
      for (var attempt = 1; attempt <= CollectAttempts; attempt++)
      {
        want = Math.Min(chunkBytes, size - offset);
        var read = ToExecResult(await rawExec(
          ["sh", "-c", $"tail -c +{offset + 1} {path} 2>/dev/null | head -c {want} | base64 -w0"],
          ControlExecTimeoutSeconds,
          cancel));
        if (read.ExitCode != 0)
          throw new InvalidOperationException($"Failed to read the detached command's output back: {(string.IsNullOrEmpty(read.Stderr) ? read.Stdout : read.Stderr)}");
        var decoded = Convert.FromBase64String(read.Stdout.Trim());
        receivedBytes = decoded.Length;
        if (decoded.Length == want)
        {
          received = decoded;
          break;
        }
        chunkBytes = Math.Max(MinCollectChunkBytes, want / 2);
        logger?.Warn("Fly returned a short output read; retrying in a smaller chunk", new { path, offset, want, received = decoded.Length, chunkBytes, attempt });
      }
      if (received is null)
      {
        throw new InvalidOperationException(
          $"The detached command's output could not be collected: the Fly exec transport " +
          $"returned {receivedBytes} of {want} bytes at offset {offset} of {path}, over " +
          $"{CollectAttempts} reads with the chunk shrunk to {chunkBytes} bytes. The command " +
          "itself finished; this is an output-collection (transport) failure — run it again.");
      }
      ms.Write(received, 0, received.Length);
      offset += want;
    }
    return Encoding.UTF8.GetString(ms.ToArray());
  }

  private async Task<SandboxExecResult> ExecDetachedAsync(RawExecFunc rawExec, string script, int budgetMs, CancellationToken cancel)
  {
    var runId = Guid.NewGuid().ToString("N")[..16];
    var scriptPath = $"{ExecWorkDir}/{runId}.sh";
    var outPath = $"{ExecWorkDir}/{runId}.out";
    var errPath = $"{ExecWorkDir}/{runId}.err";
    var rcPath = $"{ExecWorkDir}/{runId}.rc";

    await WriteScriptChunkedAsync(rawExec, scriptPath, script, cancel);

    var waitSteps = LaunchWaitSeconds * 5;
    var launcher = string.Join('\n',
    [
      $"nohup sh -c 'sh {scriptPath} > {outPath} 2> {errPath}; printf %s \"$?\" > {rcPath}' > /dev/null 2>&1 < /dev/null &",
      $"printf %s {runId}",
      $"i=0; while [ ! -s {rcPath} ] && [ \"$i\" -lt {waitSteps} ]; do sleep 0.2; i=$((i+1)); done",
      $"if [ -s {rcPath} ]; then printf '\\n{LaunchDoneMarker} %s %s %s\\n' \"$(cat {rcPath})\" \"$(stat -c %s {outPath} 2>/dev/null || echo 0)\" \"$(stat -c %s {errPath} 2>/dev/null || echo 0)\"; fi"
    ]);

    var deadline = clock.GetUtcNow().ToUnixTimeMilliseconds() + budgetMs;
    var launch = ToExecResult(await rawExec(["sh", "-c", launcher], ControlExecTimeoutSeconds, cancel));
    if (launch.ExitCode != 0)
    {
      throw new InvalidOperationException(CodeSandboxSupport.Translate(
        translator,
        "codeSandbox.flyio.error.launchFailed",
        new Dictionary<string, string> { ["error"] = string.IsNullOrEmpty(launch.Stderr) ? launch.Stdout : launch.Stderr },
        "Failed to launch detached command on Fly Machine: {{error}}"));
    }

    var doneMatch = LaunchDoneRegex.Match(launch.Stdout);
    string? rc = doneMatch.Success ? doneMatch.Groups[1].Value : null;
    (int Stdout, int Stderr)? sizes = doneMatch.Success
      ? (int.Parse(doneMatch.Groups[2].Value, CultureInfo.InvariantCulture), int.Parse(doneMatch.Groups[3].Value, CultureInfo.InvariantCulture))
      : null;

    while (rc is null && clock.GetUtcNow().ToUnixTimeMilliseconds() < deadline)
    {
      await client.SleepAsync(detachedPollIntervalMs, cancel);
      var poll = ToExecResult(await rawExec(["sh", "-c", $"cat {rcPath} 2>/dev/null"], ControlExecTimeoutSeconds, cancel));
      var val = poll.Stdout.Trim();
      if (!string.IsNullOrEmpty(val))
      {
        rc = val;
        break;
      }
    }

    var resolvedSizes = sizes ?? await SpoolSizesAsync(rawExec, outPath, errPath, cancel);
    var stdout = await CollectSpoolAsync(rawExec, outPath, Math.Min(resolvedSizes.Stdout, MaxCapturedOutputBytes), cancel);
    var stderr = await CollectSpoolAsync(rawExec, errPath, Math.Min(resolvedSizes.Stderr, MaxCapturedOutputBytes), cancel);

    if (rc is null)
    {
      logger?.Warn("Fly detached command exceeded its budget and is still running", new { runId, budgetMs });
      return new SandboxExecResult(stdout, stderr, IndeterminateExitCode);
    }

    _ = Task.Run(async () =>
    {
      try { await rawExec(["sh", "-c", $"rm -f {ExecWorkDir}/{runId}.*"], ControlExecTimeoutSeconds, CancellationToken.None); }
      catch { /* best-effort scratch cleanup */ }
    });

    return new SandboxExecResult(
      stdout,
      stderr,
      int.TryParse(rc, NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsed) ? parsed : IndeterminateExitCode);
  }

  // -------------------------------------------------------------------------
  // Machine start/wait/activate/idle policy
  // -------------------------------------------------------------------------

  private async Task StartMachineAsync(string app, string machineId, CancellationToken cancel)
  {
    try
    {
      await client.RequestAsync($"/apps/{app}/machines/{machineId}/start", new FlyRequestOptions(Method: "POST", Signal: cancel));
    }
    catch
    {
      var state = await ReadMachineStateAsync(app, machineId, cancel);
      if (state == "started") return;
      if (state != "starting") throw;
    }
    await WaitForStartedAsync(app, machineId, null, cancel);
  }

  private async Task WaitForStartedAsync(string app, string machineId, AttemptContext? owner = null, CancellationToken cancel = default)
  {
    var ct = owner?.Signal ?? cancel;
    var totalSeconds = Math.Max(1, config.StartTimeoutSeconds ?? DefaultStartTimeoutSeconds);
    var deadline = clock.GetUtcNow().ToUnixTimeMilliseconds() + totalSeconds * 1000L;
    string? lastState = null;
    Exception? lastError = null;

    while (true)
    {
      if (owner is not null)
      {
        if (config.CreateAttemptJournal is not null)
          await config.CreateAttemptJournal.AssertGenerationAsync(owner.AttemptId, owner.Generation, ct);
        ct.ThrowIfCancellationRequested();
      }
      var remaining = (int)Math.Ceiling((deadline - clock.GetUtcNow().ToUnixTimeMilliseconds()) / 1000.0);
      var seconds = Math.Max(1, Math.Min(remaining, MaxWaitSeconds));
      try
      {
        await client.RequestAsync(
          $"/apps/{app}/machines/{machineId}/wait?state=started&timeout={seconds}",
          new FlyRequestOptions(Attempts: 1, TimeoutMs: (seconds + 15) * 1000, Signal: ct));
        if (owner is not null)
        {
          if (config.CreateAttemptJournal is not null)
            await config.CreateAttemptJournal.AssertGenerationAsync(owner.AttemptId, owner.Generation, ct);
          ct.ThrowIfCancellationRequested();
        }
        return;
      }
      catch (Exception ex)
      {
        if (ct.IsCancellationRequested) ct.ThrowIfCancellationRequested();
        lastError = ex;
        lastState = await ReadMachineStateAsync(app, machineId, ct);
        if (lastState == "started") return;
        if (lastState is not ("created" or "starting")) break;
        if (clock.GetUtcNow().ToUnixTimeMilliseconds() >= deadline) break;
        await client.SleepAsync(1_000, ct);
      }
    }

    throw new InvalidOperationException(
      CodeSandboxSupport.Translate(
        translator,
        "codeSandbox.flyio.error.startTimeout",
        new Dictionary<string, string>
        {
          ["app"] = app,
          ["machineId"] = machineId,
          ["seconds"] = totalSeconds.ToString(CultureInfo.InvariantCulture),
          ["state"] = lastState ?? "unknown"
        },
        "Fly Machine {{machineId}} in app \"{{app}}\" did not reach \"started\" within {{seconds}}s (last observed state: {{state}})."),
      lastError);
  }

  public async Task ActivateAsync(string id, SandboxActivateOptions options, CancellationToken cancel = default)
  {
    if (options.Command.Count == 0)
      throw new ArgumentException("A sandbox activation needs a startup command");
    var (app, machineId) = ParseSandboxId(id, translator);
    var status = await ApplyIdleActionAsync(app, machineId, options.IdleAction, options.Command, cancel);
    if (status != "running") await StartMachineAsync(app, machineId, cancel);
  }

  private async Task<string> ApplyIdleActionAsync(
    string app,
    string machineId,
    string action,
    IReadOnlyList<string>? command,
    CancellationToken cancel)
  {
    var node = await client.RequestAsync($"/apps/{app}/machines/{machineId}", new FlyRequestOptions(NullOn: [404], Signal: cancel)) as JsonObject;
    if (node?["config"] is not JsonObject cfgObj)
    {
      throw new InvalidOperationException(CodeSandboxSupport.Translate(
        translator,
        "codeSandbox.flyio.error.idlePolicyUnreadable",
        new Dictionary<string, string> { ["machineId"] = machineId },
        "Cannot change the idle policy of Fly Machine {{machineId}}: its config could not be read, so the Machine is left exactly as it is."));
    }

    var state = CodeSandboxSupport.ReadJsonString(node["state"]) ?? "created";
    var servicesArr = cfgObj["services"] as JsonArray;
    var samePolicy = servicesArr is null || servicesArr.Count == 0 ||
      servicesArr.All(s => (CodeSandboxSupport.ReadJsonString((s as JsonObject)?["autostop"]) ?? "off") == action);
    var existingExec = ((cfgObj["init"] as JsonObject)?["exec"] as JsonArray)?.Select(CodeSandboxSupport.ReadJsonString).ToArray();
    var sameCommand = command is null || (existingExec is not null && existingExec.SequenceEqual(command));
    if (samePolicy && sameCommand) return MapMachineState(state);

    var updatedConfig = (JsonObject)cfgObj.DeepClone();
    if (updatedConfig["services"] is JsonArray updServices)
    {
      foreach (var s in updServices)
      {
        if (s is JsonObject so) so["autostop"] = action;
      }
    }
    if (command is not null)
    {
      var initObj = updatedConfig["init"] as JsonObject ?? new JsonObject();
      initObj["exec"] = new JsonArray(command.Select(c => JsonValue.Create(c)).ToArray());
      initObj.Remove("entrypoint");
      initObj.Remove("cmd");
      updatedConfig["init"] = initObj;
    }

    var wasRunning = state is "started" or "starting";
    var updateBody = new JsonObject { ["config"] = updatedConfig };
    if (CodeSandboxSupport.ReadJsonString(node["name"]) is { Length: > 0 } mName) updateBody["name"] = mName;
    if (CodeSandboxSupport.ReadJsonString(node["region"]) is { Length: > 0 } mRegion) updateBody["region"] = mRegion;
    if (!wasRunning) updateBody["skip_launch"] = true;

    await client.RequestAsync($"/apps/{app}/machines/{machineId}", new FlyRequestOptions(Method: "POST", Body: updateBody, Signal: cancel));
    if (wasRunning) await WaitForStartedAsync(app, machineId, null, cancel);
    return wasRunning ? "running" : MapMachineState(state);
  }

  // Explicit IAgentSandboxProvider bridge
  async Task<IAgentSandbox> IAgentSandboxProvider.CreateAsync(AgentSandboxConfig config, CancellationToken cancel)
  {
    var sbx = await CreateAsync(new SandboxConfig(ProjectId: config.ProjectId, Env: config.Env, Labels: config.Labels), cancel);
    return (IAgentSandbox)sbx;
  }

  // -------------------------------------------------------------------------
  // Fly.io Sandbox Handle
  // -------------------------------------------------------------------------

  private sealed class FlyioCodeSandbox :
    ICodeSandbox,
    IIdleActionSandbox,
    IArchiveImportSandbox,
    IDirectImportSandbox,
    IAgentSandbox
  {
    private readonly FlyioCodeSandboxProvider provider;
    private readonly string app;
    private readonly string machineId;
    private readonly RawExecFunc rawExec;

    public string Id { get; }
    public string Status { get; private set; }
    public string PreviewUrl { get; }

    public FlyioCodeSandbox(FlyioCodeSandboxProvider provider, string app, string machineId, string initialStatus)
    {
      this.provider = provider;
      this.app = app;
      this.machineId = machineId;
      rawExec = provider.RawExec(app, machineId);
      Id = ToSandboxId(app, machineId);
      Status = initialStatus;
      PreviewUrl = provider.RenderPreviewUrl(app, machineId);
    }

    public async Task StartAsync(CancellationToken cancel = default)
    {
      await provider.StartMachineAsync(app, machineId, cancel);
      Status = "running";
    }

    public async Task StopAsync(CancellationToken cancel = default)
    {
      await provider.client.RequestAsync($"/apps/{app}/machines/{machineId}/stop", new FlyRequestOptions(Method: "POST", Signal: cancel));
      Status = "stopped";
    }

    public async Task SleepAsync(CancellationToken cancel = default)
    {
      await provider.client.RequestAsync($"/apps/{app}/machines/{machineId}/suspend", new FlyRequestOptions(Method: "POST", Signal: cancel));
      Status = "sleeping";
    }

    public async Task WakeAsync(CancellationToken cancel = default)
    {
      await provider.StartMachineAsync(app, machineId, cancel);
      Status = "running";
    }

    public async Task SetIdleActionAsync(string action, CancellationToken cancel = default)
    {
      Status = await provider.ApplyIdleActionAsync(app, machineId, action, null, cancel);
    }

    public Task<SandboxExecResult> ExecAsync(string command, SandboxExecOptions? opts = null, CancellationToken cancel = default) =>
      provider.ExecCommandAsync(rawExec, command, opts, WorkspacePath, cancel);

    public async Task<string> ReadFileAsync(string path, CancellationToken cancel = default)
    {
      var result = await ExecAsync($"cat {CodeSandboxSupport.ShellQuote(path)}", new SandboxExecOptions(Timeout: FileOpTimeoutMs), cancel);
      if (result.ExitCode != 0)
      {
        throw new IOException(CodeSandboxSupport.Translate(
          provider.translator,
          "codeSandbox.flyio.error.readFailed",
          new Dictionary<string, string> { ["path"] = path, ["error"] = result.Stderr },
          "Failed to read {{path}}: {{error}}"));
      }
      return result.Stdout;
    }

    public async Task WriteFileAsync(string path, string content, CancellationToken cancel = default)
    {
      var b64 = Convert.ToBase64String(Encoding.UTF8.GetBytes(content));
      var quoted = CodeSandboxSupport.ShellQuote(path);
      void FailIfError(SandboxExecResult res)
      {
        if (res.ExitCode != 0)
        {
          throw new IOException(CodeSandboxSupport.Translate(
            provider.translator,
            "codeSandbox.flyio.error.writeFailed",
            new Dictionary<string, string> { ["path"] = path, ["error"] = res.Stderr },
            "Failed to write {{path}}: {{error}}"));
        }
      }

      var firstLen = Math.Min(WriteChunkBase64, b64.Length);
      FailIfError(await ExecAsync(
        $"mkdir -p \"$(dirname {quoted})\" && printf %s {CodeSandboxSupport.ShellQuote(b64[..firstLen])} | base64 -d > {quoted}",
        new SandboxExecOptions(Timeout: FileOpTimeoutMs),
        cancel));
      for (var i = WriteChunkBase64; i < b64.Length; i += WriteChunkBase64)
      {
        var slice = b64.Substring(i, Math.Min(WriteChunkBase64, b64.Length - i));
        FailIfError(await ExecAsync(
          $"printf %s {CodeSandboxSupport.ShellQuote(slice)} | base64 -d >> {quoted}",
          new SandboxExecOptions(Timeout: FileOpTimeoutMs),
          cancel));
      }
    }

    public async Task<IReadOnlyList<SandboxDirEntry>> ReadDirAsync(string path, CancellationToken cancel = default)
    {
      var dirPath = path.EndsWith('/') ? path : $"{path}/";
      var result = await ExecAsync($"ls -la --time-style=+%s {CodeSandboxSupport.ShellQuote(dirPath)}", new SandboxExecOptions(Timeout: FileOpTimeoutMs), cancel);
      if (result.ExitCode != 0)
      {
        throw new IOException(CodeSandboxSupport.Translate(
          provider.translator,
          "codeSandbox.flyio.error.readDirFailed",
          new Dictionary<string, string> { ["path"] = path, ["error"] = result.Stderr },
          "Failed to list {{path}}: {{error}}"));
      }
      return CodeSandboxSupport.ParseLsLaOutput(result.Stdout, includeSizeForDirs: false);
    }

    public async Task DeleteFileAsync(string path, CancellationToken cancel = default)
    {
      var result = await ExecAsync($"rm -rf {CodeSandboxSupport.ShellQuote(path)}", new SandboxExecOptions(Timeout: FileOpTimeoutMs), cancel);
      if (result.ExitCode != 0)
      {
        throw new IOException(CodeSandboxSupport.Translate(
          provider.translator,
          "codeSandbox.flyio.error.deleteFailed",
          new Dictionary<string, string> { ["path"] = path, ["error"] = result.Stderr },
          "Failed to delete {{path}}: {{error}}"));
      }
    }

    public async Task<bool> ImportFilesFromAsync(
      string path,
      ICodeSandbox source,
      string sourcePath,
      SandboxDirectTransferOptions options,
      CancellationToken cancel = default)
    {
      if (source is not IExpiringArchiveExportSandbox exporter) return false;
      var maxArchiveBytes = options.MaxArchiveBytes ?? options.MaxBytes;
      if (options.MaxBytes <= 0 || maxArchiveBytes <= 0 || options.TimeoutMs <= 0)
        throw new ArgumentException("importFilesFrom: positive size and timeout limits are required");

      using var linked = options.Signal.CanBeCanceled && cancel.CanBeCanceled
        ? CancellationTokenSource.CreateLinkedTokenSource(options.Signal, cancel)
        : null;
      var signal = linked?.Token ?? (options.Signal.CanBeCanceled ? options.Signal : cancel);

      var deadline = provider.clock.GetUtcNow().ToUnixTimeMilliseconds() + options.TimeoutMs;
      var store = provider.ResolveTemplateStore();
      var stagedKey = store is { SupportsPutStream: true } ? $"{store.Prefix}/.imports/{machineId}-{Guid.NewGuid():D}.tar.gz" : null;
      SandboxArchiveDownload? archive = null;
      var stage = "source";
      var staging = false;
      var extracting = false;

      try
      {
        signal.ThrowIfCancellationRequested();
        archive = await exporter.ExportArchiveAsync(
          sourcePath,
          new SandboxArchiveExportOptions(options.MaxBytes, options.TimeoutMs, options.MaxArchiveBytes),
          signal);
        signal.ThrowIfCancellationRequested();
        if (archive.ExpiresAt > deadline) throw new InvalidOperationException("invalid read lease deadline");
        if (archive.ExpiresAt <= provider.clock.GetUtcNow().ToUnixTimeMilliseconds()) throw new InvalidOperationException("read lease expired");

        var pullUrl = archive.Url;
        var pullExpiresAt = archive.ExpiresAt;
        if (store is not null && stagedKey is not null)
        {
          stage = "store";
          using var dlCts = CancellationTokenSource.CreateLinkedTokenSource(signal);
          dlCts.CancelAfter((int)Math.Max(1, deadline - provider.clock.GetUtcNow().ToUnixTimeMilliseconds()));
          using var req = new HttpRequestMessage(HttpMethod.Get, archive.Url);
          req.Headers.AcceptEncoding.Clear();
          req.Headers.TryAddWithoutValidation("Accept-Encoding", "identity");
          using var res = await provider.transferHttp.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, dlCts.Token);
          var length = res.Content.Headers.ContentLength;
          if (!res.IsSuccessStatusCode || !length.HasValue || length.Value < 0 || length.Value > maxArchiveBytes)
            throw new InvalidOperationException("source read refused or over the size limit");
          var bytes = await res.Content.ReadAsByteArrayAsync(dlCts.Token);
          if (bytes.Length != length.Value) throw new InvalidOperationException("source read length mismatch");
          staging = true;
          await store.PutStreamAsync(stagedKey, CodeSandboxSupport.SingleChunkAsync(bytes, dlCts.Token), length.Value, dlCts.Token);
          signal.ThrowIfCancellationRequested();
          pullUrl = await store.PresignGetAsync(stagedKey, (int)Math.Ceiling((deadline - provider.clock.GetUtcNow().ToUnixTimeMilliseconds()) / 1000.0), signal);
          pullExpiresAt = deadline;
        }

        stage = "machine";
        var now = provider.clock.GetUtcNow().ToUnixTimeMilliseconds();
        var remaining = (int)Math.Min(ImportExtractTimeoutMs, Math.Min(deadline - now, pullExpiresAt - now));
        if (remaining <= 0) throw new InvalidOperationException("read lease expired");
        var seconds = (remaining / 1000.0).ToString(CultureInfo.InvariantCulture);
        var blocks = (long)Math.Ceiling(maxArchiveBytes / 512.0);
        var notStarted = "|| not_started $?";
        var command = string.Join('\n',
        [
          "set -e",
          "limit() { printf 'mol-import-limit %s %s %s\\n' \"$1\" \"$2\" \"$3\"; exit 65; }",
          $"not_started() {{ if [ \"$1\" -eq 153 ] || [ \"$1\" -eq 63 ]; then limit \"$2\" over {maxArchiveBytes}; fi; if [ \"$1\" -gt 128 ]; then exit 74; fi; exit {ImportNotStartedExit}; }}",
          $"scratch=$(mktemp -d /tmp/mol-import-XXXXXX) {notStarted}",
          "trap 'rm -rf \"$scratch\"' EXIT",
          "trap 'exit 124' HUP INT TERM",
          "archive=\"$scratch/archive.gz\"",
          "unpacked=\"$scratch/archive.tar\"",
          $"ulimit -f {blocks} {notStarted}",
          $"curl --fail --silent --show-error --connect-timeout 10 --max-time {seconds} --max-filesize {maxArchiveBytes} -o \"$archive\" {CodeSandboxSupport.ShellQuote(pullUrl)} 2>/dev/null || not_started $? compressed",
          $"bytes=$(stat -c %s \"$archive\") {notStarted}; [ \"$bytes\" -le {maxArchiveBytes} ] || limit compressed \"$bytes\" {maxArchiveBytes}",
          "gzip -dc \"$archive\" > \"$unpacked\" || not_started $? tar",
          $"bytes=$(stat -c %s \"$unpacked\") {notStarted}; [ \"$bytes\" -le {maxArchiveBytes} ] || limit tar \"$bytes\" {maxArchiveBytes}",
          $"LC_ALL=C tar --numeric-owner --quoting-style=escape -tvf \"$unpacked\" > \"$scratch/members\" {notStarted}",
          $"awk '$1 !~ /^[-dlh]/ || $3 !~ /^[0-9]+$/ {{ exit 66 }} {{ bytes += $3; if (bytes > {options.MaxBytes}) {{ printf \"mol-import-limit members %.0f {options.MaxBytes}\\n\", bytes; exit 65 }} }}' \"$scratch/members\" || exit $?",
          $"echo {ImportExtractingMarker}",
          $"mkdir -p {CodeSandboxSupport.ShellQuote(path)}",
          $"tar -C {CodeSandboxSupport.ShellQuote(path)} --no-same-owner --no-same-permissions -xf \"$unpacked\"",
          options.AfterExtract ?? ":"
        ]);

        extracting = true;
        var result = await ExecAsync(
          $"timeout --signal=TERM {seconds}s sh -c {CodeSandboxSupport.ShellQuote(command)}",
          new SandboxExecOptions(Timeout: remaining),
          signal);
        if (result.ExitCode == ImportNotStartedExit && !result.Stdout.Contains(ImportExtractingMarker, StringComparison.Ordinal))
        {
          extracting = false;
          throw new InvalidOperationException("the Machine could not pull or read the archive");
        }
        if (result.ExitCode == 65 && !result.Stdout.Contains(ImportExtractingMarker, StringComparison.Ordinal))
        {
          var measured = ImportLimitRegex.Match(result.Stdout);
          var detail = "";
          if (measured.Success)
          {
            var label = measured.Groups[1].Value switch
            {
              "compressed" => "compressed archive",
              "tar" => "uncompressed tar",
              _ => "file content"
            };
            var amt = measured.Groups[2].Value;
            var lim = measured.Groups[3].Value;
            detail = amt == "over"
              ? $"{label}: more than {lim} bytes; limit {lim} bytes; "
              : $"{label}: {amt} bytes; limit {lim} bytes; ";
          }
          var ex = new InvalidOperationException(
            $"importFilesFrom: the archive exceeds the transfer size limit ({detail}file-content limit {options.MaxBytes} bytes; archive limit {maxArchiveBytes} bytes). Reduce the artifact or its file count before retrying.");
          ex.Data["code"] = "SANDBOX_TRANSFER_SIZE_LIMIT";
          throw ex;
        }
        if (result.ExitCode == 66 && !result.Stdout.Contains(ImportExtractingMarker, StringComparison.Ordinal))
          throw new InvalidOperationException("importFilesFrom: unsupported archive member type");
        if (result.ExitCode != 0)
          throw new InvalidOperationException("importFilesFrom: download/extraction/finalization failed");
        return true;
      }
      catch (Exception ex)
      {
        if (signal.IsCancellationRequested)
          throw new OperationCanceledException("importFilesFrom: transfer aborted");
        if (extracting)
        {
          if (ex.Message.StartsWith("importFilesFrom: ", StringComparison.Ordinal)) throw;
          throw new InvalidOperationException("importFilesFrom: download/extraction/finalization failed");
        }
        provider.logger?.Warn("Direct archive transfer unavailable before extraction; using the relay", new { stage });
        return false;
      }
      finally
      {
        if (staging && store is not null && stagedKey is not null)
        {
          try { await store.RemoveAsync([stagedKey], CancellationToken.None); }
          catch (Exception ex) { provider.logger?.Warn("Could not remove the staged direct import object", new { key = stagedKey, error = ex.Message }); }
        }
        if (archive is not null)
        {
          try { await archive.DisposeAsync(); }
          catch { provider.logger?.Warn("Could not remove the direct import source archive"); }
        }
      }
    }

    public async Task ImportFilesAsync(string path, IAsyncEnumerable<byte[]> archive, CancellationToken cancel = default)
    {
      using var rawMs = new MemoryStream();
      await foreach (var chunk in archive.WithCancellation(cancel))
      {
        if (chunk.Length > 0) rawMs.Write(chunk, 0, chunk.Length);
      }
      byte[] gz;
      using (var gzMs = new MemoryStream())
      {
        using (var gzipStream = new GZipStream(gzMs, CompressionLevel.Optimal, leaveOpen: true))
          gzipStream.Write(rawMs.GetBuffer(), 0, (int)rawMs.Length);
        gz = gzMs.ToArray();
      }

      var quotedPath = CodeSandboxSupport.ShellQuote(path);
      void FailIfError(SandboxExecResult res, string step)
      {
        if (res.ExitCode != 0)
        {
          throw new InvalidOperationException(CodeSandboxSupport.Translate(
            provider.translator,
            "codeSandbox.flyio.error.importFailed",
            new Dictionary<string, string>
            {
              ["path"] = path,
              ["step"] = step,
              ["error"] = string.IsNullOrEmpty(res.Stderr) ? res.Stdout : res.Stderr
            },
            "Failed to import files into {{path}} ({{step}}): {{error}}"));
        }
      }

      var store = provider.ResolveTemplateStore();
      if (store is not null)
      {
        var key = $"{store.Prefix}/.imports/{machineId}-{provider.clock.GetUtcNow().ToUnixTimeMilliseconds():x}{Random.Shared.Next(1_000_000_000):x}.tar.gz";
        var uploaded = false;
        try
        {
          var putUrl = await store.PresignPutAsync(key, ImportPresignExpirySeconds, cancel);
          uploaded = true;
          using var putReq = new HttpRequestMessage(HttpMethod.Put, putUrl) { Content = new ByteArrayContent(gz) };
          using var putRes = await provider.transferHttp.SendAsync(putReq, cancel);
          if (!putRes.IsSuccessStatusCode)
            throw new InvalidOperationException($"presigned PUT to the object store failed: {(int)putRes.StatusCode}");
          var getUrl = await store.PresignGetAsync(key, ImportPresignExpirySeconds, cancel);
          var result = await ExecAsync(
            string.Join('\n',
            [
              "set -e",
              $"mkdir -p {quotedPath}",
              "archive=$(mktemp /tmp/mol-import-XXXXXX.tar.gz)",
              $"curl --fail-with-body -sS --retry 3 --retry-connrefused -o \"$archive\" {CodeSandboxSupport.ShellQuote(getUrl)} || {{ rc=$?; rm -f \"$archive\"; exit $rc; }}",
              $"tar -C {quotedPath} --no-same-owner --no-same-permissions -xzf \"$archive\" || {{ rc=$?; rm -f \"$archive\"; exit $rc; }}",
              "rm -f \"$archive\""
            ]),
            new SandboxExecOptions(Timeout: ImportExtractTimeoutMs),
            cancel);
          uploaded = false;
          _ = Task.Run(async () =>
          {
            try { await store.RemoveAsync([key], CancellationToken.None); }
            catch (Exception ex) { provider.logger?.Warn("importFiles temp object cleanup failed", new { key, error = ex.Message }); }
          });
          FailIfError(result, "download");
          return;
        }
        catch (Exception ex)
        {
          if (uploaded)
          {
            try { await store.RemoveAsync([key], CancellationToken.None); }
            catch { /* best-effort cleanup */ }
          }
          provider.logger?.Warn("importFiles via object store failed; falling back to chunked exec", new { error = ex.Message });
        }
      }

      var b64 = Convert.ToBase64String(gz);
      var tmp = $"{WorkspacePath}/.mol-import-{machineId}-{provider.clock.GetUtcNow().ToUnixTimeMilliseconds():x}{Random.Shared.Next(1_000_000_000):x}.tgz";
      var quotedTmp = CodeSandboxSupport.ShellQuote(tmp);
      try
      {
        var firstLen = Math.Min(ImportWriteChunkBase64, b64.Length);
        FailIfError(
          await ExecAsync($"printf %s {CodeSandboxSupport.ShellQuote(b64[..firstLen])} | base64 -d > {quotedTmp}", new SandboxExecOptions(Timeout: FileOpTimeoutMs), cancel),
          "write");
        for (var i = ImportWriteChunkBase64; i < b64.Length; i += ImportWriteChunkBase64)
        {
          var slice = b64.Substring(i, Math.Min(ImportWriteChunkBase64, b64.Length - i));
          FailIfError(
            await ExecAsync($"printf %s {CodeSandboxSupport.ShellQuote(slice)} | base64 -d >> {quotedTmp}", new SandboxExecOptions(Timeout: FileOpTimeoutMs), cancel),
            "write");
        }
      }
      catch
      {
        try { await ExecAsync($"rm -f {quotedTmp}", new SandboxExecOptions(Timeout: FileOpTimeoutMs), CancellationToken.None); }
        catch { /* best-effort cleanup */ }
        throw;
      }

      FailIfError(
        await ExecAsync(
          $"mkdir -p {quotedPath} && tar -xzf {quotedTmp} -C {quotedPath} --no-same-owner --no-same-permissions; rc=$?; rm -f {quotedTmp}; exit $rc",
          new SandboxExecOptions(Timeout: ImportExtractTimeoutMs),
          cancel),
        "extract");
    }

    public string GetPreviewUrl(int? port = null) => provider.RenderPreviewUrl(app, machineId, port);

    public Action OnFileChange(Action<FileChangeEvent> cb)
    {
      _ = cb;
      if (!provider.warnedNoFileWatch)
      {
        provider.warnedNoFileWatch = true;
        provider.logger?.Warn(
          "onFileChange is not supported by the Fly.io sandbox provider — the Machines API " +
          "exposes no filesystem-event channel. The callback will never fire; poll with " +
          "readDir/readFile if you need change detection.");
      }
      return static () => { };
    }

    async Task<AgentExecResult> IAgentSandbox.ExecAsync(string command, AgentExecOptions? options, CancellationToken cancel)
    {
      var res = await ExecAsync(command, options is null ? null : new SandboxExecOptions(options.Cwd, options.Timeout, options.Env), cancel);
      return new AgentExecResult(res.Stdout, res.Stderr, res.ExitCode);
    }
  }
}

// ============================================================================
// 4. Fly.io Sprites Code Sandbox Provider (@molecule/api-code-sandbox-flyio-sprites 1.0.12)
// ============================================================================

public sealed record SpritesPolicyRule(string? Domain = null, string? Action = null);

public sealed record SpritesCodeSandboxConfig(
  string? Token = null,
  string? BaseUrl = null,
  string? NamePrefix = null,
  string? UrlAuth = null,
  int? RequestTimeoutMs = null,
  IReadOnlyList<SpritesPolicyRule>? DefaultNetworkRules = null,
  IReadOnlyList<string>? ExtraViteAllowedHosts = null,
  int? EgressPropagationMs = null,
  int? EgressPollMs = null);

public sealed record SpriteServiceSpec(
  string Name,
  string Cmd,
  IReadOnlyList<string> Args,
  string? Dir = null,
  IReadOnlyDictionary<string, string>? Env = null,
  int? HttpPort = null);

public sealed record SpriteServiceDefinition(
  string Cmd,
  IReadOnlyList<string> Args,
  string? Dir = null,
  IReadOnlyDictionary<string, string>? Env = null,
  int? HttpPort = null);

public sealed record SpriteDirent(string Name, bool IsDirectory);

public sealed record SpriteCreateConfig(
  int? RamMB = null,
  double? Cpus = null,
  string? Region = null,
  int? StorageGB = null);

public sealed record SpriteCreateOptions(
  SpriteCreateConfig? Config = null,
  IReadOnlyDictionary<string, string>? Environment = null,
  string? UrlAuth = null,
  bool WaitForCapacity = true);

public sealed record SpriteListItem(string Name, string? Status = null);

public sealed record SpriteListPage(
  IReadOnlyList<SpriteListItem> Sprites,
  bool HasMore,
  string? NextContinuationToken = null);

public sealed class SpriteApiException(string message, int statusCode, Exception? inner = null) : Exception(message, inner)
{
  public int StatusCode { get; } = statusCode;
}

public sealed class SpriteExecException(SandboxExecResult result, string? message = null)
  : Exception(message ?? $"Sprite exec exited with code {result.ExitCode}")
{
  public SandboxExecResult Result { get; } = result;
}

public interface ISpriteFilesystem
{
  Task<string> ReadFileAsync(string path, CancellationToken cancel = default);
  Task WriteFileAsync(string path, string data, CancellationToken cancel = default);
  Task WriteFileBytesAsync(string path, byte[] data, CancellationToken cancel = default);
  Task<IReadOnlyList<SpriteDirent>> ReadDirAsync(string path, CancellationToken cancel = default);
  Task RmAsync(string path, CancellationToken cancel = default);
}

public interface ISpriteHandle
{
  string Name { get; }
  string? Url { get; }
  string? Status { get; }

  Task<SandboxExecResult> ExecFileAsync(
    string file,
    IReadOnlyList<string> args,
    SandboxExecOptions? options = null,
    CancellationToken cancel = default);
  ISpriteFilesystem Filesystem(string workingDir = "/");
  Task UpdateNetworkPolicyAsync(IReadOnlyList<SpritesPolicyRule> rules, CancellationToken cancel = default);
  Task UpdateResourcesPolicyAsync(int limitMB, bool? autoscale = null, CancellationToken cancel = default);
  Task<SpriteServiceDefinition> GetServiceAsync(string serviceName, CancellationToken cancel = default);
  Task<IAsyncEnumerable<string>> CreateServiceAsync(string serviceName, SpriteServiceDefinition config, string? duration = null, CancellationToken cancel = default);
  Task StopServiceAsync(string serviceName, string? timeout = null, CancellationToken cancel = default);
  Task DeleteServiceAsync(string serviceName, CancellationToken cancel = default);
}

public interface ISpritesClient
{
  ISpriteHandle Sprite(string name, string? url = null, string? status = null);
  Task<ISpriteHandle> CreateSpriteAsync(string name, SpriteCreateOptions? options = null, CancellationToken cancel = default);
  Task<ISpriteHandle> GetSpriteAsync(string name, CancellationToken cancel = default);
  Task<SpriteListPage> ListSpritesAsync(string? prefix = null, int? maxResults = null, string? continuationToken = null, CancellationToken cancel = default);
  Task DeleteSpriteAsync(string name, CancellationToken cancel = default);
}

public sealed class HttpSpritesClient : ISpritesClient
{
  private const byte StreamStdin = 0;
  private const byte StreamStdout = 1;
  private const byte StreamStderr = 2;
  private const byte StreamExit = 3;
  private const byte StreamStdinEof = 4;

  private readonly HttpClient http;
  private readonly string token;
  private readonly string baseUrl;
  private readonly int timeoutMs;

  public HttpSpritesClient(HttpClient http, string token, string baseUrl = "https://api.sprites.dev", int timeoutMs = 30_000)
  {
    this.http = http;
    this.token = token;
    this.baseUrl = baseUrl.TrimEnd('/');
    this.timeoutMs = timeoutMs;
  }

  private async Task<(int Status, byte[] Body)> SendAsync(
    HttpMethod method,
    string path,
    byte[]? body = null,
    string? contentType = null,
    CancellationToken cancel = default)
  {
    using var cts = CancellationTokenSource.CreateLinkedTokenSource(cancel);
    cts.CancelAfter(timeoutMs);
    using var req = new HttpRequestMessage(method, $"{baseUrl}{path}");
    req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
    if (body is not null)
    {
      req.Content = new ByteArrayContent(body);
      if (!string.IsNullOrEmpty(contentType))
        req.Content.Headers.ContentType = MediaTypeHeaderValue.Parse(contentType);
    }
    using var res = await http.SendAsync(req, cts.Token);
    var bytes = await res.Content.ReadAsByteArrayAsync(cts.Token);
    return ((int)res.StatusCode, bytes);
  }

  private async Task<JsonNode?> SendJsonAsync(HttpMethod method, string path, JsonNode? body = null, CancellationToken cancel = default)
  {
    var bytes = body is not null ? Encoding.UTF8.GetBytes(body.ToJsonString(CodeSandboxSupport.CompactJson)) : null;
    var (status, raw) = await SendAsync(method, path, bytes, body is not null ? "application/json" : null, cancel);
    var text = Encoding.UTF8.GetString(raw);
    if (status >= 400) throw new SpriteApiException(text.Length > 0 ? text : $"HTTP {status}", status);
    if (string.IsNullOrWhiteSpace(text)) return null;
    return JsonNode.Parse(text);
  }

  public ISpriteHandle Sprite(string name, string? url = null, string? status = null) =>
    new HttpSpriteHandle(this, name, url, status);

  public async Task<ISpriteHandle> CreateSpriteAsync(string name, SpriteCreateOptions? options = null, CancellationToken cancel = default)
  {
    var payload = new JsonObject { ["name"] = name };
    if (options?.Environment is not null)
    {
      var envObj = new JsonObject();
      foreach (var (k, v) in options.Environment) envObj[k] = v;
      payload["environment"] = envObj;
    }
    if (!string.IsNullOrEmpty(options?.UrlAuth))
      payload["url_settings"] = new JsonObject { ["auth"] = options.UrlAuth };
    if (options?.WaitForCapacity == true) payload["wait_for_capacity"] = true;
    if (options?.Config is { } cfg)
    {
      var cObj = new JsonObject();
      if (cfg.Cpus.HasValue) cObj["cpus"] = cfg.Cpus.Value;
      if (cfg.RamMB.HasValue) cObj["ram_mb"] = cfg.RamMB.Value;
      if (cfg.StorageGB.HasValue) cObj["storage_gb"] = cfg.StorageGB.Value;
      if (!string.IsNullOrEmpty(cfg.Region)) cObj["region"] = cfg.Region;
      payload["config"] = cObj;
    }

    var res = await SendJsonAsync(HttpMethod.Post, "/v1/sprites", payload, cancel) as JsonObject;
    return new HttpSpriteHandle(
      this,
      CodeSandboxSupport.ReadJsonString(res?["name"]) ?? name,
      CodeSandboxSupport.ReadJsonString(res?["url"]),
      CodeSandboxSupport.ReadJsonString(res?["status"]) ?? "running");
  }

  public async Task<ISpriteHandle> GetSpriteAsync(string name, CancellationToken cancel = default)
  {
    var res = await SendJsonAsync(HttpMethod.Get, $"/v1/sprites/{Uri.EscapeDataString(name)}", null, cancel) as JsonObject;
    return new HttpSpriteHandle(
      this,
      CodeSandboxSupport.ReadJsonString(res?["name"]) ?? name,
      CodeSandboxSupport.ReadJsonString(res?["url"]),
      CodeSandboxSupport.ReadJsonString(res?["status"]));
  }

  public async Task<SpriteListPage> ListSpritesAsync(string? prefix = null, int? maxResults = null, string? continuationToken = null, CancellationToken cancel = default)
  {
    var qp = new List<string>();
    if (!string.IsNullOrEmpty(prefix)) qp.Add($"prefix={Uri.EscapeDataString(prefix)}");
    if (maxResults.HasValue) qp.Add($"max_results={maxResults.Value}");
    if (!string.IsNullOrEmpty(continuationToken)) qp.Add($"continuation_token={Uri.EscapeDataString(continuationToken)}");
    var path = qp.Count > 0 ? $"/v1/sprites?{string.Join("&", qp)}" : "/v1/sprites";
    var res = await SendJsonAsync(HttpMethod.Get, path, null, cancel) as JsonObject;
    var items = new List<SpriteListItem>();
    if (res?["sprites"] is JsonArray arr)
    {
      foreach (var el in arr)
      {
        if (el is not JsonObject obj) continue;
        var n = CodeSandboxSupport.ReadJsonString(obj["name"]);
        if (!string.IsNullOrEmpty(n))
          items.Add(new SpriteListItem(n, CodeSandboxSupport.ReadJsonString(obj["status"])));
      }
    }
    return new SpriteListPage(
      items,
      CodeSandboxSupport.ReadJsonBool(res?["has_more"]) == true,
      CodeSandboxSupport.ReadJsonString(res?["next_continuation_token"]));
  }

  public async Task DeleteSpriteAsync(string name, CancellationToken cancel = default)
  {
    await SendJsonAsync(HttpMethod.Delete, $"/v1/sprites/{Uri.EscapeDataString(name)}", null, cancel);
  }

  private sealed class HttpSpriteHandle(HttpSpritesClient owner, string name, string? url, string? status) : ISpriteHandle
  {
    public string Name => name;
    public string? Url => url;
    public string? Status => status;

    private string SpritePath => $"/v1/sprites/{Uri.EscapeDataString(name)}";

    public async Task<SandboxExecResult> ExecFileAsync(
      string file,
      IReadOnlyList<string> args,
      SandboxExecOptions? options = null,
      CancellationToken cancel = default)
    {
      var wsBase = owner.baseUrl.StartsWith("https://", StringComparison.OrdinalIgnoreCase)
        ? "wss://" + owner.baseUrl["https://".Length..]
        : owner.baseUrl.StartsWith("http://", StringComparison.OrdinalIgnoreCase)
          ? "ws://" + owner.baseUrl["http://".Length..]
          : owner.baseUrl;
      var qp = new List<string> { $"path={Uri.EscapeDataString(file)}", $"cmd={Uri.EscapeDataString(file)}" };
      foreach (var a in args) qp.Add($"cmd={Uri.EscapeDataString(a)}");
      qp.Add("stdin=false");
      if (!string.IsNullOrEmpty(options?.Cwd)) qp.Add($"dir={Uri.EscapeDataString(options.Cwd)}");
      if (options?.Env is not null)
      {
        foreach (var (k, v) in options.Env) qp.Add($"env={Uri.EscapeDataString($"{k}={v}")}");
      }
      var wsUri = new Uri($"{wsBase}{SpritePath}/exec?{string.Join("&", qp)}");

      using var ws = new ClientWebSocket();
      ws.Options.SetRequestHeader("Authorization", $"Bearer {owner.token}");
      using var cts = CancellationTokenSource.CreateLinkedTokenSource(cancel);
      if (options?.Timeout is > 0) cts.CancelAfter(options.Timeout.Value);
      await ws.ConnectAsync(wsUri, cts.Token);
      await ws.SendAsync(new byte[] { StreamStdinEof }, WebSocketMessageType.Binary, true, cts.Token);

      using var stdoutMs = new MemoryStream();
      using var stderrMs = new MemoryStream();
      var buf = new byte[16_384];
      var exitCode = 0;

      while (ws.State == WebSocketState.Open)
      {
        using var frameMs = new MemoryStream();
        WebSocketReceiveResult recv;
        do
        {
          recv = await ws.ReceiveAsync(buf, cts.Token);
          if (recv.MessageType == WebSocketMessageType.Close) break;
          frameMs.Write(buf, 0, recv.Count);
        } while (!recv.EndOfMessage);

        if (recv.MessageType == WebSocketMessageType.Close) break;
        var frame = frameMs.ToArray();
        if (recv.MessageType == WebSocketMessageType.Text)
        {
          var obj = JsonNode.Parse(Encoding.UTF8.GetString(frame)) as JsonObject;
          var type = CodeSandboxSupport.ReadJsonString(obj?["type"]);
          if (type == "exit")
          {
            exitCode = CodeSandboxSupport.ReadJsonInt32(obj?["exit_code"]) ?? 0;
            break;
          }
          if (type == "error")
            throw new SpriteApiException(CodeSandboxSupport.ReadJsonString(obj?["error"]) ?? "Sprite exec error", 500);
        }
        else if (recv.MessageType == WebSocketMessageType.Binary && frame.Length > 0)
        {
          var streamId = frame[0];
          if (streamId == StreamStdout) stdoutMs.Write(frame, 1, frame.Length - 1);
          else if (streamId == StreamStderr) stderrMs.Write(frame, 1, frame.Length - 1);
          else if (streamId == StreamExit && frame.Length >= 2)
          {
            exitCode = frame[1];
            break;
          }
          else if (streamId == StreamStdin)
          {
            // Ignore echoed stdin frames.
          }
        }
      }

      var result = new SandboxExecResult(
        Encoding.UTF8.GetString(stdoutMs.ToArray()),
        Encoding.UTF8.GetString(stderrMs.ToArray()),
        exitCode);
      if (exitCode != 0) throw new SpriteExecException(result);
      return result;
    }

    public ISpriteFilesystem Filesystem(string workingDir = "/") => new HttpSpriteFilesystem(owner, SpritePath, workingDir);

    public async Task UpdateNetworkPolicyAsync(IReadOnlyList<SpritesPolicyRule> rules, CancellationToken cancel = default)
    {
      var arr = new JsonArray();
      foreach (var r in rules)
      {
        var obj = new JsonObject();
        if (r.Domain is not null) obj["domain"] = r.Domain;
        if (r.Action is not null) obj["action"] = r.Action;
        arr.Add(obj);
      }
      await owner.SendJsonAsync(HttpMethod.Post, $"{SpritePath}/policy/network", new JsonObject { ["rules"] = arr }, cancel);
    }

    public async Task UpdateResourcesPolicyAsync(int limitMB, bool? autoscale = null, CancellationToken cancel = default)
    {
      var mem = new JsonObject { ["limitMB"] = limitMB };
      if (autoscale.HasValue) mem["autoscale"] = autoscale.Value;
      await owner.SendJsonAsync(HttpMethod.Post, $"{SpritePath}/policy/resources", new JsonObject { ["memory"] = mem }, cancel);
    }

    public async Task<SpriteServiceDefinition> GetServiceAsync(string serviceName, CancellationToken cancel = default)
    {
      var res = await owner.SendJsonAsync(HttpMethod.Get, $"{SpritePath}/services/{Uri.EscapeDataString(serviceName)}", null, cancel) as JsonObject
        ?? throw new SpriteApiException($"Service {serviceName} not found", 404);
      var args = (res["args"] as JsonArray)?.Select(CodeSandboxSupport.ReadJsonString).Where(x => x is not null).Cast<string>().ToArray() ?? [];
      var envMap = res["env"] is JsonObject eo ? CodeSandboxSupport.ReadStringMap(eo) : null;
      return new SpriteServiceDefinition(
        Cmd: CodeSandboxSupport.ReadJsonString(res["cmd"]) ?? "",
        Args: args,
        Dir: CodeSandboxSupport.ReadJsonString(res["dir"]),
        Env: envMap,
        HttpPort: CodeSandboxSupport.ReadJsonInt32(res["http_port"]) ?? CodeSandboxSupport.ReadJsonInt32(res["httpPort"]));
    }

    public async Task<IAsyncEnumerable<string>> CreateServiceAsync(string serviceName, SpriteServiceDefinition config, string? duration = null, CancellationToken cancel = default)
    {
      var payload = new JsonObject
      {
        ["cmd"] = config.Cmd,
        ["args"] = new JsonArray(config.Args.Select(a => JsonValue.Create(a)).ToArray())
      };
      if (!string.IsNullOrEmpty(config.Dir)) payload["dir"] = config.Dir;
      if (config.Env is not null)
      {
        var envObj = new JsonObject();
        foreach (var (k, v) in config.Env) envObj[k] = v;
        payload["env"] = envObj;
      }
      if (config.HttpPort.HasValue) payload["http_port"] = config.HttpPort.Value;
      var q = string.IsNullOrEmpty(duration) ? "" : $"?duration={Uri.EscapeDataString(duration)}";
      var (status, raw) = await owner.SendAsync(
        HttpMethod.Put,
        $"{SpritePath}/services/{Uri.EscapeDataString(serviceName)}{q}",
        Encoding.UTF8.GetBytes(payload.ToJsonString(CodeSandboxSupport.CompactJson)),
        "application/json",
        cancel);
      if (status >= 400) throw new SpriteApiException(Encoding.UTF8.GetString(raw), status);
      return EmptyStringsAsync();
    }

    private static async IAsyncEnumerable<string> EmptyStringsAsync()
    {
      await Task.CompletedTask;
      yield break;
    }

    public async Task StopServiceAsync(string serviceName, string? timeout = null, CancellationToken cancel = default)
    {
      var q = string.IsNullOrEmpty(timeout) ? "" : $"?timeout={Uri.EscapeDataString(timeout)}";
      await owner.SendJsonAsync(HttpMethod.Post, $"{SpritePath}/services/{Uri.EscapeDataString(serviceName)}/stop{q}", null, cancel);
    }

    public async Task DeleteServiceAsync(string serviceName, CancellationToken cancel = default)
    {
      await owner.SendJsonAsync(HttpMethod.Delete, $"{SpritePath}/services/{Uri.EscapeDataString(serviceName)}", null, cancel);
    }
  }

  private sealed class HttpSpriteFilesystem(HttpSpritesClient owner, string spritePath, string workingDir) : ISpriteFilesystem
  {
    private string BuildQuery(string path) =>
      $"path={Uri.EscapeDataString(path)}&workingDir={Uri.EscapeDataString(workingDir)}";

    public async Task<string> ReadFileAsync(string path, CancellationToken cancel = default)
    {
      var (status, raw) = await owner.SendAsync(HttpMethod.Get, $"{spritePath}/fs/read?{BuildQuery(path)}", null, null, cancel);
      if (status >= 400) throw new SpriteApiException(Encoding.UTF8.GetString(raw), status);
      return Encoding.UTF8.GetString(raw);
    }

    public Task WriteFileAsync(string path, string data, CancellationToken cancel = default) =>
      WriteFileBytesAsync(path, Encoding.UTF8.GetBytes(data), cancel);

    public async Task WriteFileBytesAsync(string path, byte[] data, CancellationToken cancel = default)
    {
      var (status, raw) = await owner.SendAsync(HttpMethod.Put, $"{spritePath}/fs/write?{BuildQuery(path)}&mkdir=true", data, "application/octet-stream", cancel);
      if (status >= 400) throw new SpriteApiException(Encoding.UTF8.GetString(raw), status);
    }

    public async Task<IReadOnlyList<SpriteDirent>> ReadDirAsync(string path, CancellationToken cancel = default)
    {
      var node = await owner.SendJsonAsync(HttpMethod.Get, $"{spritePath}/fs/list?{BuildQuery(path)}", null, cancel) as JsonObject;
      var entries = new List<SpriteDirent>();
      if (node?["entries"] is JsonArray arr)
      {
        foreach (var el in arr)
        {
          if (el is not JsonObject obj) continue;
          var n = CodeSandboxSupport.ReadJsonString(obj["name"]);
          if (!string.IsNullOrEmpty(n))
            entries.Add(new SpriteDirent(n, CodeSandboxSupport.ReadJsonBool(obj["isDir"]) == true));
        }
      }
      return entries;
    }

    public async Task RmAsync(string path, CancellationToken cancel = default)
    {
      await owner.SendJsonAsync(
        HttpMethod.Delete,
        $"{spritePath}/fs/delete",
        new JsonObject { ["path"] = path, ["workingDir"] = workingDir, ["recursive"] = true },
        cancel);
    }
  }
}

public sealed class FlyioSpritesCodeSandboxProvider :
  ICodeSandboxProvider,
  IEgressVerifiableSandboxProvider,
  IAgentSandboxProvider
{
  public const string DefaultBaseUrl = "https://api.sprites.dev";
  public const string DefaultNamePrefix = "mol-";
  public const string SpritesUrlSuffix = ".sprites.app";
  public const string SpritesAccessShimPath = "/etc/mol/sprites-access-shim.cjs";
  private const int MaxSpriteNameLength = 63;
  private const int EgressProbeTimeoutSeconds = 8;
  private const int DefaultEgressPropagationMs = 30_000;
  private const int DefaultEgressPollMs = 3_000;
  private const int ImportExtractTimeoutMs = 55_000;

  public const string SpritesAccessShimSource =
    "// Sprites access(2) EACCES workaround — REMOVE when Fly fixes cold-restore.\n" +
    "//\n" +
    "// Platform bug (docs/sprites-cold-restore-bug-report.md, molecule-workspace):\n" +
    "// after a sprite rehydrates from cold storage, access(2) returns EACCES for\n" +
    "// paths written before the sleep while stat/read/readdir all succeed. Node's\n" +
    "// fs.existsSync/fs.accessSync sit on access(2), so Vite's boot check (and any\n" +
    "// existsSync-gated tool) dies on every rehydrated sandbox. This preload falls\n" +
    "// back to stat(2) for existence checks. Permission checks use the original\n" +
    "// access(2) decision.\n" +
    "'use strict'\n" +
    "const fs = require('fs')\n" +
    "\n" +
    "const origAccessSync = fs.accessSync\n" +
    "const origAccess = fs.access\n" +
    "const origPromisesAccess = fs.promises.access\n" +
    "const origExistsSync = fs.existsSync\n" +
    "\n" +
    "const isBuggedEacces = (err) => !!err && err.code === 'EACCES'\n" +
    "const isExistenceCheck = (mode) => mode == null || mode === fs.constants.F_OK\n" +
    "\n" +
    "fs.accessSync = function accessSync(path, mode) {\n" +
    "  try {\n" +
    "    return origAccessSync.call(fs, path, mode)\n" +
    "  } catch (err) {\n" +
    "    if (!isBuggedEacces(err) || !isExistenceCheck(mode)) throw err\n" +
    "    fs.statSync(path) // throws (e.g. ENOENT) when the path is genuinely absent\n" +
    "    return undefined\n" +
    "  }\n" +
    "}\n" +
    "\n" +
    "fs.access = function access(path, mode, callback) {\n" +
    "  if (typeof mode === 'function') {\n" +
    "    callback = mode\n" +
    "    mode = undefined\n" +
    "  }\n" +
    "  origAccess.call(fs, path, mode, (err) => {\n" +
    "    if (!isBuggedEacces(err) || !isExistenceCheck(mode)) return callback(err)\n" +
    "    fs.stat(path, (statErr) => callback(statErr ? err : null))\n" +
    "  })\n" +
    "}\n" +
    "\n" +
    "fs.promises.access = async function access(path, mode) {\n" +
    "  try {\n" +
    "    return await origPromisesAccess.call(fs.promises, path, mode)\n" +
    "  } catch (err) {\n" +
    "    if (!isBuggedEacces(err) || !isExistenceCheck(mode)) throw err\n" +
    "    await fs.promises.stat(path) // rethrows when genuinely absent\n" +
    "    return undefined\n" +
    "  }\n" +
    "}\n" +
    "\n" +
    "fs.existsSync = function existsSync(path) {\n" +
    "  // existsSync swallows the bugged EACCES into a plain false — double-check\n" +
    "  // with stat before agreeing that the path is missing.\n" +
    "  if (origExistsSync.call(fs, path)) return true\n" +
    "  try {\n" +
    "    fs.statSync(path)\n" +
    "    return true\n" +
    "  } catch {\n" +
    "    return false\n" +
    "  }\n" +
    "}\n";

  private static readonly Regex EnvNamePattern = new(@"^[A-Za-z_][A-Za-z0-9_]*$", RegexOptions.CultureInvariant);

  private readonly SpritesCodeSandboxConfig config;
  private readonly ISpritesClient client;
  private readonly string prefix;
  private readonly ILogSink? logger;
  private readonly ITranslator? translator;
  private readonly TimeProvider clock;
  private readonly Func<int, CancellationToken, Task> sleepAsync;
  private bool warnedNoFileWatch;

  public string Name => "sprites";

  public FlyioSpritesCodeSandboxProvider(
    SpritesCodeSandboxConfig? config = null,
    ISpritesClient? client = null,
    HttpClient? httpClient = null,
    IConfiguration? configuration = null,
    Func<string, string?>? env = null,
    ILogSink? logger = null,
    ITranslator? translator = null,
    TimeProvider? clock = null,
    Func<int, CancellationToken, Task>? sleep = null)
  {
    this.config = config ?? new SpritesCodeSandboxConfig();
    var envLookup = CodeSandboxSupport.EnvLookup(configuration, env);
    this.logger = logger;
    this.translator = translator;
    this.clock = clock ?? TimeProvider.System;
    sleepAsync = sleep ?? ((ms, ct) => Task.Delay(ms, ct));
    prefix = this.config.NamePrefix ?? DefaultNamePrefix;

    if (client is not null)
    {
      this.client = client;
    }
    else
    {
      var token = this.config.Token ?? envLookup("SPRITE_TOKEN");
      if (string.IsNullOrEmpty(token))
      {
        throw new InvalidOperationException(CodeSandboxSupport.Translate(
          translator,
          "codeSandbox.sprites.error.noToken",
          null,
          "Sprites provider needs a token: set SPRITE_TOKEN or pass config.token."));
      }
      this.client = new HttpSpritesClient(
        httpClient ?? new HttpClient(),
        token,
        this.config.BaseUrl ?? envLookup("SPRITES_API_URL") ?? DefaultBaseUrl,
        this.config.RequestTimeoutMs ?? 30_000);
    }
  }

  public static string SpriteNameFor(string prefix, string projectId)
  {
    var sanitized = Regex.Replace(projectId.ToLowerInvariant(), @"[^a-z0-9-]+", "-").Trim('-');
    if (string.IsNullOrEmpty(sanitized))
      throw new ArgumentException($"Cannot derive a sprite name from project id {JsonSerializer.Serialize(projectId)}.");
    var full = $"{prefix}{sanitized}";
    return full.Length > MaxSpriteNameLength ? full[..MaxSpriteNameLength] : full;
  }

  public static string MapSpriteStatus(string? status) => (status ?? "").ToLowerInvariant() switch
  {
    "running" => "running",
    "warm" => "sleeping",
    "cold" => "stopped",
    _ => "creating"
  };

  private static void AssertEnvNames(IReadOnlyDictionary<string, string> envMap, ITranslator? translator = null)
  {
    foreach (var name in envMap.Keys)
    {
      if (EnvNamePattern.IsMatch(name)) continue;
      throw new ArgumentException(CodeSandboxSupport.Translate(
        translator,
        "codeSandbox.flyio.error.badEnvName",
        new Dictionary<string, string> { ["name"] = name },
        "Invalid environment variable name \"{{name}}\" — must match [A-Za-z_][A-Za-z0-9_]*."));
    }
  }

  public static string RenderPlatformEnv(IReadOnlyDictionary<string, string> envMap, ITranslator? translator = null)
  {
    AssertEnvNames(envMap, translator);
    var sb = new StringBuilder();
    foreach (var (k, v) in envMap)
    {
      var cleaned = v.Replace("\r", "", StringComparison.Ordinal).Replace("\n", "", StringComparison.Ordinal).Replace("'", "'\"'\"'", StringComparison.Ordinal);
      sb.Append("export ").Append(k).Append("='").Append(cleaned).Append("'\n");
    }
    if (sb.Length == 0) sb.Append('\n');
    return sb.ToString();
  }

  private static bool MatchesServiceDefinition(SpriteServiceDefinition? definition, SpriteServiceSpec desired)
  {
    if (definition is null) return false;
    if (definition.Cmd != desired.Cmd) return false;
    if (!definition.Args.SequenceEqual(desired.Args)) return false;
    if ((definition.Dir ?? "") != (desired.Dir ?? "")) return false;
    if (desired.HttpPort.HasValue && definition.HttpPort != desired.HttpPort) return false;
    if (desired.Env is null) return true;
    var currentEnv = definition.Env ?? new Dictionary<string, string>(StringComparer.Ordinal);
    if (currentEnv.Count != desired.Env.Count) return false;
    foreach (var (k, v) in desired.Env)
    {
      if (!currentEnv.TryGetValue(k, out var cur) || cur != v) return false;
    }
    return true;
  }

  private static async Task<SpriteServiceDefinition?> GetServiceOrNullAsync(ISpriteHandle sprite, string name, CancellationToken cancel)
  {
    try
    {
      return await sprite.GetServiceAsync(name, cancel);
    }
    catch (Exception ex) when (ex.Message.Contains("not found", StringComparison.OrdinalIgnoreCase) || ex is SpriteApiException { StatusCode: 404 })
    {
      return null;
    }
  }

  public static async Task EnsureServiceAsync(
    ISpriteHandle sprite,
    SpriteServiceSpec spec,
    ITranslator? translator = null,
    CancellationToken cancel = default)
  {
    var existing = await GetServiceOrNullAsync(sprite, spec.Name, cancel);
    var matches = MatchesServiceDefinition(existing, spec);

    if (existing is not null && !matches)
    {
      try { await sprite.StopServiceAsync(spec.Name, null, cancel); } catch { /* best-effort */ }
      try { await sprite.DeleteServiceAsync(spec.Name, cancel); } catch { /* best-effort */ }
    }

    if (existing is null || !matches)
    {
      var stream = await sprite.CreateServiceAsync(
        spec.Name,
        new SpriteServiceDefinition(spec.Cmd, spec.Args, spec.Dir, spec.Env, spec.HttpPort),
        null,
        cancel);
      try
      {
        await foreach (var _ in stream.WithCancellation(cancel)) { }
      }
      catch
      {
        // Broken log stream does not prove service failure; readback decides.
      }
    }

    var finalDef = await GetServiceOrNullAsync(sprite, spec.Name, cancel);
    if (!MatchesServiceDefinition(finalDef, spec))
    {
      throw new InvalidOperationException(CodeSandboxSupport.Translate(
        translator,
        "codeSandbox.sprites.error.serviceDefinition",
        new Dictionary<string, string> { ["name"] = spec.Name },
        "Service \"{{name}}\" did not take the requested definition — a running service silently keeps its old command (stop it first)."));
    }
  }

  private void WarnNoFileWatch()
  {
    if (warnedNoFileWatch) return;
    warnedNoFileWatch = true;
    logger?.Warn(
      "onFileChange is not supported by the Fly Sprites sandbox provider — the callback will never fire; poll with readDir/readFile if you need change detection.");
  }

  public async Task<ICodeSandbox> CreateAsync(SandboxConfig cfg, CancellationToken cancel = default)
  {
    if (!string.IsNullOrEmpty(cfg.TemplateId))
    {
      throw new InvalidOperationException(CodeSandboxSupport.Translate(
        translator,
        "codeSandbox.sprites.error.templatesUnsupported",
        new Dictionary<string, string> { ["templateId"] = cfg.TemplateId },
        "Sprites cannot boot from template \"{{templateId}}\": checkpoints are per-sprite and cannot seed a new one. Warm the pool instead."));
    }

    var envMap = cfg.Env ?? new Dictionary<string, string>(StringComparer.Ordinal);
    AssertEnvNames(envMap, translator);
    var name = SpriteNameFor(prefix, cfg.ProjectId);

    SpriteCreateConfig? resCfg = null;
    if (cfg.Resources is not null)
    {
      int? storageGB = cfg.Resources.DiskMB is > 0 ? Math.Max(1, (int)Math.Ceiling(cfg.Resources.DiskMB.Value / 1024.0)) : null;
      resCfg = new SpriteCreateConfig(cfg.Resources.MemoryMB, cfg.Resources.Cpu, cfg.Region, storageGB);
    }

    ISpriteHandle sprite;
    try
    {
      sprite = await client.CreateSpriteAsync(name, new SpriteCreateOptions(
        Config: resCfg,
        Environment: cfg.Env,
        UrlAuth: config.UrlAuth ?? "public",
        WaitForCapacity: true), cancel);
    }
    catch (Exception ex) when (ex.Message.Contains("already exists", StringComparison.OrdinalIgnoreCase))
    {
      logger?.Info("Adopting existing sprite", new { name });
      sprite = await client.GetSpriteAsync(name, cancel);
    }

    await ApplyCreationPoliciesAsync(sprite, envMap, cancel);
    return new SpritesCodeSandbox(this, sprite, MapSpriteStatus(sprite.Status ?? "running"));
  }

  private async Task ApplyCreationPoliciesAsync(ISpriteHandle sprite, IReadOnlyDictionary<string, string> envMap, CancellationToken cancel)
  {
    var viteHosts = new List<string> { SpritesUrlSuffix };
    if (config.ExtraViteAllowedHosts is not null) viteHosts.AddRange(config.ExtraViteAllowedHosts);

    var shimRequire = $"--require {SpritesAccessShimPath}";
    var callerNodeOptions = envMap.TryGetValue("NODE_OPTIONS", out var rawNodeOpts) ? rawNodeOpts.Trim() : "";
    var nodeOptions = callerNodeOptions.Contains(SpritesAccessShimPath, StringComparison.Ordinal)
      ? callerNodeOptions
      : string.IsNullOrEmpty(callerNodeOptions) ? shimRequire : $"{callerNodeOptions} {shimRequire}";

    var platformEnv = new Dictionary<string, string>(envMap, StringComparer.Ordinal)
    {
      ["VITE_ALLOWED_HOSTS"] = string.Join(",", viteHosts),
      ["NODE_OPTIONS"] = nodeOptions
    };

    var shimB64 = Convert.ToBase64String(Encoding.UTF8.GetBytes(SpritesAccessShimSource));
    var envContent = RenderPlatformEnv(platformEnv, translator);
    var envB64 = Convert.ToBase64String(Encoding.UTF8.GetBytes(envContent));

    SandboxExecResult result;
    try
    {
      result = await sprite.ExecFileAsync(
        "sh",
        [
          "-c",
          $"mkdir -p /etc/mol && printf %s '{shimB64}' | base64 -d > {SpritesAccessShimPath} && printf %s '{envB64}' | base64 -d > /etc/mol/env"
        ],
        null,
        cancel);
    }
    catch (SpriteExecException ex)
    {
      result = ex.Result;
    }

    if (result.ExitCode != 0)
    {
      throw new InvalidOperationException(CodeSandboxSupport.Translate(
        translator,
        "codeSandbox.sprites.error.envWrite",
        new Dictionary<string, string> { ["error"] = result.Stderr },
        "Writing the /etc/mol platform files failed: {{error}}"));
    }

    if (config.DefaultNetworkRules is { Count: > 0 })
      await sprite.UpdateNetworkPolicyAsync(config.DefaultNetworkRules, cancel);
  }

  public async Task<ICodeSandbox?> GetAsync(string id, CancellationToken cancel = default)
  {
    try
    {
      var sprite = await client.GetSpriteAsync(id, cancel);
      return new SpritesCodeSandbox(this, sprite, MapSpriteStatus(sprite.Status));
    }
    catch (SpriteApiException ex) when (ex.StatusCode == 404)
    {
      return null;
    }
  }

  public async Task<IReadOnlyList<ICodeSandbox>> ListAsync(string userId, CancellationToken cancel = default)
  {
    _ = userId;
    var output = new List<ICodeSandbox>();
    string? token = null;
    do
    {
      var page = await client.ListSpritesAsync(prefix, maxResults: 50, continuationToken: token, cancel);
      foreach (var item in page.Sprites)
      {
        var sprite = client.Sprite(item.Name, status: item.Status);
        output.Add(new SpritesCodeSandbox(this, sprite, MapSpriteStatus(item.Status)));
      }
      token = page.HasMore ? page.NextContinuationToken : null;
    } while (!string.IsNullOrEmpty(token));
    return output;
  }

  public async Task DestroyAsync(string id, CancellationToken cancel = default)
  {
    try
    {
      await client.DeleteSpriteAsync(id, cancel);
    }
    catch (SpriteApiException ex) when (ex.StatusCode == 404)
    {
      // Already gone is success.
    }
  }

  public async Task<EgressVerdict> VerifyEgressAsync(CancellationToken cancel = default)
  {
    var probeName = $"{prefix}egress-probe-{clock.GetUtcNow().ToUnixTimeMilliseconds():x}";
    var allowRule = config.DefaultNetworkRules?.FirstOrDefault(r => r.Action == "allow" && !string.IsNullOrEmpty(r.Domain));
    ISpriteHandle? sprite = null;
    try
    {
      sprite = await client.CreateSpriteAsync(probeName, new SpriteCreateOptions(UrlAuth: "sprite", WaitForCapacity: true), cancel);
      if (config.DefaultNetworkRules is { Count: > 0 })
        await sprite.UpdateNetworkPolicyAsync(config.DefaultNetworkRules, cancel);

      const string canary = "example.com";
      async Task<bool> ProbeHostAsync(string host)
      {
        var res = await sprite.ExecFileAsync(
          "sh",
          ["-c", $"curl -sI --max-time {EgressProbeTimeoutSeconds} https://{host} > /dev/null && echo OK || echo BLOCKED"],
          new SandboxExecOptions(Timeout: (EgressProbeTimeoutSeconds + 5) * 1000),
          cancel);
        return res.Stdout.Contains("OK", StringComparison.Ordinal);
      }

      var canaryReachable = await ProbeHostAsync(canary);
      var propagationMs = config.EgressPropagationMs ?? DefaultEgressPropagationMs;
      var pollMs = config.EgressPollMs ?? DefaultEgressPollMs;
      if (allowRule is not null && canaryReachable && propagationMs > 0)
      {
        var deadline = clock.GetUtcNow().ToUnixTimeMilliseconds() + propagationMs;
        while (canaryReachable && clock.GetUtcNow().ToUnixTimeMilliseconds() < deadline)
        {
          await sleepAsync(pollMs, cancel);
          canaryReachable = await ProbeHostAsync(canary);
        }
      }

      if (allowRule is null)
      {
        return canaryReachable
          ? new EgressVerdict(
              State: "open",
              Detail: $"No defaultNetworkRules are configured and a fresh sprite reached https://{canary} — sprite egress is unrestricted.",
              Remediation: "Set SpritesConfig.defaultNetworkRules to an allow-list of the domains sandboxes need.")
          : new EgressVerdict(
              State: "inconclusive",
              Detail: $"The canary probe to https://{canary} failed with no policy configured — that is indistinguishable from the canary being unreachable.");
      }

      var allowedReachable = await ProbeHostAsync(allowRule.Domain!);
      if (allowedReachable && !canaryReachable)
      {
        return new EgressVerdict(
          State: "filtered",
          Detail: $"Sprite network policy enforced: {allowRule.Domain} connected and the non-allowlisted canary {canary} was denied.");
      }
      if (canaryReachable)
      {
        return new EgressVerdict(
          State: "open",
          Detail: $"The non-allowlisted canary {canary} was reachable despite the configured policy.",
          Remediation: "Check the sprite network policy rules and their propagation.");
      }
      return new EgressVerdict(
        State: "inconclusive",
        Detail: $"Both the allowed target {allowRule.Domain} and the canary failed — the probe cannot distinguish filtering from the sprite having no egress at all.");
    }
    catch (Exception ex)
    {
      return new EgressVerdict(
        State: "inconclusive",
        Detail: $"The Sprites egress probe could not run: {ex.Message}",
        Remediation: "Check that SPRITE_TOKEN can create sprites and that the organization has capacity.");
    }
    finally
    {
      if (sprite is not null)
      {
        try { await client.DeleteSpriteAsync(probeName, CancellationToken.None); }
        catch (Exception ex) { logger?.Warn("Failed to delete egress probe sprite", new { probeName, error = ex.Message }); }
      }
    }
  }

  // Explicit IAgentSandboxProvider bridge
  async Task<IAgentSandbox> IAgentSandboxProvider.CreateAsync(AgentSandboxConfig config, CancellationToken cancel)
  {
    var sbx = await CreateAsync(new SandboxConfig(ProjectId: config.ProjectId, Env: config.Env, Labels: config.Labels), cancel);
    return (IAgentSandbox)sbx;
  }

  private sealed class SpritesCodeSandbox(FlyioSpritesCodeSandboxProvider provider, ISpriteHandle sprite, string status) :
    ICodeSandbox,
    IArchiveImportSandbox,
    IResourceAdjustableSandbox,
    IAgentSandbox
  {
    public string Id => sprite.Name;
    public string Status => status;
    public string PreviewUrl => sprite.Url ?? "";

    public Task StartAsync(CancellationToken cancel = default) => Task.CompletedTask;
    public Task StopAsync(CancellationToken cancel = default) => Task.CompletedTask;
    public Task SleepAsync(CancellationToken cancel = default) => Task.CompletedTask;
    public Task WakeAsync(CancellationToken cancel = default) => Task.CompletedTask;

    public async Task<SandboxExecResult> ExecAsync(string command, SandboxExecOptions? opts = null, CancellationToken cancel = default)
    {
      try
      {
        return await sprite.ExecFileAsync("sh", ["-c", command], opts, cancel);
      }
      catch (SpriteExecException ex)
      {
        return ex.Result;
      }
    }

    public Task<string> ReadFileAsync(string path, CancellationToken cancel = default) =>
      sprite.Filesystem("/").ReadFileAsync(path, cancel);

    public Task WriteFileAsync(string path, string content, CancellationToken cancel = default) =>
      sprite.Filesystem("/").WriteFileAsync(path, content, cancel);

    public async Task<IReadOnlyList<SandboxDirEntry>> ReadDirAsync(string path, CancellationToken cancel = default)
    {
      var entries = await sprite.Filesystem("/").ReadDirAsync(path, cancel);
      return entries.Select(e => new SandboxDirEntry(e.Name, e.IsDirectory ? "directory" : "file")).ToArray();
    }

    public Task DeleteFileAsync(string path, CancellationToken cancel = default) =>
      sprite.Filesystem("/").RmAsync(path, cancel);

    public async Task ImportFilesAsync(string path, IAsyncEnumerable<byte[]> archive, CancellationToken cancel = default)
    {
      using var ms = new MemoryStream();
      await foreach (var chunk in archive.WithCancellation(cancel))
      {
        if (chunk.Length > 0) ms.Write(chunk, 0, chunk.Length);
      }
      var tmp = $"/tmp/mol-import-{provider.clock.GetUtcNow().ToUnixTimeMilliseconds():x}.tar";
      await sprite.Filesystem("/").WriteFileBytesAsync(tmp, ms.ToArray(), cancel);
      var quotedPath = CodeSandboxSupport.ShellQuote(path);
      var quotedTmp = CodeSandboxSupport.ShellQuote(tmp);
      SandboxExecResult result;
      try
      {
        result = await sprite.ExecFileAsync(
          "sh",
          ["-c", $"mkdir -p {quotedPath} && tar -xf {quotedTmp} -C {quotedPath} --no-same-owner --no-same-permissions && rm -f {quotedTmp}"],
          new SandboxExecOptions(Timeout: ImportExtractTimeoutMs),
          cancel);
      }
      catch (SpriteExecException ex)
      {
        result = ex.Result;
      }
      if (result.ExitCode != 0)
      {
        throw new InvalidOperationException(CodeSandboxSupport.Translate(
          provider.translator,
          "codeSandbox.sprites.error.importExtract",
          new Dictionary<string, string> { ["error"] = result.Stderr },
          "Extracting the imported archive failed: {{error}}"));
      }
    }

    public string GetPreviewUrl(int? port = null)
    {
      _ = port;
      return PreviewUrl;
    }

    public Action OnFileChange(Action<FileChangeEvent> cb)
    {
      _ = cb;
      provider.WarnNoFileWatch();
      return static () => { };
    }

    public async Task SetResourcesAsync(SandboxResources resources, CancellationToken cancel = default)
    {
      if (resources.Cpu is not null || resources.DiskMB is not null)
      {
        throw new InvalidOperationException(CodeSandboxSupport.Translate(
          provider.translator,
          "codeSandbox.sprites.error.resourcesUnsupported",
          null,
          "Sprites resource policy can only change the memory ceiling; cpu/disk are fixed."));
      }
      if (resources.MemoryMB is not null)
        await sprite.UpdateResourcesPolicyAsync(resources.MemoryMB.Value, null, cancel);
    }

    async Task<AgentExecResult> IAgentSandbox.ExecAsync(string command, AgentExecOptions? options, CancellationToken cancel)
    {
      var res = await ExecAsync(command, options is null ? null : new SandboxExecOptions(options.Cwd, options.Timeout, options.Env), cancel);
      return new AgentExecResult(res.Stdout, res.Stderr, res.ExitCode);
    }
  }
}
