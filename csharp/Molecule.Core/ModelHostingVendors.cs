using System.Collections.Concurrent;
using System.Diagnostics;
using System.Globalization;
using System.Net.Http.Headers;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.Extensions.Configuration;

namespace Molecule.Core;

public sealed record ModelAccelerator(
  string Kind,
  double? MinVramGb = null,
  string? Model = null);

public sealed record ModelEndpointScaling(
  double MinInstances,
  double MaxInstances,
  double IdleTimeoutSeconds,
  double? Concurrency = null);

public sealed record ModelDeploySpec(
  string Name,
  string Image,
  double Port,
  string HealthPath,
  ModelAccelerator Accelerator,
  string Region,
  ModelEndpointScaling Scaling,
  string Access,
  string[]? Command = null,
  IReadOnlyDictionary<string, string>? Env = null,
  IReadOnlyDictionary<string, string>? SecretEnv = null,
  double? Cpu = null,
  double? MemoryMb = null,
  bool? ServerEnforcesAuth = null);

public sealed record ModelProviderCapabilities(
  string[] Accelerators,
  string[] Regions,
  bool ScaleToZero,
  double[] IdleTimeoutRange,
  bool PlatformAuth,
  string? ColdStartHint = null)
{
  public HostingCapabilities ToCoreCapabilities() =>
    new(ScaleToZero, IdleTimeoutRange, Accelerators, PlatformAuth);
}

public sealed record ModelEndpoint(
  string Id,
  string Name,
  string Provider,
  string Url,
  string Status,
  string Region,
  ModelAccelerator Accelerator,
  ModelEndpointScaling Scaling,
  string? CreatedAt = null,
  string? Error = null);

public sealed record ModelDeployOptions(
  Action<string>? Log = null,
  int? TimeoutMs = null);

public sealed record ModelExpectedLoad(
  double RequestsPerDay,
  double BusyMsPerRequest);

public sealed record ModelCostBasis(
  string Item,
  double UnitPrice,
  string Unit,
  string Source,
  string VerifiedAt);

public sealed record ModelCostEstimate(
  string Currency,
  double Monthly,
  ModelCostBasis[] Basis);

public interface IModelHostingProvider
{
  string Name { get; }
  ModelProviderCapabilities Capabilities { get; }
  Task<ModelEndpoint> DeployAsync(ModelDeploySpec spec, ModelDeployOptions? options = null, CancellationToken cancel = default);
  Task<ModelEndpoint?> GetAsync(string id, CancellationToken cancel = default);
  Task<ModelEndpoint[]> ListAsync(CancellationToken cancel = default);
  Task<ModelEndpoint> ScaleAsync(string id, ModelEndpointScaling scaling, CancellationToken cancel = default);
  Task RemoveAsync(string id, CancellationToken cancel = default);
  Task<Dictionary<string, string>> AuthHeadersAsync(string id, CancellationToken cancel = default);
  bool SupportsEstimate => false;
  Task<ModelCostEstimate> EstimateAsync(ModelDeploySpec spec, ModelExpectedLoad load, CancellationToken cancel = default) =>
    throw new NotSupportedException($"model-hosting ({Name}): estimate is not supported");
}

internal static class ModelHostingSupport
{
  private static readonly ConcurrentDictionary<string, Secrets> PackageSecrets = new(StringComparer.Ordinal);

  internal static void AssertDeployable(ModelDeploySpec spec, ModelProviderCapabilities capabilities, string providerName)
  {
    var coreSpec = new ModelEndpointSpec(
      spec.Name,
      spec.Image,
      spec.Port,
      spec.HealthPath,
      new EndpointScaling(spec.Scaling.MinInstances, spec.Scaling.MaxInstances, spec.Scaling.IdleTimeoutSeconds),
      new Accelerator(spec.Accelerator.Kind, spec.Accelerator.MinVramGb ?? 0),
      spec.Access,
      spec.ServerEnforcesAuth ?? false);
    ModelHosting.AssertDeployable(coreSpec, capabilities.ToCoreCapabilities(), providerName);
  }

  internal static ConfigNotConfiguredException ConfigNotConfigured(Secrets? secrets, string packageName, string key, string capability)
  {
    var effective = secrets ?? PackageSecrets.GetOrAdd(packageName, static pkg => new Secrets(new Bonds([]), new InstalledBonds([pkg])));
    return effective.ConfigNotConfiguredError(key, capability);
  }

  internal static Func<string, string?> EnvLookup(IConfiguration? config, Func<string, string?>? env)
  {
    if (env is not null) return env;
    if (config is not null) return key => config[key];
    return Environment.GetEnvironmentVariable;
  }

  internal static JsonValue JsonNumber(double value) =>
    double.IsInteger(value) && value is >= long.MinValue and <= long.MaxValue
      ? JsonValue.Create((long)value)
      : JsonValue.Create(value);

  internal static string FormatNum(double value) =>
    double.IsInteger(value) && value is >= long.MinValue and <= long.MaxValue
      ? ((long)value).ToString(CultureInfo.InvariantCulture)
      : value.ToString(CultureInfo.InvariantCulture);

  internal static double? ReadNumber(JsonNode? node)
  {
    if (node is not JsonValue v || v.GetValueKind() != JsonValueKind.Number) return null;
    if (v.TryGetValue<JsonElement>(out var elem)) return elem.GetDouble();
    if (v.TryGetValue<double>(out var d)) return d;
    if (v.TryGetValue<long>(out var l)) return l;
    if (v.TryGetValue<int>(out var i)) return i;
    if (v.TryGetValue<decimal>(out var m)) return (double)m;
    return null;
  }

  internal static string? ReadString(JsonNode? node) =>
    node is JsonValue v && v.GetValueKind() == JsonValueKind.String ? v.GetValue<string>() : null;

  internal static bool? ReadBool(JsonNode? node)
  {
    if (node is not JsonValue v) return null;
    return v.GetValueKind() switch
    {
      JsonValueKind.True => true,
      JsonValueKind.False => false,
      _ => null
    };
  }

  internal static string Base64Url(byte[] bytes) =>
    Convert.ToBase64String(bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_');

  internal static string Base64Url(string text) => Base64Url(Encoding.UTF8.GetBytes(text));

  internal static string EncodeForm(string value) =>
    Uri.EscapeDataString(value).Replace("%20", "+");

  internal static HttpRequestMessage BuildJsonRequest(string method, string url, string? authorization, JsonNode? body)
  {
    var request = new HttpRequestMessage(new HttpMethod(method), url);
    if (!string.IsNullOrEmpty(authorization))
    {
      request.Headers.TryAddWithoutValidation("authorization", authorization);
    }
    if (body is not null)
    {
      var bytes = Encoding.UTF8.GetBytes(body.ToJsonString(WireFormat.Compact));
      request.Content = new ByteArrayContent(bytes);
      request.Content.Headers.ContentType = new MediaTypeHeaderValue("application/json");
    }
    else
    {
      request.Headers.TryAddWithoutValidation("content-type", "application/json");
    }
    return request;
  }

  internal static Dictionary<string, string> MergeEnv(
    IReadOnlyDictionary<string, string>? env,
    IReadOnlyDictionary<string, string>? secretEnv)
  {
    var merged = new Dictionary<string, string>(StringComparer.Ordinal);
    if (env is not null)
    {
      foreach (var (k, v) in env) merged[k] = v;
    }
    if (secretEnv is not null)
    {
      foreach (var (k, v) in secretEnv) merged[k] = v;
    }
    return merged;
  }

  internal static JsonObject ToJson(ModelAccelerator accel)
  {
    var obj = new JsonObject { ["kind"] = accel.Kind };
    if (accel.Kind == "gpu")
    {
      if (accel.MinVramGb.HasValue) obj["minVramGb"] = JsonNumber(accel.MinVramGb.Value);
      if (!string.IsNullOrEmpty(accel.Model)) obj["model"] = accel.Model;
    }
    return obj;
  }

  internal static JsonObject ToJson(ModelEndpointScaling scaling)
  {
    var obj = new JsonObject
    {
      ["minInstances"] = JsonNumber(scaling.MinInstances),
      ["maxInstances"] = JsonNumber(scaling.MaxInstances),
      ["idleTimeoutSeconds"] = JsonNumber(scaling.IdleTimeoutSeconds)
    };
    if (scaling.Concurrency.HasValue) obj["concurrency"] = JsonNumber(scaling.Concurrency.Value);
    return obj;
  }

  internal static JsonObject ToJson(ModelEndpoint endpoint)
  {
    var obj = new JsonObject
    {
      ["id"] = endpoint.Id,
      ["name"] = endpoint.Name,
      ["provider"] = endpoint.Provider,
      ["url"] = endpoint.Url,
      ["status"] = endpoint.Status,
      ["region"] = endpoint.Region,
      ["accelerator"] = ToJson(endpoint.Accelerator),
      ["scaling"] = ToJson(endpoint.Scaling)
    };
    if (!string.IsNullOrEmpty(endpoint.CreatedAt)) obj["createdAt"] = endpoint.CreatedAt;
    if (!string.IsNullOrEmpty(endpoint.Error)) obj["error"] = endpoint.Error;
    return obj;
  }

  internal static JsonObject ToJson(ModelProviderCapabilities caps)
  {
    var obj = new JsonObject
    {
      ["accelerators"] = new JsonArray(caps.Accelerators.Select(a => (JsonNode?)JsonValue.Create(a)).ToArray()),
      ["regions"] = new JsonArray(caps.Regions.Select(r => (JsonNode?)JsonValue.Create(r)).ToArray()),
      ["scaleToZero"] = caps.ScaleToZero,
      ["idleTimeoutRange"] = new JsonArray(caps.IdleTimeoutRange.Select(v => (JsonNode?)JsonNumber(v)).ToArray()),
      ["platformAuth"] = caps.PlatformAuth
    };
    if (!string.IsNullOrEmpty(caps.ColdStartHint)) obj["coldStartHint"] = caps.ColdStartHint;
    return obj;
  }

  internal static JsonObject ToJson(ModelCostEstimate estimate)
  {
    var basis = new JsonArray();
    foreach (var b in estimate.Basis)
    {
      basis.Add(new JsonObject
      {
        ["item"] = b.Item,
        ["unitPrice"] = JsonNumber(b.UnitPrice),
        ["unit"] = b.Unit,
        ["source"] = b.Source,
        ["verifiedAt"] = b.VerifiedAt
      });
    }
    return new JsonObject
    {
      ["currency"] = estimate.Currency,
      ["monthly"] = JsonNumber(estimate.Monthly),
      ["basis"] = basis
    };
  }
}

public static class ModelHostingJson
{
  public static JsonObject ToJson(ModelEndpoint endpoint) => ModelHostingSupport.ToJson(endpoint);
  public static JsonObject ToJson(ModelProviderCapabilities capabilities) => ModelHostingSupport.ToJson(capabilities);
  public static JsonObject ToJson(ModelCostEstimate estimate) => ModelHostingSupport.ToJson(estimate);
}

// ============================================================================
// 1. Google Cloud Run (@molecule/api-model-hosting-cloud-run)
// ============================================================================

public sealed record CloudRunConfig(
  string? ProjectId = null,
  string? ServiceAccountJson = null,
  string? UsRegion = null,
  string? EuRegion = null,
  string? RuntimeServiceAccount = null,
  string? ApiBaseUrl = null,
  string? TokenUrl = null,
  int? PollIntervalMs = null);

public sealed record CloudRunServiceAccountKey(
  string ClientEmail,
  string PrivateKey,
  string? PrivateKeyId = null);

public sealed class CloudRunApiException(string message, int status, string? code = null) : Exception(message)
{
  public int Status { get; } = status;
  public string? Code { get; } = code;
}

public sealed class GoogleTokenSource
{
  private sealed record CachedToken(string Token, long ExpiresAtMs);

  private readonly HttpClient http;
  private readonly Func<CloudRunServiceAccountKey> keyProvider;
  private readonly string tokenUrl;
  private readonly TimeProvider clock;
  private readonly Lock gate = new();
  private readonly Dictionary<string, CachedToken> cache = new(StringComparer.Ordinal);
  private readonly Dictionary<string, Task<string>> pending = new(StringComparer.Ordinal);

  public GoogleTokenSource(
    HttpClient http,
    Func<CloudRunServiceAccountKey> keyProvider,
    string tokenUrl = CloudRunModelHostingProvider.GoogleTokenUrl,
    TimeProvider? clock = null)
  {
    this.http = http;
    this.keyProvider = keyProvider;
    this.tokenUrl = tokenUrl;
    this.clock = clock ?? TimeProvider.System;
  }

  public Task<string> AccessTokenAsync(CancellationToken cancel = default) =>
    FetchTokenAsync(
      $"scope:{CloudRunModelHostingProvider.CloudPlatformScope}",
      new Dictionary<string, string> { ["scope"] = CloudRunModelHostingProvider.CloudPlatformScope },
      "access_token",
      cancel);

  public Task<string> IdTokenAsync(string audience, CancellationToken cancel = default) =>
    FetchTokenAsync(
      $"aud:{audience}",
      new Dictionary<string, string> { ["target_audience"] = audience },
      "id_token",
      cancel);

  private Task<string> FetchTokenAsync(
    string cacheKey,
    IReadOnlyDictionary<string, string> claims,
    string field,
    CancellationToken cancel)
  {
    lock (gate)
    {
      if (cache.TryGetValue(cacheKey, out var hit) && hit.ExpiresAtMs > clock.GetUtcNow().ToUnixTimeMilliseconds() + 60_000)
      {
        return Task.FromResult(hit.Token);
      }
      if (pending.TryGetValue(cacheKey, out var inflight))
      {
        return inflight;
      }
      var request = ExchangeTokenWithCleanupAsync(cacheKey, claims, field, cancel);
      pending[cacheKey] = request;
      return request;
    }
  }

  private async Task<string> ExchangeTokenWithCleanupAsync(
    string cacheKey,
    IReadOnlyDictionary<string, string> claims,
    string field,
    CancellationToken cancel)
  {
    try
    {
      return await ExchangeTokenAsync(cacheKey, claims, field, cancel);
    }
    finally
    {
      lock (gate)
      {
        pending.Remove(cacheKey);
      }
    }
  }

  private async Task<string> ExchangeTokenAsync(
    string cacheKey,
    IReadOnlyDictionary<string, string> claims,
    string field,
    CancellationToken cancel)
  {
    var assertion = CloudRunModelHostingProvider.SignServiceAccountJwt(
      keyProvider(),
      claims,
      tokenUrl,
      clock.GetUtcNow().ToUnixTimeSeconds());
    var bodyText = $"grant_type={ModelHostingSupport.EncodeForm("urn:ietf:params:oauth:grant-type:jwt-bearer")}&assertion={ModelHostingSupport.EncodeForm(assertion)}";
    using var req = new HttpRequestMessage(HttpMethod.Post, tokenUrl)
    {
      Content = new ByteArrayContent(Encoding.UTF8.GetBytes(bodyText))
    };
    req.Content.Headers.ContentType = new MediaTypeHeaderValue("application/x-www-form-urlencoded");
    using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(cancel);
    timeoutCts.CancelAfter(20_000);
    using var res = await http.SendAsync(req, timeoutCts.Token);
    var status = (int)res.StatusCode;
    JsonObject? body = null;
    try
    {
      var text = await res.Content.ReadAsStringAsync(timeoutCts.Token);
      if (!string.IsNullOrEmpty(text)) body = JsonNode.Parse(text) as JsonObject;
    }
    catch (JsonException)
    {
      body = null;
    }
    var token = ModelHostingSupport.ReadString(body?[field]);
    if (!res.IsSuccessStatusCode || string.IsNullOrEmpty(token))
    {
      throw new CloudRunApiException($"Google token exchange failed ({status})", status);
    }
    var expiresIn = ModelHostingSupport.ReadNumber(body?["expires_in"]);
    var ttl = expiresIn.HasValue ? (long)(expiresIn.Value * 1000) : 3_300_000L;
    var expiresAt = clock.GetUtcNow().ToUnixTimeMilliseconds() + ttl;
    lock (gate)
    {
      cache[cacheKey] = new CachedToken(token, expiresAt);
    }
    return token;
  }
}

public sealed class CloudRunClient(
  HttpClient http,
  GoogleTokenSource tokens,
  string apiBaseUrl = CloudRunModelHostingProvider.CloudRunApi)
{
  private static readonly Regex SegmentPattern = new(@"^[a-zA-Z0-9._-]+\z", RegexOptions.CultureInvariant);
  private static readonly Regex ErrorCodePattern = new(@"^[A-Z_]{1,60}\z", RegexOptions.CultureInvariant);

  private async Task<JsonObject?> CallAsync(
    string method,
    string path,
    JsonObject? body = null,
    IReadOnlyList<(string Key, string Value)>? queryParams = null,
    CancellationToken cancel = default)
  {
    var segments = path.Split('/');
    if (segments.Length == 0 || !segments.All(s => SegmentPattern.IsMatch(s) && s != "." && s != ".."))
    {
      throw new InvalidOperationException("Invalid Cloud Run resource path");
    }
    var query = queryParams is { Count: > 0 }
      ? "?" + string.Join("&", queryParams.Select(p => $"{ModelHostingSupport.EncodeForm(p.Key)}={ModelHostingSupport.EncodeForm(p.Value)}"))
      : "";
    var url = $"{apiBaseUrl.TrimEnd('/')}/v2/{path}{query}";
    var token = await tokens.AccessTokenAsync(cancel);
    using var req = ModelHostingSupport.BuildJsonRequest(method, url, $"Bearer {token}", body);
    using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(cancel);
    timeoutCts.CancelAfter(20_000);
    using var res = await http.SendAsync(req, timeoutCts.Token);
    var status = (int)res.StatusCode;
    JsonNode? parsed = null;
    try
    {
      var text = await res.Content.ReadAsStringAsync(timeoutCts.Token);
      if (!string.IsNullOrEmpty(text)) parsed = JsonNode.Parse(text);
    }
    catch (JsonException)
    {
      parsed = null;
    }
    if (status == 404) return null;
    var json = parsed as JsonObject ?? new JsonObject();
    if (!res.IsSuccessStatusCode)
    {
      var errStatus = ModelHostingSupport.ReadString((json["error"] as JsonObject)?["status"]);
      var code = !string.IsNullOrEmpty(errStatus) && ErrorCodePattern.IsMatch(errStatus) ? errStatus : null;
      throw new CloudRunApiException($"Cloud Run {method} failed ({status})", status, code);
    }
    return json;
  }

  public Task<JsonObject?> GetServiceAsync(string name, CancellationToken cancel = default) =>
    CallAsync("GET", name, cancel: cancel);

  public async Task<JsonObject[]> ListServicesAsync(string parent, CancellationToken cancel = default)
  {
    var results = new List<JsonObject>();
    var seen = new HashSet<string>(StringComparer.Ordinal);
    var pageToken = "";
    do
    {
      var query = string.IsNullOrEmpty(pageToken) ? null : new[] { ("pageToken", pageToken) };
      var page = await CallAsync("GET", $"{parent}/services", queryParams: query, cancel: cancel);
      if (page?["services"] is JsonArray arr)
      {
        foreach (var item in arr)
        {
          if (item is JsonObject obj) results.Add(obj);
        }
      }
      var nextTokenNode = page?["nextPageToken"];
      if (nextTokenNode is null)
      {
        pageToken = "";
      }
      else
      {
        var nextToken = ModelHostingSupport.ReadString(nextTokenNode);
        if (nextToken is null)
        {
          throw new CloudRunApiException("Cloud Run service pagination returned an invalid continuation", 502);
        }
        pageToken = nextToken;
        if (!string.IsNullOrEmpty(pageToken))
        {
          if (!seen.Add(pageToken))
          {
            throw new CloudRunApiException("Cloud Run service pagination returned an invalid continuation", 502);
          }
        }
      }
    } while (!string.IsNullOrEmpty(pageToken));
    return [.. results];
  }

  public async Task CreateServiceAsync(string parent, string serviceId, JsonObject service, CancellationToken cancel = default)
  {
    await CallAsync("POST", $"{parent}/services", service, [("serviceId", serviceId)], cancel);
  }

  public async Task UpdateServiceAsync(string name, JsonObject service, CancellationToken cancel = default)
  {
    await CallAsync("PATCH", name, service, cancel: cancel);
  }

  public async Task DeleteServiceAsync(string name, CancellationToken cancel = default)
  {
    await CallAsync("DELETE", name, cancel: cancel);
  }
}

public sealed class CloudRunModelHostingProvider : IModelHostingProvider
{
  public const string PackageName = "@molecule/api-model-hosting-cloud-run";
  public const string CloudRunApi = "https://run.googleapis.com";
  public const string GoogleTokenUrl = "https://oauth2.googleapis.com/token";
  public const string CloudPlatformScope = "https://www.googleapis.com/auth/cloud-platform";
  public const string ManagedLabel = "molecule-model-hosting";
  private const int DefaultTimeoutMs = 15 * 60_000;

  public static readonly string[] CloudRunGpuRegions =
  [
    "asia-southeast1",
    "asia-south1",
    "europe-west1",
    "europe-west4",
    "us-central1",
    "us-east4"
  ];

  public static readonly ModelProviderCapabilities CloudRunCapabilities = new(
    Accelerators: ["cpu", "nvidia-l4"],
    Regions: ["us", "eu", .. CloudRunGpuRegions],
    ScaleToZero: true,
    IdleTimeoutRange: [0, 86_400],
    PlatformAuth: true,
    ColdStartHint: "L4 instances \"start in approximately 5 seconds\", plus the model load");

  private readonly CloudRunConfig config;
  private readonly Func<string, string?> env;
  private readonly Secrets? secrets;
  private readonly TimeProvider clock;
  private readonly GoogleTokenSource tokens;
  private readonly CloudRunClient api;

  public string Name => "cloud-run";
  public ModelProviderCapabilities Capabilities => CloudRunCapabilities;

  public CloudRunModelHostingProvider(
    HttpClient http,
    CloudRunConfig? config = null,
    IConfiguration? configuration = null,
    Secrets? secrets = null,
    TimeProvider? clock = null,
    Func<string, string?>? env = null)
  {
    this.config = config ?? new CloudRunConfig();
    this.env = ModelHostingSupport.EnvLookup(configuration, env);
    this.secrets = secrets;
    this.clock = clock ?? TimeProvider.System;
    tokens = new GoogleTokenSource(
      http,
      () => ParseServiceAccountKey(this.config.ServiceAccountJson ?? this.env("GOOGLE_SERVICE_ACCOUNT_JSON"), this.secrets),
      this.config.TokenUrl ?? GoogleTokenUrl,
      this.clock);
    api = new CloudRunClient(http, tokens, this.config.ApiBaseUrl ?? CloudRunApi);
  }

  public static CloudRunServiceAccountKey ParseServiceAccountKey(string? raw, Secrets? secrets = null)
  {
    if (string.IsNullOrEmpty(raw))
    {
      throw ModelHostingSupport.ConfigNotConfigured(secrets, PackageName, "GOOGLE_SERVICE_ACCOUNT_JSON", "Cloud Run model hosting");
    }
    JsonObject? parsed;
    try
    {
      parsed = JsonNode.Parse(raw) as JsonObject;
    }
    catch (JsonException)
    {
      throw new InvalidOperationException("GOOGLE_SERVICE_ACCOUNT_JSON must contain the JSON key file contents");
    }
    var clientEmail = ModelHostingSupport.ReadString(parsed?["client_email"]);
    var privateKey = ModelHostingSupport.ReadString(parsed?["private_key"]);
    if (string.IsNullOrEmpty(clientEmail) || string.IsNullOrEmpty(privateKey))
    {
      throw new InvalidOperationException("GOOGLE_SERVICE_ACCOUNT_JSON is missing client_email or private_key");
    }
    var privateKeyId = ModelHostingSupport.ReadString(parsed?["private_key_id"]);
    return new CloudRunServiceAccountKey(
      clientEmail,
      privateKey,
      string.IsNullOrEmpty(privateKeyId) ? null : privateKeyId);
  }

  public static string SignServiceAccountJwt(
    CloudRunServiceAccountKey key,
    IReadOnlyDictionary<string, string> claims,
    string tokenUrl,
    long? nowSeconds = null)
  {
    var now = nowSeconds ?? DateTimeOffset.UtcNow.ToUnixTimeSeconds();
    var header = new JsonObject
    {
      ["alg"] = "RS256",
      ["typ"] = "JWT"
    };
    if (!string.IsNullOrEmpty(key.PrivateKeyId)) header["kid"] = key.PrivateKeyId;
    var payload = new JsonObject
    {
      ["iss"] = key.ClientEmail,
      ["aud"] = tokenUrl,
      ["iat"] = now,
      ["exp"] = now + 3600
    };
    foreach (var (k, v) in claims) payload[k] = v;
    var unsigned = $"{ModelHostingSupport.Base64Url(header.ToJsonString(WireFormat.Compact))}.{ModelHostingSupport.Base64Url(payload.ToJsonString(WireFormat.Compact))}";
    try
    {
      using var rsa = RSA.Create();
      rsa.ImportFromPem(key.PrivateKey.AsSpan());
      var sig = rsa.SignData(Encoding.UTF8.GetBytes(unsigned), HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
      return $"{unsigned}.{ModelHostingSupport.Base64Url(sig)}";
    }
    catch (Exception)
    {
      throw new InvalidOperationException("Cloud Run service account signing failed");
    }
  }

  public static JsonObject ToRunService(ModelDeploySpec spec, string? runtimeServiceAccount = null)
  {
    var gpu = spec.Accelerator.Kind == "gpu";
    var cpu = Math.Max(spec.Cpu ?? (gpu ? 4 : 2), gpu ? 4 : 1);
    var memoryMb = Math.Max(spec.MemoryMb ?? (gpu ? 16_384 : 4096), gpu ? 16_384 : 512);
    var envList = new JsonArray();
    if (spec.Env is not null)
    {
      foreach (var (k, v) in spec.Env)
      {
        envList.Add(new JsonObject { ["name"] = k, ["value"] = v });
      }
    }
    if (spec.SecretEnv is not null)
    {
      foreach (var (k, v) in spec.SecretEnv)
      {
        envList.Add(new JsonObject { ["name"] = k, ["value"] = v });
      }
    }
    var limits = new JsonObject
    {
      ["cpu"] = ModelHostingSupport.FormatNum(cpu),
      ["memory"] = $"{ModelHostingSupport.FormatNum(memoryMb)}Mi"
    };
    if (gpu) limits["nvidia.com/gpu"] = "1";
    var container = new JsonObject
    {
      ["image"] = spec.Image,
      ["ports"] = new JsonArray(new JsonObject { ["containerPort"] = ModelHostingSupport.JsonNumber(spec.Port) })
    };
    if (envList.Count > 0) container["env"] = envList;
    if (spec.Command is { Length: > 0 })
    {
      container["command"] = new JsonArray(JsonValue.Create(spec.Command[0]));
      container["args"] = new JsonArray(spec.Command[1..].Select(a => (JsonNode?)JsonValue.Create(a)).ToArray());
    }
    container["resources"] = new JsonObject
    {
      ["limits"] = limits,
      ["cpuIdle"] = !gpu,
      ["startupCpuBoost"] = true
    };
    container["startupProbe"] = new JsonObject
    {
      ["httpGet"] = new JsonObject
      {
        ["path"] = spec.HealthPath,
        ["port"] = ModelHostingSupport.JsonNumber(spec.Port)
      },
      ["periodSeconds"] = 10,
      ["timeoutSeconds"] = 5,
      ["failureThreshold"] = 60
    };
    var template = new JsonObject
    {
      ["containers"] = new JsonArray(container),
      ["scaling"] = new JsonObject
      {
        ["minInstanceCount"] = ModelHostingSupport.JsonNumber(spec.Scaling.MinInstances),
        ["maxInstanceCount"] = ModelHostingSupport.JsonNumber(spec.Scaling.MaxInstances)
      }
    };
    if (spec.Scaling.Concurrency is { } conc && conc != 0)
    {
      template["maxInstanceRequestConcurrency"] = ModelHostingSupport.JsonNumber(conc);
    }
    if (gpu)
    {
      template["nodeSelector"] = new JsonObject
      {
        ["accelerator"] = !string.IsNullOrEmpty(spec.Accelerator.Model) ? spec.Accelerator.Model : "nvidia-l4"
      };
      template["gpuZonalRedundancyDisabled"] = true;
    }
    if (!string.IsNullOrEmpty(runtimeServiceAccount))
    {
      template["serviceAccount"] = runtimeServiceAccount;
    }
    return new JsonObject
    {
      ["labels"] = new JsonObject { ["managed-by"] = ManagedLabel },
      ["ingress"] = "INGRESS_TRAFFIC_ALL",
      ["invokerIamDisabled"] = spec.Access == "public",
      ["template"] = template
    };
  }

  public static ModelEndpoint FromRunService(JsonObject service)
  {
    var name = ModelHostingSupport.ReadString(service["name"]) ?? "";
    var cond = service["terminalCondition"] as JsonObject;
    var condState = ModelHostingSupport.ReadString(cond?["state"]);
    var reconciling = ModelHostingSupport.ReadBool(service["reconciling"]) == true;
    var status = "deploying";
    if (condState == "CONDITION_FAILED") status = "failed";
    else if (!reconciling && condState == "CONDITION_SUCCEEDED") status = "ready";

    var template = service["template"] as JsonObject;
    var firstContainer = (template?["containers"] as JsonArray)?.FirstOrDefault() as JsonObject;
    var limits = (firstContainer?["resources"] as JsonObject)?["limits"] as JsonObject;
    var accel = ModelHostingSupport.ReadString((template?["nodeSelector"] as JsonObject)?["accelerator"]);
    var hasGpu = !string.IsNullOrEmpty(ModelHostingSupport.ReadString(limits?["nvidia.com/gpu"])) && !string.IsNullOrEmpty(accel);

    var parts = name.Split('/');
    var shortName = parts.Length > 0 ? parts[^1] : name;
    var region = parts.Length > 3 ? parts[3] : "";
    var scalingObj = template?["scaling"] as JsonObject;
    var concurrency = ModelHostingSupport.ReadNumber(template?["maxInstanceRequestConcurrency"]);
    var createdAt = ModelHostingSupport.ReadString(service["createTime"]);
    var condMessage = ModelHostingSupport.ReadString(cond?["message"]);

    return new ModelEndpoint(
      Id: name,
      Name: shortName,
      Provider: "cloud-run",
      Url: ModelHostingSupport.ReadString(service["uri"]) ?? "",
      Status: status,
      Region: region,
      Accelerator: hasGpu ? new ModelAccelerator("gpu", 24, accel) : new ModelAccelerator("cpu"),
      Scaling: new ModelEndpointScaling(
        ModelHostingSupport.ReadNumber(scalingObj?["minInstanceCount"]) ?? 0,
        ModelHostingSupport.ReadNumber(scalingObj?["maxInstanceCount"]) ?? 1,
        0,
        concurrency is { } c && c != 0 ? c : null),
      CreatedAt: string.IsNullOrEmpty(createdAt) ? null : createdAt,
      Error: status == "failed" && !string.IsNullOrEmpty(condMessage)
        ? "Cloud Run reported a failed deployment."
        : null);
  }

  private string Project()
  {
    var p = config.ProjectId ?? env("GOOGLE_CLOUD_PROJECT");
    if (string.IsNullOrEmpty(p))
    {
      throw ModelHostingSupport.ConfigNotConfigured(secrets, PackageName, "GOOGLE_CLOUD_PROJECT", "Cloud Run model hosting");
    }
    return p;
  }

  private string ResolveRegion(string region) =>
    region == "us" ? config.UsRegion ?? "us-central1"
    : region == "eu" ? config.EuRegion ?? "europe-west4"
    : region;

  public async Task<ModelEndpoint> DeployAsync(ModelDeploySpec spec, ModelDeployOptions? options = null, CancellationToken cancel = default)
  {
    ModelHostingSupport.AssertDeployable(spec, Capabilities, Name);
    var region = ResolveRegion(spec.Region);
    if (spec.Accelerator.Kind == "gpu" && !CloudRunGpuRegions.Contains(region))
    {
      throw new InvalidOperationException(
        $"model-hosting (cloud-run): region {region} has no L4 GPUs — use one of {string.Join(", ", CloudRunGpuRegions)}");
    }
    var parent = $"projects/{Project()}/locations/{region}";
    var name = $"{parent}/services/{spec.Name}";
    var body = ToRunService(spec, config.RuntimeServiceAccount);
    var existing = await api.GetServiceAsync(name, cancel);
    if (existing is not null)
    {
      options?.Log?.Invoke($"cloud-run: updating {name}");
      await api.UpdateServiceAsync(name, body, cancel);
    }
    else
    {
      options?.Log?.Invoke($"cloud-run: creating {name}");
      await api.CreateServiceAsync(parent, spec.Name, body, cancel);
    }
    return await WaitReadyAsync(name, spec, options, cancel);
  }

  private async Task<ModelEndpoint> WaitReadyAsync(string name, ModelDeploySpec spec, ModelDeployOptions? options, CancellationToken cancel)
  {
    var timeoutMs = options?.TimeoutMs ?? DefaultTimeoutMs;
    var deadline = clock.GetUtcNow().ToUnixTimeMilliseconds() + timeoutMs;
    var interval = Math.Max(0, config.PollIntervalMs ?? 5000);
    ModelEndpoint? last = null;
    while (clock.GetUtcNow().ToUnixTimeMilliseconds() < deadline)
    {
      var service = await api.GetServiceAsync(name, cancel);
      if (service is not null)
      {
        last = FromRunService(service) with { Accelerator = spec.Accelerator };
        if (last.Status != "deploying")
        {
          options?.Log?.Invoke($"cloud-run: {last.Status}");
          return last;
        }
      }
      var remaining = deadline - clock.GetUtcNow().ToUnixTimeMilliseconds();
      var delay = (int)Math.Max(0, Math.Min(interval, remaining));
      if (delay > 0) await Task.Delay(delay, cancel);
    }
    var fallback = last ?? FromRunService(new JsonObject { ["name"] = name });
    var seconds = Math.Round(timeoutMs / 1000.0, MidpointRounding.AwayFromZero).ToString(CultureInfo.InvariantCulture);
    return fallback with { Status = "failed", Error = $"not ready after {seconds} s" };
  }

  public async Task<ModelEndpoint?> GetAsync(string id, CancellationToken cancel = default)
  {
    var service = await api.GetServiceAsync(id, cancel);
    return service is not null ? FromRunService(service) : null;
  }

  public async Task<ModelEndpoint[]> ListAsync(CancellationToken cancel = default)
  {
    var regions = new[] { ResolveRegion("us"), ResolveRegion("eu") }.Distinct(StringComparer.Ordinal).ToArray();
    var output = new List<ModelEndpoint>();
    foreach (var region in regions)
    {
      var services = await api.ListServicesAsync($"projects/{Project()}/locations/{region}", cancel);
      foreach (var s in services)
      {
        if (ModelHostingSupport.ReadString((s["labels"] as JsonObject)?["managed-by"]) == ManagedLabel)
        {
          output.Add(FromRunService(s));
        }
      }
    }
    return [.. output];
  }

  public async Task<ModelEndpoint> ScaleAsync(string id, ModelEndpointScaling scaling, CancellationToken cancel = default)
  {
    var service = await api.GetServiceAsync(id, cancel);
    if (service is null) throw new InvalidOperationException($"model-hosting (cloud-run): no endpoint {id}");
    var updated = (JsonObject)service.DeepClone();
    var template = (updated["template"] as JsonObject)?.DeepClone() as JsonObject ?? new JsonObject();
    template["scaling"] = new JsonObject
    {
      ["minInstanceCount"] = ModelHostingSupport.JsonNumber(scaling.MinInstances),
      ["maxInstanceCount"] = ModelHostingSupport.JsonNumber(scaling.MaxInstances)
    };
    if (scaling.Concurrency is { } conc && conc != 0)
    {
      template["maxInstanceRequestConcurrency"] = ModelHostingSupport.JsonNumber(conc);
    }
    updated["template"] = template;
    await api.UpdateServiceAsync(id, updated, cancel);
    return await GetAsync(id, cancel) ?? FromRunService(updated);
  }

  public Task RemoveAsync(string id, CancellationToken cancel = default) =>
    api.DeleteServiceAsync(id, cancel);

  public async Task<Dictionary<string, string>> AuthHeadersAsync(string id, CancellationToken cancel = default)
  {
    var service = await api.GetServiceAsync(id, cancel);
    var uri = ModelHostingSupport.ReadString(service?["uri"]);
    if (string.IsNullOrEmpty(uri)) throw new InvalidOperationException($"model-hosting (cloud-run): no endpoint {id}");
    if (ModelHostingSupport.ReadBool(service!["invokerIamDisabled"]) == true) return [];
    return new Dictionary<string, string> { ["authorization"] = $"Bearer {await tokens.IdTokenAsync(uri, cancel)}" };
  }
}

// ============================================================================
// 2. Docker (@molecule/api-model-hosting-docker)
// ============================================================================

public sealed record DockerResponse(int Status, string Body);

public delegate Task<DockerResponse> DockerTransport(string method, string path, JsonNode? body = null, CancellationToken cancel = default);

public sealed record DockerModelHostingConfig(
  string? SocketPath = null,
  string? ApiVersion = null,
  string? PublicHost = null,
  string? BindAddress = null,
  int? Gpus = null,
  bool GpusAll = false,
  DockerTransport? Transport = null,
  int? PollIntervalMs = null);

public sealed class DockerApiException(string message, int status) : Exception(message)
{
  public int Status { get; } = status;
}

public sealed class DockerModelHostingProvider : IModelHostingProvider
{
  public const string PackageName = "@molecule/api-model-hosting-docker";
  public const string ManagedLabel = "molecule-model-hosting";
  public const string ContainerPrefix = "molecule-model-";
  private const int DefaultTimeoutMs = 15 * 60_000;

  public static readonly ModelProviderCapabilities DockerCapabilities = new(
    Accelerators: ["cpu", "nvidia"],
    Regions: ["local", "us", "eu"],
    ScaleToZero: false,
    IdleTimeoutRange: [0, 86_400],
    PlatformAuth: false,
    ColdStartHint: "no cold start while running; image pull + model load on deploy");

  private readonly DockerModelHostingConfig config;
  private readonly DockerTransport transport;
  private readonly HttpClient healthHttp;
  private readonly Func<string, string?> env;
  private readonly TimeProvider clock;

  public string Name => "docker";
  public ModelProviderCapabilities Capabilities => DockerCapabilities;

  public DockerModelHostingProvider(
    HttpClient healthHttp,
    DockerModelHostingConfig? config = null,
    IConfiguration? configuration = null,
    TimeProvider? clock = null,
    Func<string, string?>? env = null)
  {
    this.healthHttp = healthHttp;
    this.config = config ?? new DockerModelHostingConfig();
    this.env = ModelHostingSupport.EnvLookup(configuration, env);
    this.clock = clock ?? TimeProvider.System;
    transport = this.config.Transport ?? SocketTransport(
      this.config.SocketPath ?? this.env("DOCKER_SOCKET") ?? "/var/run/docker.sock",
      this.config.ApiVersion ?? "v1.47");
  }

  public static DockerTransport SocketTransport(string socketPath, string apiVersion)
  {
    var handler = new SocketsHttpHandler
    {
      AllowAutoRedirect = false,
      UseCookies = false,
      ConnectCallback = async (_, ct) =>
      {
        var socket = new Socket(AddressFamily.Unix, SocketType.Stream, ProtocolType.Unspecified);
        try
        {
          await socket.ConnectAsync(new UnixDomainSocketEndPoint(socketPath), ct);
          return new NetworkStream(socket, ownsSocket: true);
        }
        catch
        {
          socket.Dispose();
          throw;
        }
      }
    };
    var client = new HttpClient(handler);
    return async (method, path, body, cancel) =>
    {
      using var req = new HttpRequestMessage(new HttpMethod(method), $"http://docker/{apiVersion}{path}");
      req.Headers.Host = "docker";
      if (body is not null)
      {
        var payload = Encoding.UTF8.GetBytes(body.ToJsonString(WireFormat.Compact));
        req.Content = new ByteArrayContent(payload);
        req.Content.Headers.ContentType = new MediaTypeHeaderValue("application/json");
      }
      using var res = await client.SendAsync(req, cancel);
      var text = await res.Content.ReadAsStringAsync(cancel);
      return new DockerResponse((int)res.StatusCode, text);
    };
  }

  public static async Task<JsonNode?> DockerCallAsync(
    DockerTransport transport,
    string method,
    string path,
    JsonNode? body = null,
    bool rawText = false,
    CancellationToken cancel = default)
  {
    var res = await transport(method, path, body, cancel);
    if (res.Status == 404) return null;
    if (res.Status >= 400)
    {
      var message = res.Body.Length > 300 ? res.Body[..300] : res.Body;
      try
      {
        if (JsonNode.Parse(res.Body) is JsonObject obj && ModelHostingSupport.ReadString(obj["message"]) is { } msg)
        {
          message = msg;
        }
      }
      catch (JsonException)
      {
        // Keep raw body text when not JSON.
      }
      throw new DockerApiException($"Docker {method} {path} failed ({res.Status}): {message}", res.Status);
    }
    if (string.IsNullOrEmpty(res.Body)) return null;
    if (rawText) return JsonValue.Create(res.Body);
    try
    {
      return JsonNode.Parse(res.Body);
    }
    catch (JsonException)
    {
      return JsonValue.Create(res.Body);
    }
  }

  public static (string FromImage, string Tag) SplitImage(string image)
  {
    if (image.Contains('@', StringComparison.Ordinal)) return (image, "");
    var slash = image.LastIndexOf('/');
    var colon = image.LastIndexOf(':');
    return colon > slash
      ? (image[..colon], image[(colon + 1)..])
      : (image, "latest");
  }

  public static JsonObject ToCreateBody(ModelDeploySpec spec, string bindAddress, int gpus)
  {
    var port = $"{ModelHostingSupport.FormatNum(spec.Port)}/tcp";
    var envArr = new JsonArray();
    foreach (var (k, v) in ModelHostingSupport.MergeEnv(spec.Env, spec.SecretEnv))
    {
      envArr.Add($"{k}={v}");
    }
    var body = new JsonObject
    {
      ["Image"] = spec.Image,
      ["Env"] = envArr
    };
    if (spec.Command is { Length: > 0 })
    {
      body["Cmd"] = new JsonArray(spec.Command.Select(c => (JsonNode?)JsonValue.Create(c)).ToArray());
    }
    body["ExposedPorts"] = new JsonObject { [port] = new JsonObject() };
    body["Labels"] = new JsonObject
    {
      ["managed-by"] = ManagedLabel,
      ["molecule.model-hosting.name"] = spec.Name,
      ["molecule.model-hosting.health-path"] = spec.HealthPath,
      ["molecule.model-hosting.port"] = ModelHostingSupport.FormatNum(spec.Port)
    };
    var hostConfig = new JsonObject
    {
      ["PortBindings"] = new JsonObject
      {
        [port] = new JsonArray(new JsonObject { ["HostIp"] = bindAddress, ["HostPort"] = "" })
      },
      ["RestartPolicy"] = new JsonObject { ["Name"] = "unless-stopped" }
    };
    if (spec.Cpu is { } cpu && cpu != 0)
    {
      hostConfig["NanoCpus"] = (long)Math.Round(cpu * 1e9, MidpointRounding.AwayFromZero);
    }
    if (spec.MemoryMb is { } mem && mem != 0)
    {
      hostConfig["Memory"] = ModelHostingSupport.JsonNumber(mem * 1024 * 1024);
    }
    if (spec.Accelerator.Kind == "gpu")
    {
      hostConfig["DeviceRequests"] = new JsonArray(new JsonObject
      {
        ["Driver"] = "nvidia",
        ["Count"] = gpus,
        ["Capabilities"] = new JsonArray(new JsonArray(JsonValue.Create("gpu")))
      });
    }
    body["HostConfig"] = hostConfig;
    return body;
  }

  private string Host() => config.PublicHost ?? env("MODEL_HOST_PUBLIC_HOST") ?? "localhost";

  private ModelEndpoint ToEndpoint(JsonObject c, ModelDeploySpec? spec = null)
  {
    var labels = (c["Config"] as JsonObject)?["Labels"] as JsonObject;
    double port;
    if (spec is not null)
    {
      port = spec.Port;
    }
    else if (double.TryParse(ModelHostingSupport.ReadString(labels?["molecule.model-hosting.port"]), CultureInfo.InvariantCulture, out var parsedPort))
    {
      port = parsedPort;
    }
    else
    {
      port = double.NaN;
    }
    var portKey = double.IsNaN(port) ? "NaN/tcp" : $"{ModelHostingSupport.FormatNum(port)}/tcp";
    string? hostPort = null;
    if (((c["NetworkSettings"] as JsonObject)?["Ports"] as JsonObject)?[portKey] is JsonArray bindings)
    {
      foreach (var item in bindings)
      {
        var hp = ModelHostingSupport.ReadString((item as JsonObject)?["HostPort"]);
        if (!string.IsNullOrEmpty(hp))
        {
          hostPort = hp;
          break;
        }
      }
    }
    var state = c["State"] as JsonObject;
    var s = ModelHostingSupport.ReadString(state?["Status"]);
    var stateError = ModelHostingSupport.ReadString(state?["Error"]);
    var status = s == "running" ? "ready"
      : s == "exited" && string.IsNullOrEmpty(stateError) ? "scaled-to-zero"
      : s is "created" or "restarting" ? "deploying"
      : "failed";
    var gpu = ((c["HostConfig"] as JsonObject)?["DeviceRequests"] as JsonArray)?.Count > 0;
    var rawName = ModelHostingSupport.ReadString(c["Name"]) ?? "";
    var strippedName = rawName.StartsWith('/') ? rawName[1..] : rawName;
    var id = !string.IsNullOrEmpty(strippedName) ? strippedName : (ModelHostingSupport.ReadString(c["Id"]) ?? "");
    var createdAt = ModelHostingSupport.ReadString(c["Created"]);

    return new ModelEndpoint(
      Id: id,
      Name: ModelHostingSupport.ReadString(labels?["molecule.model-hosting.name"]) ?? spec?.Name ?? "",
      Provider: "docker",
      Url: !string.IsNullOrEmpty(hostPort) ? $"http://{Host()}:{hostPort}" : "",
      Status: status,
      Region: spec?.Region ?? "local",
      Accelerator: spec?.Accelerator ?? (gpu ? new ModelAccelerator("gpu", 1) : new ModelAccelerator("cpu")),
      Scaling: spec?.Scaling ?? new ModelEndpointScaling(status == "ready" ? 1 : 0, 1, 0),
      CreatedAt: string.IsNullOrEmpty(createdAt) ? null : createdAt,
      Error: status == "failed" && !string.IsNullOrEmpty(stateError) ? stateError : null);
  }

  public async Task<ModelEndpoint> DeployAsync(ModelDeploySpec spec, ModelDeployOptions? options = null, CancellationToken cancel = default)
  {
    ModelHostingSupport.AssertDeployable(spec, Capabilities, Name);
    var name = $"{ContainerPrefix}{spec.Name}";
    var (fromImage, tag) = SplitImage(spec.Image);
    options?.Log?.Invoke($"docker: pulling {spec.Image}");
    var pullPath = $"/images/create?fromImage={WireFormat.Encode(fromImage)}" +
      (string.IsNullOrEmpty(tag) ? "" : $"&tag={WireFormat.Encode(tag)}");
    var pulledNode = await DockerCallAsync(transport, "POST", pullPath, null, rawText: true, cancel);
    var pulled = ModelHostingSupport.ReadString(pulledNode) ?? "";
    string? pullError = null;
    foreach (var line in pulled.Split('\n'))
    {
      try
      {
        if (JsonNode.Parse(line) is JsonObject obj && ModelHostingSupport.ReadString(obj["error"]) is { Length: > 0 } err)
        {
          pullError = err;
          break;
        }
      }
      catch (JsonException)
      {
        // Partial or non-JSON progress line.
      }
    }
    if (!string.IsNullOrEmpty(pullError))
    {
      throw new DockerApiException($"Docker pull of {spec.Image} failed: {pullError}", 500);
    }
    await DockerCallAsync(transport, "DELETE", $"/containers/{name}?force=true", cancel: cancel);
    var gpus = config.GpusAll ? -1 : (config.Gpus ?? 1);
    await DockerCallAsync(
      transport,
      "POST",
      $"/containers/create?name={WireFormat.Encode(name)}",
      ToCreateBody(spec, config.BindAddress ?? "127.0.0.1", gpus),
      cancel: cancel);
    await DockerCallAsync(transport, "POST", $"/containers/{name}/start", cancel: cancel);
    options?.Log?.Invoke($"docker: started {name}");
    var deadline = clock.GetUtcNow().ToUnixTimeMilliseconds() + (options?.TimeoutMs ?? DefaultTimeoutMs);
    var interval = config.PollIntervalMs ?? 2000;
    while (true)
    {
      var c = await DockerCallAsync(transport, "GET", $"/containers/{name}/json", cancel: cancel) as JsonObject;
      var ep = c is not null ? ToEndpoint(c, spec) : null;
      if (ep is null || ep.Status == "failed")
      {
        return ep ?? (ToEndpoint(new JsonObject { ["Id"] = name, ["Name"] = name }, spec) with
        {
          Status = "failed",
          Error = "container vanished"
        });
      }
      if (!string.IsNullOrEmpty(ep.Url))
      {
        var ok = false;
        try
        {
          using var res = await healthHttp.GetAsync($"{ep.Url}{spec.HealthPath}", cancel);
          ok = res.IsSuccessStatusCode;
        }
        catch (Exception)
        {
          ok = false;
        }
        if (ok) return ep;
      }
      if (clock.GetUtcNow().ToUnixTimeMilliseconds() >= deadline)
      {
        return ep with { Status = "failed", Error = "not healthy before the timeout" };
      }
      if (interval > 0) await Task.Delay(interval, cancel);
    }
  }

  public async Task<ModelEndpoint?> GetAsync(string id, CancellationToken cancel = default)
  {
    var c = await DockerCallAsync(transport, "GET", $"/containers/{id}/json", cancel: cancel) as JsonObject;
    return c is not null ? ToEndpoint(c) : null;
  }

  public async Task<ModelEndpoint[]> ListAsync(CancellationToken cancel = default)
  {
    var filters = WireFormat.Encode($"{{\"label\":[\"managed-by={ManagedLabel}\"]}}");
    var rows = await DockerCallAsync(transport, "GET", $"/containers/json?all=true&filters={filters}", cancel: cancel) as JsonArray;
    if (rows is null) return [];
    var output = new List<ModelEndpoint>();
    foreach (var row in rows)
    {
      var raw = ModelHostingSupport.ReadString(((row as JsonObject)?["Names"] as JsonArray)?.FirstOrDefault());
      if (string.IsNullOrEmpty(raw)) continue;
      var name = raw.StartsWith('/') ? raw[1..] : raw;
      if (string.IsNullOrEmpty(name)) continue;
      var ep = await GetAsync(name, cancel);
      if (ep is not null) output.Add(ep);
    }
    return [.. output];
  }

  public async Task<ModelEndpoint> ScaleAsync(string id, ModelEndpointScaling scaling, CancellationToken cancel = default)
  {
    var action = scaling.MinInstances > 0 ? "start" : "stop";
    await DockerCallAsync(transport, "POST", $"/containers/{id}/{action}", cancel: cancel);
    var ep = await GetAsync(id, cancel);
    if (ep is null) throw new InvalidOperationException($"model-hosting (docker): no endpoint {id}");
    return ep;
  }

  public async Task RemoveAsync(string id, CancellationToken cancel = default)
  {
    await DockerCallAsync(transport, "DELETE", $"/containers/{id}?force=true", cancel: cancel);
  }

  public Task<Dictionary<string, string>> AuthHeadersAsync(string id, CancellationToken cancel = default) =>
    Task.FromResult(new Dictionary<string, string>());
}

// ============================================================================
// 3. Koyeb (@molecule/api-model-hosting-koyeb)
// ============================================================================

public sealed record KoyebConfig(
  string? ApiToken = null,
  string? UsRegion = null,
  string? EuRegion = null,
  string? CpuInstanceType = null,
  string? ApiBaseUrl = null,
  int? PollIntervalMs = null);

public sealed class KoyebApiException(string message, int status, string? code = null) : Exception(message)
{
  public int Status { get; } = status;
  public string? Code { get; } = code;
}

public sealed class KoyebClient(
  HttpClient http,
  Func<string> tokenProvider,
  string baseUrl = KoyebModelHostingProvider.KoyebApi)
{
  private static readonly Regex ErrorCodePattern = new(@"^[a-zA-Z0-9_]{1,50}\z", RegexOptions.CultureInvariant);

  private async Task<JsonObject?> CallAsync(string method, string path, JsonObject? body = null, CancellationToken cancel = default)
  {
    using var req = ModelHostingSupport.BuildJsonRequest(method, $"{baseUrl}{path}", $"Bearer {tokenProvider()}", body);
    using var res = await http.SendAsync(req, cancel);
    var status = (int)res.StatusCode;
    if (status == 404) return null;
    JsonNode? parsed = null;
    try
    {
      var text = await res.Content.ReadAsStringAsync(cancel);
      if (!string.IsNullOrEmpty(text)) parsed = JsonNode.Parse(text);
    }
    catch (JsonException)
    {
      parsed = null;
    }
    var json = parsed as JsonObject ?? new JsonObject();
    if (!res.IsSuccessStatusCode)
    {
      var rawCode = ModelHostingSupport.ReadString(json["code"]);
      var code = !string.IsNullOrEmpty(rawCode) && ErrorCodePattern.IsMatch(rawCode) ? rawCode : null;
      throw new KoyebApiException($"Koyeb {method} failed ({status})", status, code);
    }
    return json;
  }

  public async Task<JsonObject?> FindAppAsync(string name, CancellationToken cancel = default)
  {
    var res = await CallAsync("GET", $"/v1/apps?name={WireFormat.Encode(name)}", cancel: cancel);
    if (res?["apps"] is not JsonArray apps) return null;
    return apps.OfType<JsonObject>().FirstOrDefault(a => ModelHostingSupport.ReadString(a["name"]) == name);
  }

  public async Task<JsonObject?> GetAppAsync(string id, CancellationToken cancel = default) =>
    (await CallAsync("GET", $"/v1/apps/{id}", cancel: cancel))?["app"] as JsonObject;

  public async Task<JsonObject> CreateAppAsync(string name, CancellationToken cancel = default)
  {
    var res = await CallAsync("POST", "/v1/apps", new JsonObject { ["name"] = name }, cancel);
    return (JsonObject)res!["app"]!;
  }

  public async Task DeleteAppAsync(string id, CancellationToken cancel = default)
  {
    await CallAsync("DELETE", $"/v1/apps/{id}", cancel: cancel);
  }

  public async Task<JsonObject?> FindServiceAsync(string appId, string name, CancellationToken cancel = default)
  {
    var res = await CallAsync("GET", $"/v1/services?app_id={WireFormat.Encode(appId)}&name={WireFormat.Encode(name)}", cancel: cancel);
    if (res?["services"] is not JsonArray services) return null;
    return services.OfType<JsonObject>().FirstOrDefault(s => ModelHostingSupport.ReadString(s["name"]) == name);
  }

  public async Task<JsonObject[]> ListServicesAsync(CancellationToken cancel = default)
  {
    var output = new List<JsonObject>();
    for (var offset = 0; ; offset += 100)
    {
      var res = await CallAsync("GET", $"/v1/services?limit=100&offset={offset}", cancel: cancel);
      var page = (res?["services"] as JsonArray)?.OfType<JsonObject>().ToArray() ?? [];
      output.AddRange(page);
      if (ModelHostingSupport.ReadBool(res?["has_next"]) != true || page.Length == 0)
      {
        return [.. output];
      }
    }
  }

  public async Task<JsonObject?> GetServiceAsync(string id, CancellationToken cancel = default) =>
    (await CallAsync("GET", $"/v1/services/{id}", cancel: cancel))?["service"] as JsonObject;

  public async Task<JsonObject> CreateServiceAsync(string appId, JsonObject definition, CancellationToken cancel = default)
  {
    var res = await CallAsync("POST", "/v1/services", new JsonObject
    {
      ["app_id"] = appId,
      ["definition"] = definition.DeepClone()
    }, cancel);
    return (JsonObject)res!["service"]!;
  }

  public async Task<JsonObject?> GetDefinitionAsync(string id, CancellationToken cancel = default) =>
    ((await CallAsync("GET", $"/v1/deployments/{id}", cancel: cancel))?["deployment"] as JsonObject)?["definition"] as JsonObject;

  public async Task<JsonObject> UpdateServiceAsync(string id, JsonObject definition, CancellationToken cancel = default)
  {
    var res = await CallAsync("PUT", $"/v1/services/{id}", new JsonObject
    {
      ["definition"] = definition.DeepClone()
    }, cancel);
    return (JsonObject)res!["service"]!;
  }
}

public sealed class KoyebModelHostingProvider : IModelHostingProvider
{
  public const string PackageName = "@molecule/api-model-hosting-koyeb";
  public const string KoyebApi = "https://app.koyeb.com";
  private const int DefaultTimeoutMs = 15 * 60_000;

  public static readonly (string Id, int VramGb)[] KoyebGpus =
  [
    ("gpu-nvidia-l4", 24),
    ("gpu-nvidia-a100", 80),
    ("gpu-nvidia-h100", 80),
    ("gpu-nvidia-h200", 141)
  ];

  public static readonly ModelProviderCapabilities KoyebCapabilities = new(
    Accelerators: ["cpu", .. KoyebGpus.Select(g => g.Id)],
    Regions: ["us", "eu", "was", "fra", "par", "sin", "tyo", "aws-us-east-1"],
    ScaleToZero: true,
    IdleTimeoutRange: [300, 43_200],
    PlatformAuth: false,
    ColdStartHint: "deep sleep \"typically takes 1 to 5 seconds\" to wake, plus the model load");

  private readonly KoyebConfig config;
  private readonly Func<string, string?> env;
  private readonly Secrets? secrets;
  private readonly TimeProvider clock;
  private readonly KoyebClient api;

  public string Name => "koyeb";
  public ModelProviderCapabilities Capabilities => KoyebCapabilities;

  public KoyebModelHostingProvider(
    HttpClient http,
    KoyebConfig? config = null,
    IConfiguration? configuration = null,
    Secrets? secrets = null,
    TimeProvider? clock = null,
    Func<string, string?>? env = null)
  {
    this.config = config ?? new KoyebConfig();
    this.env = ModelHostingSupport.EnvLookup(configuration, env);
    this.secrets = secrets;
    this.clock = clock ?? TimeProvider.System;
    api = new KoyebClient(
      http,
      () =>
      {
        var token = this.config.ApiToken ?? this.env("KOYEB_API_TOKEN");
        if (string.IsNullOrEmpty(token))
        {
          throw ModelHostingSupport.ConfigNotConfigured(this.secrets, PackageName, "KOYEB_API_TOKEN", "Koyeb model hosting");
        }
        return token;
      },
      this.config.ApiBaseUrl ?? KoyebApi);
  }

  public static string InstanceTypeFor(ModelDeploySpec spec, string cpuType)
  {
    var a = spec.Accelerator;
    if (a.Kind == "cpu") return cpuType;
    if (!string.IsNullOrEmpty(a.Model)) return a.Model;
    var minVram = a.MinVramGb ?? 0;
    foreach (var g in KoyebGpus)
    {
      if (g.VramGb >= minVram) return g.Id;
    }
    throw new InvalidOperationException($"model-hosting (koyeb): no GPU with ≥ {ModelHostingSupport.FormatNum(minVram)} GB");
  }

  public static JsonObject ToDefinition(ModelDeploySpec spec, string region, string cpuType)
  {
    var targets = new JsonArray();
    if (spec.Scaling.MinInstances == 0)
    {
      targets.Add(new JsonObject
      {
        ["sleep_idle_delay"] = new JsonObject
        {
          ["value"] = ModelHostingSupport.JsonNumber(spec.Scaling.IdleTimeoutSeconds)
        }
      });
    }
    if (spec.Scaling.Concurrency is { } conc && conc != 0)
    {
      targets.Add(new JsonObject
      {
        ["concurrent_requests"] = new JsonObject
        {
          ["value"] = ModelHostingSupport.JsonNumber(conc)
        }
      });
    }
    var docker = new JsonObject { ["image"] = spec.Image };
    if (spec.Command is { Length: > 0 })
    {
      docker["entrypoint"] = new JsonArray(JsonValue.Create(spec.Command[0]));
      docker["args"] = new JsonArray(spec.Command[1..].Select(a => (JsonNode?)JsonValue.Create(a)).ToArray());
    }
    var envArr = new JsonArray();
    foreach (var (k, v) in ModelHostingSupport.MergeEnv(spec.Env, spec.SecretEnv))
    {
      envArr.Add(new JsonObject { ["key"] = k, ["value"] = v });
    }
    var scalingObj = new JsonObject
    {
      ["min"] = ModelHostingSupport.JsonNumber(spec.Scaling.MinInstances),
      ["max"] = ModelHostingSupport.JsonNumber(spec.Scaling.MaxInstances)
    };
    if (targets.Count > 0) scalingObj["targets"] = targets;
    return new JsonObject
    {
      ["name"] = spec.Name,
      ["type"] = "WEB",
      ["docker"] = docker,
      ["env"] = envArr,
      ["ports"] = new JsonArray(new JsonObject { ["port"] = ModelHostingSupport.JsonNumber(spec.Port), ["protocol"] = "http" }),
      ["routes"] = new JsonArray(new JsonObject { ["port"] = ModelHostingSupport.JsonNumber(spec.Port), ["path"] = "/" }),
      ["regions"] = new JsonArray(JsonValue.Create(region)),
      ["instance_types"] = new JsonArray(new JsonObject { ["type"] = InstanceTypeFor(spec, cpuType) }),
      ["scalings"] = new JsonArray(scalingObj),
      ["health_checks"] = new JsonArray(new JsonObject
      {
        ["grace_period"] = 300,
        ["http"] = new JsonObject
        {
          ["port"] = ModelHostingSupport.JsonNumber(spec.Port),
          ["path"] = spec.HealthPath
        }
      })
    };
  }

  public static string StatusOf(string? status) =>
    status switch
    {
      "HEALTHY" => "ready",
      "PAUSED" => "scaled-to-zero",
      "UNHEALTHY" => "failed",
      "DELETING" or "DELETED" => "removed",
      _ => "deploying"
    };

  private string ResolveRegion(string region) =>
    region == "us" ? config.UsRegion ?? "was"
    : region == "eu" ? config.EuRegion ?? "fra"
    : region;

  private async Task<ModelEndpoint> ToEndpointAsync(
    JsonObject service,
    string region,
    ModelAccelerator? specAccel = null,
    ModelEndpointScaling? specScaling = null,
    JsonObject? knownApp = null,
    CancellationToken cancel = default)
  {
    var appId = ModelHostingSupport.ReadString(service["app_id"]) ?? "";
    var app = knownApp ?? await api.GetAppAsync(appId, cancel);
    string? domain = null;
    if (app?["domains"] is JsonArray domains)
    {
      foreach (var item in domains)
      {
        var d = ModelHostingSupport.ReadString((item as JsonObject)?["name"]);
        if (!string.IsNullOrEmpty(d))
        {
          domain = d;
          break;
        }
      }
    }
    var accelerator = specAccel;
    var scaling = specScaling;
    if (accelerator is null || scaling is null)
    {
      var latestId = ModelHostingSupport.ReadString(service["latest_deployment_id"]);
      var def = !string.IsNullOrEmpty(latestId) ? await api.GetDefinitionAsync(latestId, cancel) : null;
      var instType = ModelHostingSupport.ReadString(((def?["instance_types"] as JsonArray)?.FirstOrDefault() as JsonObject)?["type"]) ?? "";
      var gpuIdx = Array.FindIndex(KoyebGpus, g => g.Id == instType);
      accelerator ??= gpuIdx >= 0
        ? new ModelAccelerator("gpu", KoyebGpus[gpuIdx].VramGb, KoyebGpus[gpuIdx].Id)
        : new ModelAccelerator("cpu");
      var s = (def?["scalings"] as JsonArray)?.FirstOrDefault() as JsonObject;
      double? sleepDelay = null;
      if (s?["targets"] is JsonArray targetArr)
      {
        foreach (var t in targetArr)
        {
          if ((t as JsonObject)?["sleep_idle_delay"] is JsonObject sleepObj)
          {
            sleepDelay = ModelHostingSupport.ReadNumber(sleepObj["value"]);
            break;
          }
        }
      }
      scaling ??= new ModelEndpointScaling(
        ModelHostingSupport.ReadNumber(s?["min"]) ?? 0,
        ModelHostingSupport.ReadNumber(s?["max"]) ?? 1,
        sleepDelay ?? 300);
      region = ModelHostingSupport.ReadString((def?["regions"] as JsonArray)?.FirstOrDefault()) ?? region;
    }
    var status = StatusOf(ModelHostingSupport.ReadString(service["status"]));
    var createdAt = ModelHostingSupport.ReadString(service["created_at"]);
    var hasMessages = (service["messages"] as JsonArray)?.Count > 0;
    return new ModelEndpoint(
      Id: ModelHostingSupport.ReadString(service["id"]) ?? "",
      Name: ModelHostingSupport.ReadString(service["name"]) ?? "",
      Provider: "koyeb",
      Url: !string.IsNullOrEmpty(domain) ? $"https://{domain}" : "",
      Status: status,
      Region: region,
      Accelerator: accelerator,
      Scaling: scaling,
      CreatedAt: string.IsNullOrEmpty(createdAt) ? null : createdAt,
      Error: status == "failed" && hasMessages ? "Koyeb reported an unhealthy model service." : null);
  }

  public async Task<ModelEndpoint> DeployAsync(ModelDeploySpec spec, ModelDeployOptions? options = null, CancellationToken cancel = default)
  {
    ModelHostingSupport.AssertDeployable(spec, Capabilities, Name);
    var region = ResolveRegion(spec.Region);
    var definition = ToDefinition(spec, region, config.CpuInstanceType ?? "large");
    var app = await api.FindAppAsync(spec.Name, cancel) ?? await api.CreateAppAsync(spec.Name, cancel);
    var appId = ModelHostingSupport.ReadString(app["id"]) ?? "";
    var existing = await api.FindServiceAsync(appId, spec.Name, cancel);
    options?.Log?.Invoke($"koyeb: {(existing is not null ? "updating" : "creating")} {spec.Name} in {region}");
    var service = existing is not null
      ? await api.UpdateServiceAsync(ModelHostingSupport.ReadString(existing["id"]) ?? "", definition, cancel)
      : await api.CreateServiceAsync(appId, definition, cancel);
    var serviceId = ModelHostingSupport.ReadString(service["id"]) ?? "";
    var deadline = clock.GetUtcNow().ToUnixTimeMilliseconds() + (options?.TimeoutMs ?? DefaultTimeoutMs);
    var interval = config.PollIntervalMs ?? 5000;
    while (true)
    {
      var current = await api.GetServiceAsync(serviceId, cancel) ?? service;
      var status = StatusOf(ModelHostingSupport.ReadString(current["status"]));
      if (status is "ready" or "failed" || clock.GetUtcNow().ToUnixTimeMilliseconds() >= deadline)
      {
        var ep = await ToEndpointAsync(current, region, spec.Accelerator, spec.Scaling, cancel: cancel);
        options?.Log?.Invoke($"koyeb: {ep.Status}{(string.IsNullOrEmpty(ep.Error) ? "" : $" — {ep.Error}")}");
        if (ep.Status == "deploying")
        {
          return ep with { Status = "failed", Error = "not healthy before the timeout" };
        }
        return ep;
      }
      if (interval > 0) await Task.Delay(interval, cancel);
    }
  }

  public async Task<ModelEndpoint?> GetAsync(string id, CancellationToken cancel = default)
  {
    var service = await api.GetServiceAsync(id, cancel);
    return service is not null ? await ToEndpointAsync(service, "", cancel: cancel) : null;
  }

  public async Task<ModelEndpoint[]> ListAsync(CancellationToken cancel = default)
  {
    var services = await api.ListServicesAsync(cancel);
    var output = new List<ModelEndpoint>();
    foreach (var s in services)
    {
      var appId = ModelHostingSupport.ReadString(s["app_id"]) ?? "";
      var app = await api.GetAppAsync(appId, cancel);
      if (ModelHostingSupport.ReadString(app?["name"]) == ModelHostingSupport.ReadString(s["name"]))
      {
        output.Add(await ToEndpointAsync(s, "", knownApp: app, cancel: cancel));
      }
    }
    return [.. output];
  }

  public async Task<ModelEndpoint> ScaleAsync(string id, ModelEndpointScaling scaling, CancellationToken cancel = default)
  {
    var service = await api.GetServiceAsync(id, cancel);
    var latestId = ModelHostingSupport.ReadString(service?["latest_deployment_id"]);
    var def = !string.IsNullOrEmpty(latestId) ? await api.GetDefinitionAsync(latestId, cancel) : null;
    if (service is null || def is null)
    {
      throw new InvalidOperationException($"model-hosting (koyeb): no endpoint {id}");
    }
    var targets = new JsonArray();
    if (scaling.MinInstances == 0)
    {
      targets.Add(new JsonObject
      {
        ["sleep_idle_delay"] = new JsonObject
        {
          ["value"] = ModelHostingSupport.JsonNumber(scaling.IdleTimeoutSeconds)
        }
      });
    }
    if (scaling.Concurrency is { } conc && conc != 0)
    {
      targets.Add(new JsonObject
      {
        ["concurrent_requests"] = new JsonObject
        {
          ["value"] = ModelHostingSupport.JsonNumber(conc)
        }
      });
    }
    var scalingObj = new JsonObject
    {
      ["min"] = ModelHostingSupport.JsonNumber(scaling.MinInstances),
      ["max"] = ModelHostingSupport.JsonNumber(scaling.MaxInstances)
    };
    if (targets.Count > 0) scalingObj["targets"] = targets;
    var updatedDef = (JsonObject)def.DeepClone();
    updatedDef["scalings"] = new JsonArray(scalingObj);
    var updated = await api.UpdateServiceAsync(id, updatedDef, cancel);
    var region = ModelHostingSupport.ReadString((def["regions"] as JsonArray)?.FirstOrDefault()) ?? "";
    return await ToEndpointAsync(updated, region, cancel: cancel);
  }

  public async Task RemoveAsync(string id, CancellationToken cancel = default)
  {
    var service = await api.GetServiceAsync(id, cancel);
    if (service is not null && ModelHostingSupport.ReadString(service["app_id"]) is { Length: > 0 } appId)
    {
      await api.DeleteAppAsync(appId, cancel);
    }
  }

  public Task<Dictionary<string, string>> AuthHeadersAsync(string id, CancellationToken cancel = default) =>
    Task.FromResult(new Dictionary<string, string>());
}

// ============================================================================
// 4. Modal (@molecule/api-model-hosting-modal)
// ============================================================================

public sealed record ModalRunResult(int? Code, string Stdout, string Stderr);

public sealed record ModalRunOptions(
  Dictionary<string, string> Env,
  string? Cwd = null,
  string? Input = null);

public delegate Task<ModalRunResult> ModalRunner(string bin, string[] args, ModalRunOptions opts, CancellationToken cancel = default);

public sealed record ModalConfig(
  string? TokenId = null,
  string? TokenSecret = null,
  string? Workspace = null,
  string? Environment = null,
  string? EnvironmentSuffix = null,
  string? ProxyTokenId = null,
  string? ProxyTokenSecret = null,
  string? ModalBin = null,
  string? PythonBin = null,
  string? AddPython = null,
  int? StartupTimeoutSeconds = null,
  ModalRunner? Runner = null,
  int? PollIntervalMs = null);

public sealed record ResolvedModalConfig(
  string? TokenId,
  string? TokenSecret,
  string? Workspace,
  string? Environment,
  string? EnvironmentSuffix,
  string? ProxyTokenId,
  string? ProxyTokenSecret,
  string? AddPython,
  string ModalBin,
  string PythonBin,
  int StartupTimeoutSeconds,
  int PollIntervalMs,
  ModalRunner? Runner);

public sealed record ModalAppRow(
  string? AppId = null,
  string? Description = null,
  string? State = null,
  string? CreatedAt = null);

public sealed class ModalClient
{
  private readonly ResolvedModalConfig cfg;
  private readonly ModalRunner run;

  public ModalClient(ModalConfig? config = null, ModalRunner? runner = null, Func<string, string?>? env = null)
  {
    cfg = ModalModelHostingProvider.ResolveModalConfig(config ?? new ModalConfig(), env);
    run = runner ?? cfg.Runner ?? DefaultRunner;
  }

  private static async Task<ModalRunResult> DefaultRunner(string bin, string[] args, ModalRunOptions opts, CancellationToken cancel)
  {
    var psi = new ProcessStartInfo(bin)
    {
      UseShellExecute = false,
      RedirectStandardOutput = true,
      RedirectStandardError = true,
      WorkingDirectory = opts.Cwd ?? ""
    };
    foreach (var arg in args) psi.ArgumentList.Add(arg);
    foreach (var (k, v) in opts.Env) psi.Environment[k] = v;
    using var proc = Process.Start(psi) ?? throw new InvalidOperationException($"Failed to start {bin}");
    using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(cancel);
    timeoutCts.CancelAfter(15 * 60_000);
    var stdoutTask = proc.StandardOutput.ReadToEndAsync(timeoutCts.Token);
    var stderrTask = proc.StandardError.ReadToEndAsync(timeoutCts.Token);
    await proc.WaitForExitAsync(timeoutCts.Token);
    return new ModalRunResult(proc.ExitCode, await stdoutTask, await stderrTask);
  }

  public Dictionary<string, string> CommandEnv()
  {
    var env = new Dictionary<string, string>(StringComparer.Ordinal);
    if (!string.IsNullOrEmpty(cfg.TokenId)) env["MODAL_TOKEN_ID"] = cfg.TokenId;
    if (!string.IsNullOrEmpty(cfg.TokenSecret)) env["MODAL_TOKEN_SECRET"] = cfg.TokenSecret;
    if (!string.IsNullOrEmpty(cfg.Environment)) env["MODAL_ENVIRONMENT"] = cfg.Environment;
    return env;
  }

  public async Task DeployAsync(string dir, string app, IReadOnlyDictionary<string, string>? secrets = null, CancellationToken cancel = default)
  {
    var env = CommandEnv();
    if (secrets is not null)
    {
      foreach (var (k, v) in secrets) env[k] = v;
    }
    var r = await run(cfg.ModalBin, ["deploy", "app.py"], new ModalRunOptions(env, Cwd: dir), cancel);
    if (r.Code != 0)
    {
      throw new InvalidOperationException(
        $"model-hosting (modal): deploy of \"{app}\" failed (exit {(r.Code.HasValue ? r.Code.Value.ToString(CultureInfo.InvariantCulture) : "null")})");
    }
  }

  public async Task<ModalAppRow[]> ListAppsAsync(CancellationToken cancel = default)
  {
    var r = await run(cfg.ModalBin, ["app", "list", "--json"], new ModalRunOptions(CommandEnv()), cancel);
    if (r.Code != 0)
    {
      throw new InvalidOperationException(
        $"model-hosting (modal): app list failed (exit {(r.Code.HasValue ? r.Code.Value.ToString(CultureInfo.InvariantCulture) : "null")})");
    }
    JsonNode? parsed;
    try
    {
      parsed = JsonNode.Parse(r.Stdout);
    }
    catch (JsonException)
    {
      throw new InvalidOperationException("model-hosting (modal): invalid app list");
    }
    if (parsed is not JsonArray arr) return [];
    var rows = new List<ModalAppRow>();
    foreach (var item in arr)
    {
      if (item is not JsonObject obj) continue;
      rows.Add(new ModalAppRow(
        AppId: ModelHostingSupport.ReadString(obj["app_id"]),
        Description: ModelHostingSupport.ReadString(obj["description"]),
        State: ModelHostingSupport.ReadString(obj["state"]),
        CreatedAt: ModelHostingSupport.ReadString(obj["created_at"])));
    }
    return [.. rows];
  }

  public async Task StopAppAsync(string app, CancellationToken cancel = default)
  {
    var r = await run(cfg.ModalBin, ["app", "stop", "--yes", "--", app], new ModalRunOptions(CommandEnv()), cancel);
    if (r.Code != 0 && !Regex.IsMatch(r.Stderr + r.Stdout, "not found|already stopped|no app", RegexOptions.IgnoreCase))
    {
      throw new InvalidOperationException(
        $"model-hosting (modal): stopping \"{app}\" failed (exit {(r.Code.HasValue ? r.Code.Value.ToString(CultureInfo.InvariantCulture) : "null")})");
    }
  }

  public async Task UpdateAutoscalerAsync(string app, string fn, ModelEndpointScaling scaling, CancellationToken cancel = default)
  {
    var expr =
      $"import modal; f = modal.Function.from_name({JsonSerializer.Serialize(app, WireFormat.Compact)}, {JsonSerializer.Serialize(fn, WireFormat.Compact)}); " +
      $"f.update_autoscaler(min_containers={ModelHostingSupport.FormatNum(scaling.MinInstances)}, max_containers={ModelHostingSupport.FormatNum(scaling.MaxInstances)}, scaledown_window={ModelHostingSupport.FormatNum(scaling.IdleTimeoutSeconds)})";
    var r = await run(cfg.PythonBin, ["-c", expr], new ModalRunOptions(CommandEnv()), cancel);
    if (r.Code != 0)
    {
      throw new InvalidOperationException(
        $"model-hosting (modal): scaling \"{app}\" failed (exit {(r.Code.HasValue ? r.Code.Value.ToString(CultureInfo.InvariantCulture) : "null")})");
    }
  }
}

public sealed class ModalModelHostingProvider : IModelHostingProvider
{
  public const string PackageName = "@molecule/api-model-hosting-modal";
  public const string ModalFunctionName = "serve";
  private const int DefaultTimeoutMs = 15 * 60_000;
  private static readonly Regex LabelPattern = new(@"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\z", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  private static readonly Regex RegionPattern = new(@"^[a-z]+-[a-z]+-?\d*\z", RegexOptions.CultureInvariant);

  public static readonly (string Id, int VramGb)[] ModalGpus =
  [
    ("T4", 16),
    ("L4", 24),
    ("A10", 24),
    ("A100-40GB", 40),
    ("L40S", 48),
    ("A100-80GB", 80),
    ("H100", 80),
    ("H200", 141),
    ("B200", 180)
  ];

  public static readonly ModelProviderCapabilities ModalCapabilities = new(
    Accelerators: ["cpu", .. ModalGpus.Select(g => g.Id)],
    Regions: ["us", "eu"],
    ScaleToZero: true,
    IdleTimeoutRange: [2, 1200],
    PlatformAuth: true,
    ColdStartHint: "\"Containers boot in about one second\", plus the model load");

  public static readonly IReadOnlyDictionary<string, double> GpusPerSecond = new Dictionary<string, double>(StringComparer.Ordinal)
  {
    ["T4"] = 0.000164,
    ["L4"] = 0.000222
  };
  public const double CpuPerCoreSecond = 0.0000131;
  public const double MemoryPerGiBSecond = 0.00000222 / 3600.0;

  private sealed record EndpointDetails(
    string Region,
    ModelAccelerator Accelerator,
    ModelEndpointScaling Scaling,
    string? Access);

  private readonly ModalConfig cfg;
  private readonly HttpClient healthHttp;
  private readonly Func<string, string?> env;
  private readonly Secrets? secrets;
  private readonly TimeProvider clock;
  private readonly ModalClient client;
  private readonly ConcurrentDictionary<string, EndpointDetails> deployed = new(StringComparer.Ordinal);

  public string Name => "modal";
  public ModelProviderCapabilities Capabilities => ModalCapabilities;
  public bool SupportsEstimate => true;

  public ModalModelHostingProvider(
    HttpClient healthHttp,
    ModalConfig? config = null,
    IConfiguration? configuration = null,
    Secrets? secrets = null,
    TimeProvider? clock = null,
    Func<string, string?>? env = null)
  {
    this.healthHttp = healthHttp;
    cfg = config ?? new ModalConfig();
    this.env = ModelHostingSupport.EnvLookup(configuration, env);
    this.secrets = secrets;
    this.clock = clock ?? TimeProvider.System;
    client = new ModalClient(cfg, cfg.Runner, this.env);
  }

  public static ResolvedModalConfig ResolveModalConfig(ModalConfig config, Func<string, string?>? env = null)
  {
    env ??= Environment.GetEnvironmentVariable;
    return new ResolvedModalConfig(
      TokenId: config.TokenId ?? env("MODAL_TOKEN_ID"),
      TokenSecret: config.TokenSecret ?? env("MODAL_TOKEN_SECRET"),
      Workspace: config.Workspace ?? env("MODAL_WORKSPACE"),
      Environment: config.Environment ?? env("MODAL_ENVIRONMENT"),
      EnvironmentSuffix: config.EnvironmentSuffix ?? env("MODAL_ENVIRONMENT_SUFFIX"),
      ProxyTokenId: config.ProxyTokenId ?? env("MODAL_PROXY_TOKEN_ID"),
      ProxyTokenSecret: config.ProxyTokenSecret ?? env("MODAL_PROXY_TOKEN_SECRET"),
      AddPython: config.AddPython,
      ModalBin: config.ModalBin ?? "modal",
      PythonBin: config.PythonBin ?? "python3",
      StartupTimeoutSeconds: config.StartupTimeoutSeconds ?? 600,
      PollIntervalMs: config.PollIntervalMs ?? 5000,
      Runner: config.Runner);
  }

  public static string ToPython(object? value)
  {
    if (value is null) return "None";
    if (value is bool b) return b ? "True" : "False";
    if (value is string s) return JsonSerializer.Serialize(s, WireFormat.Compact);
    if (value is int i) return i.ToString(CultureInfo.InvariantCulture);
    if (value is long l) return l.ToString(CultureInfo.InvariantCulture);
    if (value is double d) return double.IsFinite(d) ? ModelHostingSupport.FormatNum(d) : "None";
    if (value is float f) return float.IsFinite(f) ? ModelHostingSupport.FormatNum(f) : "None";
    if (value is decimal m) return m.ToString(CultureInfo.InvariantCulture);
    if (value is JsonValue jv)
    {
      return jv.GetValueKind() switch
      {
        JsonValueKind.True => "True",
        JsonValueKind.False => "False",
        JsonValueKind.Null => "None",
        JsonValueKind.String => JsonSerializer.Serialize(jv.GetValue<string>(), WireFormat.Compact),
        JsonValueKind.Number => ModelHostingSupport.ReadNumber(jv) is { } num && double.IsFinite(num)
          ? ModelHostingSupport.FormatNum(num)
          : "None",
        _ => "None"
      };
    }
    if (value is JsonArray ja)
    {
      return $"[{string.Join(", ", ja.Select(item => ToPython(item)))}]";
    }
    if (value is JsonObject jo)
    {
      return "{" + string.Join(", ", jo.Select(kv => $"{JsonSerializer.Serialize(kv.Key, WireFormat.Compact)}: {ToPython(kv.Value)}")) + "}";
    }
    if (value is IReadOnlyDictionary<string, string> strDict)
    {
      return "{" + string.Join(", ", strDict.Select(kv => $"{JsonSerializer.Serialize(kv.Key, WireFormat.Compact)}: {ToPython(kv.Value)}")) + "}";
    }
    if (value is System.Collections.IDictionary dict)
    {
      var parts = new List<string>();
      foreach (System.Collections.DictionaryEntry entry in dict)
      {
        parts.Add($"{JsonSerializer.Serialize(entry.Key.ToString()!, WireFormat.Compact)}: {ToPython(entry.Value)}");
      }
      return "{" + string.Join(", ", parts) + "}";
    }
    if (value is System.Collections.IEnumerable seq)
    {
      var parts = new List<string>();
      foreach (var item in seq) parts.Add(ToPython(item));
      return $"[{string.Join(", ", parts)}]";
    }
    return JsonSerializer.Serialize(value.ToString(), WireFormat.Compact);
  }

  public static string? GpuFor(ModelDeploySpec spec)
  {
    var a = spec.Accelerator;
    if (a.Kind == "cpu") return null;
    if (!string.IsNullOrEmpty(a.Model)) return a.Model;
    var minVram = a.MinVramGb ?? 0;
    foreach (var g in ModalGpus)
    {
      if (g.VramGb >= minVram) return g.Id;
    }
    throw new InvalidOperationException($"model-hosting (modal): no GPU with ≥ {ModelHostingSupport.FormatNum(minVram)} GB");
  }

  public static Dictionary<string, string> ModalSecretEnvironment(ModelDeploySpec spec)
  {
    var result = new Dictionary<string, string>(StringComparer.Ordinal);
    if (spec.SecretEnv is null) return result;
    var index = 0;
    foreach (var value in spec.SecretEnv.Values)
    {
      result[$"MOLECULE_MODAL_SECRET_{index.ToString(CultureInfo.InvariantCulture)}"] = value;
      index++;
    }
    return result;
  }

  public static string AppSource(ModelDeploySpec spec, string? addPython = null, int startupTimeoutSeconds = 600)
  {
    if (spec.Command is not { Length: > 0 })
    {
      throw new InvalidOperationException(
        "model-hosting (modal): `command` is required — Modal starts the server from a Python function, not the image entrypoint");
    }
    var gpu = GpuFor(spec);
    var secretKeys = spec.SecretEnv?.Keys.ToArray() ?? [];
    var kwargs = new List<string> { "image=image" };
    if (!string.IsNullOrEmpty(gpu)) kwargs.Add($"gpu={ToPython(gpu)}");
    if (spec.Cpu is { } cpu && cpu != 0) kwargs.Add($"cpu={ToPython(cpu)}");
    if (spec.MemoryMb is { } mem && mem != 0) kwargs.Add($"memory={ToPython(mem)}");
    kwargs.Add($"min_containers={ToPython(spec.Scaling.MinInstances)}");
    kwargs.Add($"max_containers={ToPython(spec.Scaling.MaxInstances)}");
    kwargs.Add($"scaledown_window={ToPython(spec.Scaling.IdleTimeoutSeconds)}");
    kwargs.Add("timeout=86400");
    if (spec.Region is "us" or "eu" || RegionPattern.IsMatch(spec.Region))
    {
      kwargs.Add($"region={ToPython(spec.Region)}");
    }
    if (secretKeys.Length > 0)
    {
      var pairs = secretKeys.Select((key, index) =>
        $"{ToPython(key)}: os.environ[\"MOLECULE_MODAL_SECRET_{index.ToString(CultureInfo.InvariantCulture)}\"]");
      kwargs.Add($"secrets=[modal.Secret.from_dict({{{string.Join(", ", pairs)}}})]");
    }
    var imageArgs = !string.IsNullOrEmpty(addPython) ? $", add_python={ToPython(addPython)}" : "";
    var envDict = spec.Env ?? new Dictionary<string, string>();
    var lines = new List<string>
    {
      "# Generated by @molecule/api-model-hosting-modal — edits are overwritten on the next deploy.",
      "import os",
      "import subprocess",
      "",
      "import modal",
      "",
      $"image = modal.Image.from_registry({ToPython(spec.Image)}{imageArgs}).env({ToPython(envDict)})",
      $"app = modal.App({ToPython(spec.Name)})",
      "",
      "",
      $"@app.function({string.Join(", ", kwargs)})"
    };
    if (spec.Scaling.Concurrency is { } conc && conc != 0)
    {
      lines.Add($"@modal.concurrent(max_inputs={ToPython(conc)})");
    }
    lines.Add(
      $"@modal.web_server({ModelHostingSupport.FormatNum(spec.Port)}, startup_timeout={startupTimeoutSeconds.ToString(CultureInfo.InvariantCulture)}, label={ToPython(spec.Name)}, requires_proxy_auth={ToPython(spec.Access == "private")})");
    lines.Add("def serve():");
    lines.Add($"    subprocess.Popen({ToPython(spec.Command)})");
    lines.Add("");
    return string.Join("\n", lines);
  }

  public static string EndpointUrl(string? workspace, string? environmentSuffix, string label)
  {
    if (string.IsNullOrEmpty(workspace)) return "";
    var suffixCheck = string.IsNullOrEmpty(environmentSuffix) ? "default" : environmentSuffix;
    if (!LabelPattern.IsMatch(workspace) || !LabelPattern.IsMatch(suffixCheck) || !LabelPattern.IsMatch(label))
    {
      throw new InvalidOperationException("model-hosting (modal): endpoint URL components must be DNS labels");
    }
    var source = !string.IsNullOrEmpty(environmentSuffix) ? $"{workspace}-{environmentSuffix}" : workspace;
    return $"https://{source}--{label}.modal.run";
  }

  public static double RegionMultiplier(string region) =>
    region is "us" or "eu" ? 1.15 : 1.75;

  public static ModelEndpoint? FromAppRow(ModalAppRow row, string? workspace, string? environmentSuffix = null)
  {
    var name = row.Description ?? "";
    if (string.IsNullOrEmpty(name) || row.State != "deployed") return null;
    return new ModelEndpoint(
      Id: name,
      Name: name,
      Provider: "modal",
      Url: EndpointUrl(workspace, environmentSuffix, name),
      Status: "ready",
      Region: "",
      Accelerator: new ModelAccelerator("cpu"),
      Scaling: new ModelEndpointScaling(0, 1, 60),
      CreatedAt: string.IsNullOrEmpty(row.CreatedAt) ? null : row.CreatedAt);
  }

  private (string TokenId, string TokenSecret) Credentials()
  {
    var c = ResolveModalConfig(cfg, env);
    if (string.IsNullOrEmpty(c.TokenId) || string.IsNullOrEmpty(c.TokenSecret))
    {
      throw ModelHostingSupport.ConfigNotConfigured(secrets, PackageName, "MODAL_TOKEN_ID / MODAL_TOKEN_SECRET", "Modal model hosting");
    }
    return (c.TokenId, c.TokenSecret);
  }

  private string Workspace()
  {
    var w = ResolveModalConfig(cfg, env).Workspace;
    if (string.IsNullOrEmpty(w))
    {
      throw ModelHostingSupport.ConfigNotConfigured(secrets, PackageName, "MODAL_WORKSPACE", "Modal model hosting");
    }
    return w;
  }

  public async Task<ModelEndpoint> DeployAsync(ModelDeploySpec spec, ModelDeployOptions? options = null, CancellationToken cancel = default)
  {
    ModelHostingSupport.AssertDeployable(spec, Capabilities, Name);
    Credentials();
    var workspace = Workspace();
    var c = ResolveModalConfig(cfg, env);
    var url = EndpointUrl(workspace, c.EnvironmentSuffix, spec.Name);
    if (spec.Access == "private" && (string.IsNullOrEmpty(c.ProxyTokenId) || string.IsNullOrEmpty(c.ProxyTokenSecret)))
    {
      throw ModelHostingSupport.ConfigNotConfigured(
        secrets,
        PackageName,
        "MODAL_PROXY_TOKEN_ID / MODAL_PROXY_TOKEN_SECRET",
        "Modal model hosting (proxy auth — a private endpoint refuses calls without it)");
    }
    var source = AppSource(spec, c.AddPython, c.StartupTimeoutSeconds);
    var dir = Path.Combine(Path.GetTempPath(), $"mol-model-hosting-modal-{Guid.NewGuid():N}");
    Directory.CreateDirectory(dir);
    try
    {
      var appFile = Path.Combine(dir, "app.py");
      await File.WriteAllTextAsync(appFile, source, Encoding.UTF8, cancel);
      if (!OperatingSystem.IsWindows())
      {
        File.SetUnixFileMode(appFile, UnixFileMode.UserRead | UnixFileMode.UserWrite);
      }
      options?.Log?.Invoke($"modal: deploying {spec.Name}");
      await client.DeployAsync(dir, spec.Name, ModalSecretEnvironment(spec), cancel);
    }
    finally
    {
      try { Directory.Delete(dir, recursive: true); } catch (IOException) { }
    }
    deployed[spec.Name] = new EndpointDetails(spec.Region, spec.Accelerator, spec.Scaling, spec.Access);
    return await WaitHealthyAsync(spec, url, options, cancel);
  }

  private async Task<ModelEndpoint> WaitHealthyAsync(ModelDeploySpec spec, string url, ModelDeployOptions? options, CancellationToken cancel)
  {
    var timeoutMs = options?.TimeoutMs ?? DefaultTimeoutMs;
    var deadline = clock.GetUtcNow().ToUnixTimeMilliseconds() + timeoutMs;
    var interval = Math.Max(1, ResolveModalConfig(cfg, env).PollIntervalMs);
    var headers = spec.Access == "private" ? await AuthHeadersAsync(spec.Name, cancel) : new Dictionary<string, string>();
    while (clock.GetUtcNow().ToUnixTimeMilliseconds() < deadline)
    {
      try
      {
        using var req = new HttpRequestMessage(HttpMethod.Get, $"{url}{spec.HealthPath}");
        foreach (var (k, v) in headers) req.Headers.TryAddWithoutValidation(k, v);
        using var probeCts = CancellationTokenSource.CreateLinkedTokenSource(cancel);
        var rem = deadline - clock.GetUtcNow().ToUnixTimeMilliseconds();
        probeCts.CancelAfter((int)Math.Max(1, Math.Min(10_000, rem)));
        using var res = await healthHttp.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, probeCts.Token);
        if (res.IsSuccessStatusCode)
        {
          options?.Log?.Invoke($"modal: {spec.Name} healthy");
          return BuildEndpoint(spec, url, "ready");
        }
        options?.Log?.Invoke($"modal: health {(int)res.StatusCode}, retrying");
      }
      catch (Exception) when (!cancel.IsCancellationRequested)
      {
        options?.Log?.Invoke("modal: health probe failed, retrying");
      }
      if (clock.GetUtcNow().ToUnixTimeMilliseconds() + interval >= deadline) break;
      await Task.Delay(interval, cancel);
    }
    var seconds = Math.Round(timeoutMs / 1000.0, MidpointRounding.AwayFromZero).ToString(CultureInfo.InvariantCulture);
    return BuildEndpoint(spec, url, "failed", $"health path not ready after {seconds} s");
  }

  private ModelEndpoint BuildEndpoint(ModelDeploySpec spec, string url, string status, string? error = null) =>
    new(
      Id: spec.Name,
      Name: spec.Name,
      Provider: Name,
      Url: url,
      Status: status,
      Region: spec.Region,
      Accelerator: spec.Accelerator,
      Scaling: spec.Scaling,
      Error: error);

  public async Task<ModelEndpoint?> GetAsync(string id, CancellationToken cancel = default)
  {
    Credentials();
    var rows = await client.ListAppsAsync(cancel);
    var row = rows.FirstOrDefault(r => r.Description == id);
    if (row is null) return null;
    var c = ResolveModalConfig(cfg, env);
    var ep = FromAppRow(row, c.Workspace, c.EnvironmentSuffix);
    if (ep is null) return null;
    if (deployed.TryGetValue(id, out var d))
    {
      return ep with { Region = d.Region, Accelerator = d.Accelerator, Scaling = d.Scaling };
    }
    return ep;
  }

  public async Task<ModelEndpoint[]> ListAsync(CancellationToken cancel = default)
  {
    Credentials();
    var rows = await client.ListAppsAsync(cancel);
    var c = ResolveModalConfig(cfg, env);
    var output = new List<ModelEndpoint>();
    foreach (var row in rows)
    {
      var ep = FromAppRow(row, c.Workspace, c.EnvironmentSuffix);
      if (ep is null) continue;
      if (deployed.TryGetValue(ep.Name, out var d))
      {
        ep = ep with { Region = d.Region, Accelerator = d.Accelerator, Scaling = d.Scaling };
      }
      output.Add(ep);
    }
    return [.. output];
  }

  public async Task<ModelEndpoint> ScaleAsync(string id, ModelEndpointScaling scaling, CancellationToken cancel = default)
  {
    if (scaling.Concurrency.HasValue)
    {
      throw new InvalidOperationException(
        "model-hosting (modal): per-instance concurrency is set at deploy time (@modal.concurrent) — deploy the endpoint again to change it");
    }
    Credentials();
    if (scaling.MinInstances < 0 ||
        scaling.MaxInstances < 1 ||
        scaling.MinInstances > scaling.MaxInstances ||
        scaling.IdleTimeoutSeconds < 2 ||
        scaling.IdleTimeoutSeconds > 1200 ||
        !double.IsFinite(scaling.MinInstances) ||
        !double.IsFinite(scaling.MaxInstances) ||
        !double.IsFinite(scaling.IdleTimeoutSeconds))
    {
      throw new InvalidOperationException("model-hosting (modal): invalid autoscaler bounds");
    }
    var ep = await GetAsync(id, cancel);
    if (ep is null) throw new InvalidOperationException($"model-hosting (modal): no endpoint {id}");
    await client.UpdateAutoscalerAsync(id, ModalFunctionName, scaling, cancel);
    deployed.TryGetValue(id, out var existing);
    deployed[id] = new EndpointDetails(ep.Region, ep.Accelerator, scaling, existing?.Access);
    return ep with { Scaling = scaling };
  }

  public async Task RemoveAsync(string id, CancellationToken cancel = default)
  {
    Credentials();
    await client.StopAppAsync(id, cancel);
    deployed.TryRemove(id, out _);
  }

  public Task<Dictionary<string, string>> AuthHeadersAsync(string id, CancellationToken cancel = default)
  {
    var c = ResolveModalConfig(cfg, env);
    deployed.TryGetValue(id, out var details);
    if (details?.Access == "public") return Task.FromResult(new Dictionary<string, string>());
    if (!string.IsNullOrEmpty(c.ProxyTokenId) && !string.IsNullOrEmpty(c.ProxyTokenSecret))
    {
      return Task.FromResult(new Dictionary<string, string>
      {
        ["Modal-Key"] = c.ProxyTokenId,
        ["Modal-Secret"] = c.ProxyTokenSecret
      });
    }
    if (details?.Access == "private")
    {
      throw ModelHostingSupport.ConfigNotConfigured(
        secrets,
        PackageName,
        "MODAL_PROXY_TOKEN_ID / MODAL_PROXY_TOKEN_SECRET",
        "Modal model hosting (proxy auth — a private endpoint refuses calls without it)");
    }
    return Task.FromResult(new Dictionary<string, string>());
  }

  public Task<ModelCostEstimate> EstimateAsync(ModelDeploySpec spec, ModelExpectedLoad load, CancellationToken cancel = default)
  {
    var basis = new List<ModelCostBasis>();
    var mult = RegionMultiplier(spec.Region);
    const string src = "modal.com/pricing, verified 2026-09-30";
    double perSecond = 0;
    if (spec.Accelerator.Kind == "gpu")
    {
      var gpu = !string.IsNullOrEmpty(spec.Accelerator.Model) ? spec.Accelerator.Model : (GpuFor(spec) ?? "");
      if (!GpusPerSecond.TryGetValue(gpu, out var price) || price == 0)
      {
        throw new InvalidOperationException(
          $"model-hosting (modal): no verified list price for GPU \"{gpu}\" — price it on modal.com/pricing before estimating");
      }
      perSecond += price;
      basis.Add(new ModelCostBasis($"GPU {gpu}", price, "USD/second", src, "2026-09-30"));
    }
    else
    {
      var cores = spec.Cpu ?? 2;
      perSecond += cores * CpuPerCoreSecond;
      basis.Add(new ModelCostBasis($"{ModelHostingSupport.FormatNum(cores)} CPU core(s)", CpuPerCoreSecond, "USD/core-second", src, "2026-09-30"));
    }
    var gib = (spec.MemoryMb ?? 4096) / 1024.0;
    perSecond += gib * MemoryPerGiBSecond;
    basis.Add(new ModelCostBasis($"{ModelHostingSupport.FormatNum(gib)} GiB memory", MemoryPerGiBSecond, "USD/GiB-second", src, "2026-09-30"));
    if (mult != 1)
    {
      perSecond *= mult;
      basis.Add(new ModelCostBasis(
        $"region multiplier ({spec.Region})",
        mult,
        "x",
        $"{src} (\"Region selection 1.15 - 1.75x base prices\"; 1.15 for us/eu, otherwise the quoted upper bound)",
        "2026-09-30"));
    }
    var monthly = spec.Scaling.MinInstances >= 1
      ? perSecond * 86_400 * 30
      : (load.BusyMsPerRequest / 1000.0) * load.RequestsPerDay * 30 * perSecond;
    var rounded = Math.Round(monthly, 2, MidpointRounding.AwayFromZero);
    return Task.FromResult(new ModelCostEstimate("USD", rounded, [.. basis]));
  }
}

// ============================================================================
// 5. RunPod (@molecule/api-model-hosting-runpod)
// ============================================================================

public sealed record RunPodConfig(
  string? ApiKey = null,
  string? UsLocations = null,
  string? EuLocations = null,
  int? ContainerDiskGb = null,
  string? RestBaseUrl = null,
  string? GraphQlUrl = null,
  string? EndpointUrlTemplate = null,
  int? PollIntervalMs = null);

public sealed class RunPodApiException(string message, int status) : Exception(message)
{
  public int Status { get; } = status;
}

public sealed class RunPodClient(
  HttpClient http,
  Func<string> apiKeyProvider,
  string restBaseUrl = RunPodModelHostingProvider.RunPodRest,
  string graphQlUrl = RunPodModelHostingProvider.RunPodGraphQl)
{
  private static readonly Regex GraphQlKeyPattern = new(@"^[A-Za-z_][A-Za-z0-9_]*\z", RegexOptions.CultureInvariant);

  public static string ToGraphQlLiteral(object? value)
  {
    if (value is null) return "null";
    if (value is bool b) return b ? "true" : "false";
    if (value is string s) return JsonSerializer.Serialize(s, WireFormat.Compact);
    if (value is int i) return i.ToString(CultureInfo.InvariantCulture);
    if (value is long l) return l.ToString(CultureInfo.InvariantCulture);
    if (value is double d) return double.IsFinite(d) ? ModelHostingSupport.FormatNum(d) : "null";
    if (value is decimal m) return m.ToString(CultureInfo.InvariantCulture);
    if (value is JsonValue jv) return jv.ToJsonString(WireFormat.Compact);
    if (value is JsonArray ja)
    {
      return $"[{string.Join(", ", ja.Select(item => ToGraphQlLiteral(item)))}]";
    }
    if (value is JsonObject jo)
    {
      var fields = new List<string>();
      foreach (var (k, v) in jo)
      {
        if (!GraphQlKeyPattern.IsMatch(k)) throw new InvalidOperationException("Invalid GraphQL input field name");
        fields.Add($"{k}: {ToGraphQlLiteral(v)}");
      }
      return $"{{ {string.Join(", ", fields)} }}";
    }
    if (value is System.Collections.IDictionary dict)
    {
      var fields = new List<string>();
      foreach (System.Collections.DictionaryEntry entry in dict)
      {
        var k = entry.Key.ToString()!;
        if (!GraphQlKeyPattern.IsMatch(k)) throw new InvalidOperationException("Invalid GraphQL input field name");
        fields.Add($"{k}: {ToGraphQlLiteral(entry.Value)}");
      }
      return $"{{ {string.Join(", ", fields)} }}";
    }
    if (value is System.Collections.IEnumerable seq)
    {
      var items = new List<string>();
      foreach (var item in seq) items.Add(ToGraphQlLiteral(item));
      return $"[{string.Join(", ", items)}]";
    }
    return JsonSerializer.Serialize(value, WireFormat.Compact);
  }

  private async Task<JsonNode?> RestAsync(string method, string path, JsonNode? body = null, CancellationToken cancel = default)
  {
    using var req = ModelHostingSupport.BuildJsonRequest(method, $"{restBaseUrl}{path}", $"Bearer {apiKeyProvider()}", body);
    using var res = await http.SendAsync(req, cancel);
    var status = (int)res.StatusCode;
    var text = await res.Content.ReadAsStringAsync(cancel);
    if (status == 404 || status == 204) return null;
    if (!res.IsSuccessStatusCode)
    {
      throw new RunPodApiException($"RunPod {method} failed ({status})", status);
    }
    if (string.IsNullOrEmpty(text)) return null;
    try
    {
      return JsonNode.Parse(text);
    }
    catch (JsonException)
    {
      throw new RunPodApiException("RunPod REST returned non-JSON data", status);
    }
  }

  private async Task<JsonObject?> GraphQlAsync(string query, CancellationToken cancel = default)
  {
    using var req = ModelHostingSupport.BuildJsonRequest(
      "POST",
      graphQlUrl,
      $"Bearer {apiKeyProvider()}",
      new JsonObject { ["query"] = query });
    using var res = await http.SendAsync(req, cancel);
    var status = (int)res.StatusCode;
    JsonObject? json = null;
    try
    {
      var text = await res.Content.ReadAsStringAsync(cancel);
      if (!string.IsNullOrEmpty(text)) json = JsonNode.Parse(text) as JsonObject;
    }
    catch (JsonException)
    {
      json = null;
    }
    if (!res.IsSuccessStatusCode || json is null || (json["errors"] is JsonArray { Count: > 0 }))
    {
      throw new RunPodApiException($"RunPod GraphQL setup failed ({status})", status);
    }
    return json["data"] as JsonObject;
  }

  public async Task<JsonObject[]> ListTemplatesAsync(CancellationToken cancel = default)
  {
    var res = await RestAsync("GET", "/templates", cancel: cancel) as JsonArray;
    return res?.OfType<JsonObject>().ToArray() ?? [];
  }

  public async Task<JsonObject> CreateTemplateAsync(JsonObject body, CancellationToken cancel = default)
  {
    var template = await RestAsync("POST", "/templates", body, cancel) as JsonObject;
    if (string.IsNullOrEmpty(ModelHostingSupport.ReadString(template?["id"])))
    {
      throw new RunPodApiException("RunPod did not return a template ID", 502);
    }
    return template!;
  }

  public async Task UpdateTemplateAsync(string id, JsonObject body, CancellationToken cancel = default)
  {
    await RestAsync("PATCH", $"/templates/{WireFormat.Encode(id)}", body, cancel);
  }

  public async Task DeleteTemplateAsync(string id, CancellationToken cancel = default)
  {
    await RestAsync("DELETE", $"/templates/{WireFormat.Encode(id)}", cancel: cancel);
  }

  public async Task<JsonObject[]> ListEndpointsAsync(CancellationToken cancel = default)
  {
    var res = await RestAsync("GET", "/endpoints", cancel: cancel) as JsonArray;
    return res?.OfType<JsonObject>().ToArray() ?? [];
  }

  public async Task<JsonObject?> GetEndpointAsync(string id, CancellationToken cancel = default) =>
    await RestAsync("GET", $"/endpoints/{WireFormat.Encode(id)}?includeWorkers=true", cancel: cancel) as JsonObject;

  public async Task<JsonObject?> UpdateEndpointAsync(string id, JsonObject body, CancellationToken cancel = default) =>
    await RestAsync("PATCH", $"/endpoints/{WireFormat.Encode(id)}", body, cancel) as JsonObject;

  public async Task DeleteEndpointAsync(string id, CancellationToken cancel = default)
  {
    await RestAsync("DELETE", $"/endpoints/{WireFormat.Encode(id)}", cancel: cancel);
  }

  public async Task<(string Id, string Name)> CreateLoadBalancingEndpointAsync(JsonObject input, CancellationToken cancel = default)
  {
    var withType = (JsonObject)input.DeepClone();
    withType["type"] = "LB";
    var data = await GraphQlAsync(
      $"mutation {{ saveEndpoint(input: {ToGraphQlLiteral(withType)}) {{ id name }} }}",
      cancel);
    var saved = data?["saveEndpoint"] as JsonObject;
    var id = ModelHostingSupport.ReadString(saved?["id"]);
    if (string.IsNullOrEmpty(id))
    {
      throw new RunPodApiException("RunPod did not return an endpoint ID", 502);
    }
    return (id, ModelHostingSupport.ReadString(saved?["name"]) ?? "");
  }
}

public sealed class RunPodModelHostingProvider : IModelHostingProvider
{
  public const string PackageName = "@molecule/api-model-hosting-runpod";
  public const string RunPodRest = "https://rest.runpod.io/v1";
  public const string RunPodGraphQl = "https://api.runpod.io/graphql";
  private const int DefaultTimeoutMs = 20 * 60_000;

  public static readonly (string Id, int VramGb)[] RunPodGpuPools =
  [
    ("AMPERE_16", 16),
    ("AMPERE_24", 24),
    ("ADA_24", 24),
    ("AMPERE_48", 48),
    ("ADA_48_PRO", 48),
    ("AMPERE_80", 80),
    ("ADA_80_PRO", 80)
  ];

  public static readonly ModelProviderCapabilities RunPodCapabilities = new(
    Accelerators: RunPodGpuPools.Select(g => g.Id).ToArray(),
    Regions: ["us", "eu", "US", "CZ", "FR", "GB", "NO", "RO"],
    ScaleToZero: true,
    IdleTimeoutRange: [1, 3600],
    PlatformAuth: true,
    ColdStartHint: "FlashBoot \"reduces cold starts\" (no number published); retry \"no workers available\" 3× 5–10 s apart");

  private readonly RunPodConfig config;
  private readonly HttpClient http;
  private readonly Func<string, string?> env;
  private readonly Secrets? secrets;
  private readonly TimeProvider clock;
  private readonly RunPodClient api;

  public string Name => "runpod";
  public ModelProviderCapabilities Capabilities => RunPodCapabilities;

  public RunPodModelHostingProvider(
    HttpClient http,
    RunPodConfig? config = null,
    IConfiguration? configuration = null,
    Secrets? secrets = null,
    TimeProvider? clock = null,
    Func<string, string?>? env = null)
  {
    this.http = http;
    this.config = config ?? new RunPodConfig();
    this.env = ModelHostingSupport.EnvLookup(configuration, env);
    this.secrets = secrets;
    this.clock = clock ?? TimeProvider.System;
    api = new RunPodClient(
      http,
      Key,
      this.config.RestBaseUrl ?? RunPodRest,
      this.config.GraphQlUrl ?? RunPodGraphQl);
  }

  public static string GpuIdsFor(ModelDeploySpec spec)
  {
    var a = spec.Accelerator;
    if (a.Kind != "gpu") throw new InvalidOperationException("model-hosting (runpod): GPU only here");
    if (!string.IsNullOrEmpty(a.Model)) return a.Model;
    var minVram = a.MinVramGb ?? 0;
    var fit = RunPodGpuPools.Where(g => g.VramGb >= minVram).ToArray();
    if (fit.Length == 0)
    {
      throw new InvalidOperationException($"model-hosting (runpod): no GPU pool with ≥ {ModelHostingSupport.FormatNum(minVram)} GB");
    }
    var smallest = fit[0].VramGb;
    return string.Join(",", fit.Where(g => g.VramGb == smallest).Select(g => g.Id));
  }

  public static JsonObject ToTemplate(ModelDeploySpec spec, int diskGb)
  {
    var envObj = new JsonObject();
    foreach (var (k, v) in ModelHostingSupport.MergeEnv(spec.Env, spec.SecretEnv))
    {
      envObj[k] = v;
    }
    var portStr = ModelHostingSupport.FormatNum(spec.Port);
    envObj["PORT"] = portStr;
    envObj["PORT_HEALTH"] = portStr;
    envObj["HEALTH_CHECK_PATH"] = spec.HealthPath;
    var body = new JsonObject
    {
      ["name"] = $"{spec.Name}-template",
      ["imageName"] = spec.Image,
      ["isServerless"] = true,
      ["containerDiskInGb"] = diskGb,
      ["env"] = envObj,
      ["ports"] = new JsonArray(JsonValue.Create($"{portStr}/http"))
    };
    if (spec.Command is { Length: > 0 })
    {
      body["dockerStartCmd"] = new JsonArray(spec.Command.Select(c => (JsonNode?)JsonValue.Create(c)).ToArray());
    }
    return body;
  }

  private string Key()
  {
    var key = config.ApiKey ?? env("RUNPOD_API_KEY");
    if (string.IsNullOrEmpty(key))
    {
      throw ModelHostingSupport.ConfigNotConfigured(secrets, PackageName, "RUNPOD_API_KEY", "RunPod model hosting");
    }
    return key;
  }

  private string UrlOf(string id) =>
    (config.EndpointUrlTemplate ?? "https://{id}.api.runpod.ai").Replace("{id}", id, StringComparison.Ordinal);

  private string Locations(string region) =>
    region == "us" ? config.UsLocations ?? "US"
    : region == "eu" ? config.EuLocations ?? "CZ,FR,GB,NO,RO"
    : region;

  private ModelEndpoint ToEndpoint(JsonObject ep, ModelDeploySpec? spec = null)
  {
    int? workers = ep["workers"] is JsonArray wArr ? wArr.Count : null;
    var gpuTypeIds = (ep["gpuTypeIds"] as JsonArray)?.Select(ModelHostingSupport.ReadString).OfType<string>().ToArray() ?? [];
    var poolIdx = Array.FindIndex(RunPodGpuPools, g => gpuTypeIds.Contains(g.Id));
    var id = ModelHostingSupport.ReadString(ep["id"]) ?? "";
    var name = ModelHostingSupport.ReadString(ep["name"]) ?? "";
    var dcIds = (ep["dataCenterIds"] as JsonArray)?.Select(ModelHostingSupport.ReadString).OfType<string>().ToArray();
    var createdAt = ModelHostingSupport.ReadString(ep["createdAt"]);
    return new ModelEndpoint(
      Id: id,
      Name: name,
      Provider: "runpod",
      Url: UrlOf(id),
      Status: workers == 0 ? "scaled-to-zero" : "ready",
      Region: spec?.Region ?? (dcIds is not null ? string.Join(",", dcIds) : ""),
      Accelerator: spec?.Accelerator ?? new ModelAccelerator("gpu", poolIdx >= 0 ? RunPodGpuPools[poolIdx].VramGb : 16, poolIdx >= 0 ? RunPodGpuPools[poolIdx].Id : null),
      Scaling: spec?.Scaling ?? new ModelEndpointScaling(
        ModelHostingSupport.ReadNumber(ep["workersMin"]) ?? 0,
        ModelHostingSupport.ReadNumber(ep["workersMax"]) ?? 1,
        ModelHostingSupport.ReadNumber(ep["idleTimeout"]) ?? 5),
      CreatedAt: string.IsNullOrEmpty(createdAt) ? null : createdAt);
  }

  public async Task<ModelEndpoint> DeployAsync(ModelDeploySpec spec, ModelDeployOptions? options = null, CancellationToken cancel = default)
  {
    ModelHostingSupport.AssertDeployable(spec, Capabilities, Name);
    var gpuIds = GpuIdsFor(spec);
    var template = ToTemplate(spec, config.ContainerDiskGb ?? 20);
    var templateName = ModelHostingSupport.ReadString(template["name"]) ?? "";
    var templates = await api.ListTemplatesAsync(cancel);
    var existingTemplate = templates.FirstOrDefault(t => ModelHostingSupport.ReadString(t["name"]) == templateName);
    string templateId;
    if (existingTemplate is not null)
    {
      templateId = ModelHostingSupport.ReadString(existingTemplate["id"]) ?? "";
      await api.UpdateTemplateAsync(templateId, template, cancel);
    }
    else
    {
      var created = await api.CreateTemplateAsync(template, cancel);
      templateId = ModelHostingSupport.ReadString(created["id"]) ?? "";
    }
    var scalerValue = spec.Scaling.Concurrency ?? 1;
    var endpoints = await api.ListEndpointsAsync(cancel);
    var existing = endpoints.FirstOrDefault(e => ModelHostingSupport.ReadString(e["name"]) == spec.Name);
    string id;
    if (existing is not null)
    {
      id = ModelHostingSupport.ReadString(existing["id"]) ?? "";
      options?.Log?.Invoke($"runpod: updating endpoint {id}");
      await api.UpdateEndpointAsync(id, new JsonObject
      {
        ["templateId"] = templateId,
        ["workersMin"] = ModelHostingSupport.JsonNumber(spec.Scaling.MinInstances),
        ["workersMax"] = ModelHostingSupport.JsonNumber(spec.Scaling.MaxInstances),
        ["idleTimeout"] = ModelHostingSupport.JsonNumber(spec.Scaling.IdleTimeoutSeconds),
        ["scalerType"] = "REQUEST_COUNT",
        ["scalerValue"] = ModelHostingSupport.JsonNumber(scalerValue)
      }, cancel);
    }
    else
    {
      options?.Log?.Invoke($"runpod: creating load-balancing endpoint {spec.Name}");
      var created = await api.CreateLoadBalancingEndpointAsync(new JsonObject
      {
        ["name"] = spec.Name,
        ["templateId"] = templateId,
        ["gpuIds"] = gpuIds,
        ["locations"] = Locations(spec.Region),
        ["workersMin"] = ModelHostingSupport.JsonNumber(spec.Scaling.MinInstances),
        ["workersMax"] = ModelHostingSupport.JsonNumber(spec.Scaling.MaxInstances),
        ["idleTimeout"] = ModelHostingSupport.JsonNumber(spec.Scaling.IdleTimeoutSeconds),
        ["scalerType"] = "REQUEST_COUNT",
        ["scalerValue"] = ModelHostingSupport.JsonNumber(scalerValue),
        ["flashBootType"] = "FLASHBOOT"
      }, cancel);
      id = created.Id;
    }
    var url = UrlOf(id);
    var timeoutMs = options?.TimeoutMs ?? DefaultTimeoutMs;
    var deadline = clock.GetUtcNow().ToUnixTimeMilliseconds() + timeoutMs;
    var interval = Math.Max(0, config.PollIntervalMs ?? 5000);
    var lastError = "no health response";
    while (clock.GetUtcNow().ToUnixTimeMilliseconds() < deadline)
    {
      using var probeCts = CancellationTokenSource.CreateLinkedTokenSource(cancel);
      var rem = deadline - clock.GetUtcNow().ToUnixTimeMilliseconds();
      var deadlineCapped = rem <= 10_000;
      probeCts.CancelAfter((int)Math.Max(1, Math.Min(10_000, rem)));
      try
      {
        using var req = new HttpRequestMessage(HttpMethod.Get, $"{url}{spec.HealthPath}");
        req.Headers.TryAddWithoutValidation("authorization", $"Bearer {Key()}");
        using var res = await http.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, probeCts.Token);
        if (res.IsSuccessStatusCode)
        {
          options?.Log?.Invoke("runpod: ready");
          return ToEndpoint(new JsonObject { ["id"] = id, ["name"] = spec.Name }, spec) with { Status = "ready" };
        }
        lastError = $"health {(int)res.StatusCode}";
      }
      catch (OperationCanceledException) when (!cancel.IsCancellationRequested && probeCts.IsCancellationRequested && deadlineCapped)
      {
        if (lastError == "no health response") lastError = "health request failed";
      }
      catch (Exception) when (!cancel.IsCancellationRequested)
      {
        lastError = "health request failed";
      }
      var remaining = deadline - clock.GetUtcNow().ToUnixTimeMilliseconds();
      var delay = (int)Math.Max(0, Math.Min(interval, remaining));
      if (delay > 0) await Task.Delay(delay, cancel);
    }
    return ToEndpoint(new JsonObject { ["id"] = id, ["name"] = spec.Name }, spec) with
    {
      Status = "failed",
      Error = $"not healthy before the timeout ({lastError})"
    };
  }

  public async Task<ModelEndpoint?> GetAsync(string id, CancellationToken cancel = default)
  {
    var ep = await api.GetEndpointAsync(id, cancel);
    return ep is not null ? ToEndpoint(ep) : null;
  }

  public async Task<ModelEndpoint[]> ListAsync(CancellationToken cancel = default)
  {
    var endpoints = await api.ListEndpointsAsync(cancel);
    return endpoints.Select(e => ToEndpoint(e)).ToArray();
  }

  public async Task<ModelEndpoint> ScaleAsync(string id, ModelEndpointScaling scaling, CancellationToken cancel = default)
  {
    var body = new JsonObject
    {
      ["workersMin"] = ModelHostingSupport.JsonNumber(scaling.MinInstances),
      ["workersMax"] = ModelHostingSupport.JsonNumber(scaling.MaxInstances),
      ["idleTimeout"] = ModelHostingSupport.JsonNumber(Math.Max(1, Math.Min(3600, scaling.IdleTimeoutSeconds)))
    };
    if (scaling.Concurrency is { } conc && conc != 0)
    {
      body["scalerValue"] = ModelHostingSupport.JsonNumber(conc);
    }
    var ep = await api.UpdateEndpointAsync(id, body, cancel);
    if (ep is null) throw new InvalidOperationException($"model-hosting (runpod): no endpoint {id}");
    return ToEndpoint(ep);
  }

  public async Task RemoveAsync(string id, CancellationToken cancel = default)
  {
    var ep = await api.GetEndpointAsync(id, cancel);
    if (ep is null) return;
    await api.UpdateEndpointAsync(id, new JsonObject
    {
      ["workersMin"] = 0,
      ["workersMax"] = 0
    }, cancel);
    await api.DeleteEndpointAsync(id, cancel);
    var templateId = ModelHostingSupport.ReadString(ep["templateId"]);
    if (!string.IsNullOrEmpty(templateId))
    {
      await api.DeleteTemplateAsync(templateId, cancel);
    }
  }

  public Task<Dictionary<string, string>> AuthHeadersAsync(string id, CancellationToken cancel = default) =>
    Task.FromResult(new Dictionary<string, string> { ["authorization"] = $"Bearer {Key()}" });
}
