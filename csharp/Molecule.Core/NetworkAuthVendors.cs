using System.Globalization;
using System.Net;
using System.Net.Http.Headers;
using System.Net.Security;
using System.Net.Sockets;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.Extensions.Configuration;
using Molecule.Core.Delegates;

namespace Molecule.Core;

public sealed record SupabaseSettings(
  string? Url = null,
  string? AnonKey = null,
  string? ServiceRoleKey = null);

public sealed class SupabaseHttpClient
{
  private readonly HttpClient http;

  public string Url { get; }
  public string ApiKey { get; }

  public SupabaseHttpClient(HttpClient http, string url, string apiKey)
  {
    var trimmed = url.Trim();
    if (string.IsNullOrEmpty(trimmed))
      throw new ArgumentException("supabaseUrl is required.");
    if (!trimmed.StartsWith("http://", StringComparison.OrdinalIgnoreCase) &&
        !trimmed.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
      throw new ArgumentException("Invalid supabaseUrl: Must be a valid HTTP or HTTPS URL.");
    if (!Uri.TryCreate(trimmed, UriKind.Absolute, out _))
      throw new ArgumentException("Invalid supabaseUrl: Provided URL is malformed.");
    if (string.IsNullOrEmpty(apiKey))
      throw new ArgumentException("supabaseKey is required.");

    this.http = http;
    Url = trimmed.TrimEnd('/');
    ApiKey = apiKey;
  }

  public async Task<JsonObject?> GetUserAsync(string token, CancellationToken cancel = default)
  {
    using var req = new HttpRequestMessage(HttpMethod.Get, $"{Url}/auth/v1/user");
    req.Headers.TryAddWithoutValidation("apikey", ApiKey);
    req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
    using var res = await http.SendAsync(req, cancel);
    if (!res.IsSuccessStatusCode) return null;
    var text = await res.Content.ReadAsStringAsync(cancel);
    return string.IsNullOrEmpty(text) ? null : JsonNode.Parse(text) as JsonObject;
  }
}

public sealed class SupabaseExternalAuth : IExternalAuthProvider
{
  private readonly HttpClient http;
  private readonly Func<string, string?> readEnv;
  private readonly Lock gate = new();

  private SupabaseSettings settings = new();
  private SupabaseHttpClient? anonClient;
  private SupabaseHttpClient? serviceClient;

  public SupabaseExternalAuth(
    HttpClient http,
    IConfiguration? config = null,
    Func<string, string?>? env = null)
  {
    this.http = http;
    readEnv = env ?? (config != null ? k => config[k] : Environment.GetEnvironmentVariable);
  }

  public void ConfigureSupabase(SupabaseSettings patch)
  {
    lock (gate)
    {
      settings = new SupabaseSettings(
        patch.Url ?? settings.Url,
        patch.AnonKey ?? settings.AnonKey,
        patch.ServiceRoleKey ?? settings.ServiceRoleKey);
      anonClient = null;
      serviceClient = null;
    }
  }

  public SupabaseSettings ResolveSettings()
  {
    SupabaseSettings current;
    lock (gate) current = settings;
    return new SupabaseSettings(
      current.Url ?? readEnv("SUPABASE_URL") ?? readEnv("VITE_SUPABASE_URL"),
      current.AnonKey ?? readEnv("SUPABASE_ANON_KEY") ?? readEnv("VITE_SUPABASE_ANON_KEY") ?? readEnv("VITE_SUPABASE_PUBLISHABLE_KEY"),
      current.ServiceRoleKey ?? readEnv("SUPABASE_SERVICE_ROLE_KEY"));
  }

  public SupabaseHttpClient GetAnonClient()
  {
    lock (gate)
    {
      if (anonClient != null) return anonClient;
      var resolved = ResolveSettings();
      if (string.IsNullOrEmpty(resolved.Url) || string.IsNullOrEmpty(resolved.AnonKey))
      {
        var missing = new List<string>();
        if (string.IsNullOrEmpty(resolved.Url)) missing.Add("SUPABASE_URL (or VITE_SUPABASE_URL)");
        if (string.IsNullOrEmpty(resolved.AnonKey)) missing.Add("SUPABASE_ANON_KEY (or VITE_SUPABASE_ANON_KEY / VITE_SUPABASE_PUBLISHABLE_KEY)");
        throw new InvalidOperationException(
          $"@molecule/api-supabase is not configured: missing {string.Join(" and ", missing)}. " +
          "Set the env var(s) in the Environment panel or call configureSupabase({ url, anonKey }).");
      }
      anonClient = new SupabaseHttpClient(http, resolved.Url, resolved.AnonKey);
      return anonClient;
    }
  }

  public bool HasServiceRole() => !string.IsNullOrEmpty(ResolveSettings().ServiceRoleKey);

  public SupabaseHttpClient GetServiceClient()
  {
    lock (gate)
    {
      if (serviceClient != null) return serviceClient;
      var resolved = ResolveSettings();
      if (string.IsNullOrEmpty(resolved.ServiceRoleKey))
      {
        throw new InvalidOperationException(
          "SUPABASE_SERVICE_ROLE_KEY is not connected. Ask the user to add it in the Environment panel — never assume it exists.");
      }
      if (string.IsNullOrEmpty(resolved.Url))
      {
        throw new InvalidOperationException(
          "@molecule/api-supabase is not configured: missing SUPABASE_URL (or VITE_SUPABASE_URL). " +
          "Set the env var in the Environment panel or call configureSupabase({ url }).");
      }
      serviceClient = new SupabaseHttpClient(http, resolved.Url, resolved.ServiceRoleKey);
      return serviceClient;
    }
  }

  public void ResetSupabase()
  {
    lock (gate)
    {
      settings = new SupabaseSettings();
      anonClient = null;
      serviceClient = null;
    }
  }

  public async Task<JsonElement?> VerifyUserToken(string token)
  {
    if (string.IsNullOrEmpty(token)) return null;
    var client = GetAnonClient();
    try
    {
      var user = await client.GetUserAsync(token);
      if (user == null) return null;
      var id = user["id"]?.GetValueKind() == JsonValueKind.String ? user["id"]!.GetValue<string>() : null;
      if (string.IsNullOrEmpty(id)) return null;

      var result = new JsonObject { ["userId"] = id };
      if (user["email"]?.GetValueKind() == JsonValueKind.String)
        result["email"] = user["email"]!.GetValue<string>();
      return JsonSerializer.SerializeToElement(result, EmailVendorHelpers.WireJson);
    }
    catch
    {
      return null;
    }
  }
}

public sealed record FetchUptimeConfig(
  bool AllowPrivateTargets = false,
  string? UserAgent = null,
  Func<string, Task<ResolvedAddress?>>? Resolve = null,
  RemoteCertificateValidationCallback? CertificateValidator = null);

public sealed class FetchUptimeMonitor : IUptime
{
  public const string DefaultUserAgent = "molecule-uptime-probe/1.0 (@molecule/api-uptime-fetch)";
  private const int MaxRedirects = 3;
  private const int MaxBodyBytes = 1_000_000;

  private static readonly HashSet<string> EchoedHeaders = new(StringComparer.OrdinalIgnoreCase)
  {
    "content-type", "server", "content-length", "location"
  };

  private static readonly Regex SchemePrefixRegex = new(@"^[A-Za-z][A-Za-z0-9+.\-]*:", RegexOptions.Compiled);

  private sealed record TlsFacts(string? Subject, string? Issuer, DateTimeOffset ValidTo);

  private readonly bool allowPrivate;
  private readonly string userAgent;
  private readonly Func<string, Task<ResolvedAddress?>> resolveHost;
  private readonly RemoteCertificateValidationCallback? certValidator;
  private readonly TimeProvider clock;

  public FetchUptimeMonitor(FetchUptimeConfig? config = null, TimeProvider? clock = null)
  {
    allowPrivate = config?.AllowPrivateTargets == true;
    userAgent = config?.UserAgent ?? DefaultUserAgent;
    resolveHost = config?.Resolve ?? (host => Uptime.ResolvePublicAddress(host));
    certValidator = config?.CertificateValidator;
    this.clock = clock ?? TimeProvider.System;
  }

  private static string? ExtractRdn(X500DistinguishedName dn, string oid)
  {
    try
    {
      foreach (var rdn in dn.EnumerateRelativeDistinguishedNames())
      {
        if (!rdn.HasMultipleElements && rdn.GetSingleElementType().Value == oid)
          return rdn.GetSingleElementValue();
      }
    }
    catch
    {
      return null;
    }
    return null;
  }

  private static string FailureText(Exception ex)
  {
    for (var cur = ex; cur != null; cur = cur.InnerException)
    {
      if (cur is SocketException sock)
      {
        return sock.SocketErrorCode switch
        {
          SocketError.ConnectionRefused => "ECONNREFUSED",
          SocketError.HostNotFound or SocketError.TryAgain => "ENOTFOUND",
          SocketError.TimedOut => "ETIMEDOUT",
          SocketError.ConnectionReset => "ECONNRESET",
          SocketError.ConnectionAborted => "ECONNABORTED",
          SocketError.NetworkUnreachable => "ENETUNREACH",
          SocketError.HostUnreachable => "EHOSTUNREACH",
          _ => sock.Message
        };
      }
    }
    if (ex is HttpRequestException hre)
    {
      return hre.HttpRequestError switch
      {
        HttpRequestError.NameResolutionError => "ENOTFOUND",
        HttpRequestError.ConnectionError => "ECONNREFUSED",
        _ => hre.InnerException?.Message ?? hre.Message
      };
    }
    return ex.Message.Length > 0 ? ex.Message : "request failed";
  }

  private static bool TryResolveRedirectUri(Uri current, string location, out Uri? next)
  {
    if (SchemePrefixRegex.IsMatch(location))
    {
      return Uri.TryCreate(location, UriKind.Absolute, out next);
    }
    return Uri.TryCreate(current, location, out next);
  }

  private JsonObject DownResult(string specUrl, string method, int redirects, Uri current, string message)
  {
    var obj = new JsonObject
    {
      ["status"] = "down",
      ["checkedAt"] = EmailVendorHelpers.FormatIsoUtc(clock.GetUtcNow()),
      ["url"] = specUrl,
      ["method"] = method
    };
    if (redirects > 0)
    {
      obj["finalUrl"] = current.AbsoluteUri;
      obj["redirects"] = redirects;
    }
    obj["message"] = message;
    return obj;
  }

  public async Task<JsonObject> Probe(JsonObject rawSpec)
  {
    var checkedSpec = Uptime.ValidateProbeSpec(rawSpec);
    if (checkedSpec["ok"]?.GetValue<bool>() != true)
      throw new ArgumentException(checkedSpec["message"]!.GetValue<string>());

    var spec = checkedSpec["spec"]!.AsObject();
    var specUrl = spec["url"]!.GetValue<string>();
    var timeoutMs = spec["timeoutMs"]!.GetValue<int>();
    var method = spec["method"]!.GetValue<string>();

    if (!Uri.TryCreate(specUrl, UriKind.Absolute, out var current))
      throw new ArgumentException("\"url\" must be an absolute http(s) URL.");

    var startedAt = clock.GetUtcNow().ToUnixTimeMilliseconds();
    var deadline = startedAt + timeoutMs;
    int redirects = 0;

    for (; ; )
    {
      var remaining = deadline - clock.GetUtcNow().ToUnixTimeMilliseconds();
      if (remaining <= 0)
        return DownResult(specUrl, method, redirects, current, $"Timed out after {timeoutMs}ms.");

      ResolvedAddress? verified = null;
      if (!allowPrivate)
      {
        var bareHost = current.Host.Trim('[', ']');
        try { verified = await resolveHost(bareHost); }
        catch { verified = null; }
        if (verified == null)
          return DownResult(specUrl, method, redirects, current, $"\"{current.Host}\" does not resolve to a public address — refused.");
      }

      TlsFacts? capturedTls = null;
      using var handler = new SocketsHttpHandler
      {
        AllowAutoRedirect = false,
        AutomaticDecompression = DecompressionMethods.None,
        UseCookies = false,
        PooledConnectionLifetime = TimeSpan.Zero,
        MaxConnectionsPerServer = 1
      };

      if (verified != null)
      {
        var pinnedIp = IPAddress.Parse(verified.Address);
        handler.ConnectCallback = async (ctx, ct) =>
        {
          var socket = new Socket(pinnedIp.AddressFamily, SocketType.Stream, ProtocolType.Tcp) { NoDelay = true };
          try
          {
            await socket.ConnectAsync(new IPEndPoint(pinnedIp, ctx.DnsEndPoint.Port), ct);
            return new NetworkStream(socket, ownsSocket: true);
          }
          catch
          {
            socket.Dispose();
            throw;
          }
        };
      }

      if (current.Scheme == "https")
      {
        handler.SslOptions.RemoteCertificateValidationCallback = (sender, cert, chain, sslErrors) =>
        {
          if (cert is X509Certificate2 c2)
          {
            capturedTls = new TlsFacts(
              ExtractRdn(c2.SubjectName, "2.5.4.3"),
              ExtractRdn(c2.IssuerName, "2.5.4.10"),
              c2.NotAfter.ToUniversalTime());
          }
          return certValidator != null ? certValidator(sender, cert, chain, sslErrors) : sslErrors == SslPolicyErrors.None;
        };
      }

      using var client = new HttpClient(handler) { Timeout = Timeout.InfiniteTimeSpan };
      using var req = new HttpRequestMessage(new HttpMethod(method), current);
      req.Headers.TryAddWithoutValidation("User-Agent", userAgent);
      req.Headers.TryAddWithoutValidation("Accept", "*/*");
      req.Headers.ConnectionClose = true;

      using var cts = new CancellationTokenSource((int)Math.Min(remaining, int.MaxValue));
      HttpResponseMessage res;
      try
      {
        res = await client.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, cts.Token);
      }
      catch (OperationCanceledException)
      {
        return DownResult(specUrl, method, redirects, current, $"Timed out after {timeoutMs}ms.");
      }
      catch (Exception ex)
      {
        return DownResult(specUrl, method, redirects, current, FailureText(ex));
      }

      using (res)
      {
        var status = (int)res.StatusCode;
        var location = res.Headers.TryGetValues("Location", out var locVals) ? locVals.FirstOrDefault() : null;
        if (status is 301 or 302 or 303 or 307 or 308 && !string.IsNullOrEmpty(location) && redirects < MaxRedirects)
        {
          if (!TryResolveRedirectUri(current, location, out var next) || next == null)
            return DownResult(specUrl, method, redirects, current, $"Redirect to an invalid URL: \"{location}\".");
          if (next.Scheme is not ("http" or "https"))
            return DownResult(specUrl, method, redirects, current, $"Redirect to a non-http(s) URL ({next.Scheme}:) — refused.");
          if (status == 303 && method == "HEAD") method = "GET";
          redirects++;
          current = next;
          continue;
        }

        var nowMs = clock.GetUtcNow().ToUnixTimeMilliseconds();
        byte[] bodyBytes;
        try
        {
          if (method == "HEAD")
          {
            bodyBytes = [];
          }
          else
          {
            await using var stream = await res.Content.ReadAsStreamAsync(cts.Token);
            using var ms = new MemoryStream();
            var buf = new byte[16384];
            int total = 0;
            while (total < MaxBodyBytes)
            {
              int toRead = Math.Min(buf.Length, MaxBodyBytes - total);
              int n = await stream.ReadAsync(buf.AsMemory(0, toRead), cts.Token);
              if (n <= 0) break;
              ms.Write(buf, 0, n);
              total += n;
            }
            bodyBytes = ms.ToArray();
          }
        }
        catch (OperationCanceledException)
        {
          return DownResult(specUrl, method, redirects, current, $"Response body failed to read: Timed out after {timeoutMs}ms.");
        }
        catch (Exception ex)
        {
          return DownResult(specUrl, method, redirects, current, $"Response body failed to read: {FailureText(ex)}");
        }

        var latencyMs = Math.Max(0L, clock.GetUtcNow().ToUnixTimeMilliseconds() - startedAt);
        var echoed = new JsonObject();
        foreach (var h in res.Headers.Concat(res.Content.Headers))
        {
          var lower = h.Key.ToLowerInvariant();
          if (EchoedHeaders.Contains(lower)) echoed[lower] = string.Join(", ", h.Value);
        }

        var bodyText = Encoding.UTF8.GetString(bodyBytes);
        bool? expectTextMatched = spec["expectText"]?.GetValueKind() == JsonValueKind.String
          ? bodyText.Contains(spec["expectText"]!.GetValue<string>(), StringComparison.Ordinal)
          : null;

        var obs = new JsonObject
        {
          ["httpStatus"] = status,
          ["latencyMs"] = latencyMs
        };
        if (expectTextMatched.HasValue) obs["expectTextMatched"] = expectTextMatched.Value;

        var verdict = Uptime.DeriveProbeStatus(obs, spec);
        var finalObj = new JsonObject
        {
          ["status"] = verdict["status"]!.GetValue<string>(),
          ["checkedAt"] = EmailVendorHelpers.FormatIsoUtc(clock.GetUtcNow()),
          ["url"] = specUrl,
          ["method"] = method
        };
        if (redirects > 0) finalObj["finalUrl"] = current.AbsoluteUri;
        finalObj["redirects"] = redirects;
        finalObj["httpStatus"] = status;
        finalObj["latencyMs"] = latencyMs;

        if (current.Scheme == "https" && capturedTls != null)
        {
          var tlsObj = new JsonObject();
          if (capturedTls.Subject != null) tlsObj["subject"] = capturedTls.Subject;
          if (capturedTls.Issuer != null) tlsObj["issuer"] = capturedTls.Issuer;
          tlsObj["validTo"] = EmailVendorHelpers.FormatIsoUtc(capturedTls.ValidTo);
          tlsObj["daysRemaining"] = (long)Math.Floor((capturedTls.ValidTo.ToUnixTimeMilliseconds() - nowMs) / 86_400_000.0);
          finalObj["tls"] = tlsObj;
        }

        if (echoed.Count > 0) finalObj["headers"] = echoed;
        finalObj["bodyBytesRead"] = bodyBytes.Length;
        if (expectTextMatched.HasValue) finalObj["expectTextMatched"] = expectTextMatched.Value;
        if (verdict["message"]?.GetValueKind() == JsonValueKind.String)
          finalObj["message"] = verdict["message"]!.GetValue<string>();

        return finalObj;
      }
    }
  }
}

public sealed class RelayError : Exception
{
  public string Kind { get; }
  public int? Status { get; }
  public string Code { get; }
  public RequestInfo? Request { get; set; }
  public HttpResult? Response { get; set; }
  public bool? IsAborted { get; set; }
  public bool? IsTimeout { get; set; }

  public RelayError(string kind, string message, int? status = null, Exception? inner = null)
    : base(message, inner)
  {
    Kind = kind;
    Status = status;
    Code = $"RELAY_{kind.ToUpperInvariant()}";
  }

  public static bool IsRelayError(Exception? error) => error is RelayError;
}

public sealed record RelayOptions(
  string? RelayUrl = null,
  string? Credential = null,
  int? MaxRedirects = null,
  Func<Uri, bool>? Bypass = null);

public sealed record RelayFetchResult(
  int Status,
  string StatusText,
  IReadOnlyDictionary<string, string> Headers,
  byte[]? Body,
  string Url,
  bool Redirected);

public sealed class HttpRelayProvider : IHttpProvider
{
  public const string RelayUrlEnv = "MOLECULE_EGRESS_RELAY_URL";
  public const string RelayCredentialEnv = "MOLECULE_EGRESS_CREDENTIAL";
  public const int DefaultMaxRedirects = 5;

  private static readonly HashSet<int> RedirectStatuses = [301, 302, 303, 307, 308];
  private static readonly HashSet<int> NullBodyStatuses = [101, 103, 204, 205, 304];

  private static readonly HashSet<string> RelayResponseHeaders = new(StringComparer.OrdinalIgnoreCase)
  {
    "x-relay-status",
    "x-relay-error",
    "access-control-allow-origin",
    "access-control-allow-methods",
    "access-control-allow-headers",
    "access-control-expose-headers",
    "access-control-max-age"
  };

  private static readonly string[] BodyHeaders = ["content-type", "content-length", "content-encoding", "content-language"];
  private static readonly string[] CrossOriginDrop = ["authorization", "cookie", "proxy-authorization"];

  private static readonly Dictionary<int, string> StatusTextMap = new()
  {
    [200] = "OK",
    [201] = "Created",
    [202] = "Accepted",
    [204] = "No Content",
    [206] = "Partial Content",
    [301] = "Moved Permanently",
    [302] = "Found",
    [303] = "See Other",
    [304] = "Not Modified",
    [307] = "Temporary Redirect",
    [308] = "Permanent Redirect",
    [400] = "Bad Request",
    [401] = "Unauthorized",
    [402] = "Payment Required",
    [403] = "Forbidden",
    [404] = "Not Found",
    [405] = "Method Not Allowed",
    [409] = "Conflict",
    [410] = "Gone",
    [413] = "Content Too Large",
    [415] = "Unsupported Media Type",
    [422] = "Unprocessable Content",
    [429] = "Too Many Requests",
    [500] = "Internal Server Error",
    [501] = "Not Implemented",
    [502] = "Bad Gateway",
    [503] = "Service Unavailable",
    [504] = "Gateway Timeout"
  };

  private static readonly Regex BasicPrefixRegex = new(@"^Basic\s+", RegexOptions.IgnoreCase | RegexOptions.Compiled);
  private static readonly Regex SchemePrefixRegex = new(@"^[A-Za-z][A-Za-z0-9+.\-]*:", RegexOptions.Compiled);

  private readonly HttpClient http;
  private readonly RelayOptions options;
  private readonly Func<string, string?> readEnv;

  public HttpRelayProvider(
    HttpClient http,
    IConfiguration? config = null,
    RelayOptions? options = null,
    Func<string, string?>? env = null)
  {
    this.http = http;
    this.options = options ?? new RelayOptions();
    readEnv = env ?? (config != null ? k => config[k] : Environment.GetEnvironmentVariable);
  }

  public static string StatusTextFor(int status) => StatusTextMap.TryGetValue(status, out var text) ? text : "";

  public static string AuthorizationFor(string credential)
  {
    var value = BasicPrefixRegex.Replace(credential.Trim(), "");
    var encoded = value.Contains(':') ? Convert.ToBase64String(Encoding.UTF8.GetBytes(value)) : value;
    return $"Basic {encoded}";
  }

  public static (Uri RelayUrl, string Authorization) ResolveRelayConfig(RelayOptions? opts, Func<string, string?> readEnv)
  {
    var rawUrl = opts?.RelayUrl;
    if (string.IsNullOrEmpty(rawUrl)) rawUrl = readEnv(RelayUrlEnv);
    var rawCred = opts?.Credential;
    if (string.IsNullOrEmpty(rawCred)) rawCred = readEnv(RelayCredentialEnv);

    if (string.IsNullOrEmpty(rawUrl))
      throw new RelayError("config", $"No egress relay URL is configured. Set {RelayUrlEnv} or pass relayUrl.");
    if (string.IsNullOrEmpty(rawCred))
      throw new RelayError("config", $"No egress credential is configured. Set {RelayCredentialEnv} or pass credential.");
    if (!Uri.TryCreate(rawUrl, UriKind.Absolute, out var relayUri))
      throw new RelayError("config", $"{RelayUrlEnv} is not a valid URL.");

    return (relayUri, AuthorizationFor(rawCred));
  }

  public static bool IsRelayEndpoint(Uri url, Uri relayUrl) =>
    SameOrigin(url, relayUrl) &&
    string.Equals(url.AbsolutePath.TrimEnd('/'), relayUrl.AbsolutePath.TrimEnd('/'), StringComparison.Ordinal);

  private static bool SameOrigin(Uri a, Uri b) =>
    string.Equals(a.Scheme, b.Scheme, StringComparison.OrdinalIgnoreCase) &&
    string.Equals(a.Host, b.Host, StringComparison.OrdinalIgnoreCase) &&
    a.Port == b.Port;

  private static Dictionary<string, string> UpstreamHeaders(HttpResponseMessage res)
  {
    var result = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
    foreach (var h in res.Headers.Concat(res.Content.Headers))
    {
      var lower = h.Key.ToLowerInvariant();
      if (!RelayResponseHeaders.Contains(lower))
        result[lower] = string.Join(", ", h.Value);
    }
    return result;
  }

  private static string UrlSearchParamEncode(string value) =>
    Uri.EscapeDataString(value).Replace("%20", "+").Replace("~", "%7E").Replace("%2A", "*");

  private static string WithParams(string url, JsonObject? query)
  {
    if (query == null || query.Count == 0) return url;
    var pairs = new List<string>();
    foreach (var (k, v) in query)
    {
      var text = v switch
      {
        null => "null",
        JsonArray a => string.Join(",", a.Select(x => x == null ? "" : x.GetValueKind() == JsonValueKind.String ? x.GetValue<string>() : x.ToJsonString())),
        JsonObject => "[object Object]",
        _ => v.GetValueKind() == JsonValueKind.String ? v.GetValue<string>() : v.ToJsonString()
      };
      pairs.Add($"{UrlSearchParamEncode(k)}={UrlSearchParamEncode(text)}");
    }
    if (pairs.Count == 0) return url;
    return $"{url}{(url.Contains('?') ? "&" : "?")}{string.Join("&", pairs)}";
  }

  private async Task<RelayFetchResult> SendDirectAsync(
    Uri url,
    string method,
    Dictionary<string, string> headers,
    byte[]? body,
    CancellationToken cancel)
  {
    using var req = new HttpRequestMessage(new HttpMethod(method), url);
    if (body != null) req.Content = new ByteArrayContent(body);
    foreach (var (k, v) in headers)
    {
      if (req.Headers.TryAddWithoutValidation(k, v)) continue;
      req.Content ??= new ByteArrayContent([]);
      req.Content.Headers.TryAddWithoutValidation(k, v);
    }
    using var res = await http.SendAsync(req, cancel);
    var status = (int)res.StatusCode;
    var nullBody = method == "HEAD" || NullBodyStatuses.Contains(status);
    var bytes = nullBody ? null : await res.Content.ReadAsByteArrayAsync(cancel);
    var resHeaders = res.Headers.Concat(res.Content.Headers)
      .ToDictionary(p => p.Key.ToLowerInvariant(), p => string.Join(", ", p.Value), StringComparer.OrdinalIgnoreCase);
    return new RelayFetchResult(status, res.ReasonPhrase ?? StatusTextFor(status), resHeaders, bytes, url.AbsoluteUri, false);
  }

  private async Task<(int Status, Dictionary<string, string> Headers, byte[] Body)> SendHopAsync(
    (Uri RelayUrl, string Authorization) cfg,
    Uri url,
    string method,
    Dictionary<string, string> headers,
    byte[]? body,
    CancellationToken cancel)
  {
    var hdrObj = new JsonObject();
    foreach (var (k, v) in headers) hdrObj[k.ToLowerInvariant()] = v;
    var payload = new JsonObject
    {
      ["url"] = url.AbsoluteUri,
      ["method"] = method,
      ["headers"] = hdrObj
    };
    if (body != null) payload["bodyBase64"] = Convert.ToBase64String(body);

    using var req = new HttpRequestMessage(HttpMethod.Post, cfg.RelayUrl);
    req.Headers.TryAddWithoutValidation("Authorization", cfg.Authorization);
    req.Content = new StringContent(payload.ToJsonString(EmailVendorHelpers.WireJson), Encoding.UTF8, "application/json");

    HttpResponseMessage res;
    try
    {
      res = await http.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, cancel);
    }
    catch (OperationCanceledException) when (cancel.IsCancellationRequested)
    {
      throw;
    }
    catch (Exception ex)
    {
      throw new RelayError("unavailable", "The egress relay could not be reached.", null, ex);
    }

    using (res)
    {
      var relayStatus = (int)res.StatusCode;
      var relayErr = res.Headers.TryGetValues("X-Relay-Error", out var errVals) ? errVals.FirstOrDefault() : null;
      if (relayErr == "1")
      {
        var text = await res.Content.ReadAsStringAsync(cancel);
        string msg = "";
        try
        {
          if (JsonNode.Parse(text) is JsonObject parsed && parsed["error"]?.GetValueKind() == JsonValueKind.String)
            msg = parsed["error"]!.GetValue<string>();
        }
        catch (JsonException) { }
        if (string.IsNullOrEmpty(msg))
          msg = text.Trim() is { Length: > 0 } t ? t : $"The egress relay refused the request (HTTP {relayStatus}).";
        throw new RelayError("refused", msg, relayStatus);
      }

      if (relayStatus != 200)
      {
        throw new RelayError(
          "unavailable",
          $"The egress relay answered HTTP {relayStatus} without a relay error; it may be down or the URL may be wrong.",
          relayStatus);
      }

      var statusHeader = res.Headers.TryGetValues("X-Relay-Status", out var stVals) ? stVals.FirstOrDefault() : null;
      if (string.IsNullOrEmpty(statusHeader) ||
          !int.TryParse(statusHeader, NumberStyles.None, CultureInfo.InvariantCulture, out var upstreamStatus) ||
          upstreamStatus is < 200 or > 599)
      {
        throw new RelayError(
          "protocol",
          "The egress relay answered without a valid X-Relay-Status header; check that the relay URL points at the relay.",
          relayStatus);
      }

      var bytes = await res.Content.ReadAsByteArrayAsync(cancel);
      return (upstreamStatus, UpstreamHeaders(res), bytes);
    }
  }

  public async Task<RelayFetchResult> RelayFetchAsync(
    string url,
    string method = "GET",
    IReadOnlyDictionary<string, string>? headers = null,
    byte[]? body = null,
    string redirect = "follow",
    CancellationToken cancel = default)
  {
    var upperMethod = method.ToUpperInvariant();
    var hopHeaders = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
    if (headers != null)
      foreach (var (k, v) in headers) hopHeaders[k.ToLowerInvariant()] = v;

    if (!Uri.TryCreate(url, UriKind.Absolute, out var target) || target.Scheme is not ("http" or "https"))
    {
      if (target == null) throw new ArgumentException($"Invalid URL: {url}");
      return await SendDirectAsync(target, upperMethod, hopHeaders, body, cancel);
    }

    var cfg = ResolveRelayConfig(options, readEnv);
    if (IsRelayEndpoint(target, cfg.RelayUrl) || options.Bypass?.Invoke(target) == true)
      return await SendDirectAsync(target, upperMethod, hopHeaders, body, cancel);

    if (body != null && upperMethod is "GET" or "HEAD")
      throw new InvalidOperationException("Request with GET/HEAD method cannot have body.");

    var maxRedirects = options.MaxRedirects ?? DefaultMaxRedirects;
    var hopUrl = target;
    var hopMethod = upperMethod;
    var hopBody = body;
    bool redirected = false;

    for (int followed = 0; ; followed++)
    {
      cancel.ThrowIfCancellationRequested();
      var (status, resHeaders, resBytes) = await SendHopAsync(cfg, hopUrl, hopMethod, hopHeaders, hopBody, cancel);
      var hasLocation = resHeaders.TryGetValue("location", out var location) && location != null;

      if (!RedirectStatuses.Contains(status) || !hasLocation)
      {
        var nullBody = hopMethod == "HEAD" || NullBodyStatuses.Contains(status);
        return new RelayFetchResult(status, StatusTextFor(status), resHeaders, nullBody ? null : resBytes, hopUrl.AbsoluteUri, redirected);
      }

      if (redirect == "manual")
      {
        var nullBody = hopMethod == "HEAD" || NullBodyStatuses.Contains(status);
        return new RelayFetchResult(status, StatusTextFor(status), resHeaders, nullBody ? null : resBytes, hopUrl.AbsoluteUri, redirected);
      }

      if (redirect == "error")
        throw new RelayError("redirect", $"The server answered with a redirect (HTTP {status}) and redirect is set to \"error\".");

      if (followed >= maxRedirects)
        throw new RelayError("redirect", $"Too many redirects (more than {maxRedirects}).");

      Uri? next;
      bool parsedOk = SchemePrefixRegex.IsMatch(location!)
        ? Uri.TryCreate(location!, UriKind.Absolute, out next)
        : Uri.TryCreate(hopUrl, location!, out next);
      if (!parsedOk || next == null)
        throw new RelayError("redirect", "The redirect location is not a valid URL.");

      if (next.Scheme is not ("http" or "https"))
        throw new RelayError("redirect", $"A redirect to a {next.Scheme}: URL cannot be followed.");

      var nextHeaders = new Dictionary<string, string>(hopHeaders, StringComparer.OrdinalIgnoreCase);
      var nextMethod = hopMethod;
      var nextBody = hopBody;
      if (status is 301 or 302 or 303 && nextMethod != "HEAD")
      {
        nextMethod = "GET";
        nextBody = null;
        foreach (var h in BodyHeaders) nextHeaders.Remove(h);
      }
      if (!SameOrigin(next, hopUrl))
      {
        foreach (var h in CrossOriginDrop) nextHeaders.Remove(h);
      }

      hopUrl = next;
      hopMethod = nextMethod;
      hopHeaders = nextHeaders;
      hopBody = nextBody;
      redirected = true;
    }
  }

  public async Task<HttpResult> Request(string url, JsonObject? options = null, CancellationToken cancel = default)
  {
    options ??= new JsonObject();
    var method = (options["method"]?.GetValue<string>() ?? "GET").ToUpperInvariant();
    var baseUrl = options["baseURL"]?.GetValueKind() == JsonValueKind.String ? options["baseURL"]!.GetValue<string>() : "";
    var fullUrl = WithParams(baseUrl + url, options["params"] as JsonObject);
    var redirect = options["redirect"]?.GetValueKind() == JsonValueKind.String &&
      options["redirect"]!.GetValue<string>() is "manual" or "error"
      ? options["redirect"]!.GetValue<string>()
      : "follow";
    var responseType = options["responseType"]?.GetValueKind() == JsonValueKind.String
      ? options["responseType"]!.GetValue<string>()
      : "json";
    var timeoutMs = options["timeout"]?.GetValueKind() == JsonValueKind.Number
      ? options["timeout"]!.GetValue<int>()
      : 0;

    var infoOpts = options.DeepClone().AsObject();
    infoOpts["url"] = fullUrl;
    var info = RequestInfo.From(fullUrl, infoOpts);

    var outgoingHeaders = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
    byte[]? bodyBytes = null;
    if (options.TryGetPropertyValue("body", out var bodyNode) && bodyNode != null)
    {
      if (bodyNode.GetValueKind() == JsonValueKind.String)
      {
        bodyBytes = Encoding.UTF8.GetBytes(bodyNode.GetValue<string>());
      }
      else
      {
        bodyBytes = Encoding.UTF8.GetBytes(bodyNode.ToJsonString(EmailVendorHelpers.WireJson));
      }
      outgoingHeaders["content-type"] = "application/json";
    }
    if (options["headers"] is JsonObject hdrs)
    {
      foreach (var (k, v) in hdrs)
        if (v != null) outgoingHeaders[k.ToLowerInvariant()] = v.GetValueKind() == JsonValueKind.String ? v.GetValue<string>() : v.ToJsonString();
    }

    using var linkedCts = CancellationTokenSource.CreateLinkedTokenSource(cancel);
    int timedOutFlag = 0;
    using var timer = timeoutMs > 0
      ? new Timer(_ => { Interlocked.Exchange(ref timedOutFlag, 1); try { linkedCts.Cancel(); } catch { } }, null, timeoutMs, Timeout.Infinite)
      : null;

    try
    {
      var res = await RelayFetchAsync(fullUrl, method, outgoingHeaders, bodyBytes, redirect, linkedCts.Token);
      var rawBytes = res.Body ?? [];
      JsonNode? data;
      if (responseType == "json")
      {
        var text = Encoding.UTF8.GetString(rawBytes);
        if (text.Length == 0)
        {
          data = null;
        }
        else
        {
          try { data = JsonNode.Parse(text); }
          catch (JsonException) { data = null; }
        }
      }
      else if (responseType == "text")
      {
        data = JsonValue.Create(Encoding.UTF8.GetString(rawBytes));
      }
      else
      {
        data = JsonValue.Create(rawBytes);
      }

      var responseHeaders = res.Headers.ToDictionary(kv => kv.Key.ToLowerInvariant(), kv => kv.Value, StringComparer.Ordinal);
      var httpResult = new HttpResult(res.Status, res.StatusText, responseHeaders, data, info);
      if (res.Status is < 200 or >= 300)
        throw new HttpFailure($"HTTP {res.Status}: {res.StatusText}", info, httpResult);
      return httpResult;
    }
    catch (RelayError relayError)
    {
      relayError.Request = info;
      throw;
    }
    catch (OperationCanceledException) when (linkedCts.IsCancellationRequested)
    {
      var timedOut = Volatile.Read(ref timedOutFlag) == 1;
      throw new HttpFailure(
        timedOut ? $"Request timed out after {timeoutMs}ms" : "Request aborted",
        info,
        timeout: timedOut,
        code: timedOut ? "ETIMEDOUT" : "ABORT_ERR");
    }
  }
}
