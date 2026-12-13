using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Core;

public sealed class FetchClient(IHttpClientFactory factory) : IHttpProvider
{
  public Task<HttpResult> Request(string url, JsonObject? options = null, CancellationToken cancel = default) => Send(factory, url, options ?? new(), null, cancel);
  static string Encode(string value, bool axios)
  {
    var encoded = (axios ? NativeHttpProvider.Encode(value) : Uri.EscapeDataString(value)).Replace("%20", "+");
    return axios ? encoded.Replace("%3A", ":").Replace("%24", "$").Replace("%2C", ",") : encoded.Replace("~", "%7E").Replace("%2A", "*");
  }
  static string Text(JsonNode? n) => n switch
  {
    null => "null",
    JsonArray a => string.Join(",", a.Select(x => x == null ? "" : Text(x))),
    JsonObject => "[object Object]",
    _ => n.GetValueKind() == JsonValueKind.String ? n.ToString() : n.ToJsonString()
  };
  static string? NetworkErrorCode(HttpRequestException e) => (e.InnerException as SocketException)?.SocketErrorCode switch
  {
    SocketError.ConnectionRefused => "ECONNREFUSED",
    SocketError.HostNotFound or SocketError.TryAgain => "ENOTFOUND",
    SocketError.TimedOut => "ETIMEDOUT",
    SocketError.ConnectionReset => "ECONNRESET",
    SocketError.ConnectionAborted => "ECONNABORTED",
    SocketError.NetworkUnreachable => "ENETUNREACH",
    SocketError.HostUnreachable => "EHOSTUNREACH",
    _ => e.HttpRequestError switch
    {
      HttpRequestError.NameResolutionError => "ENOTFOUND",
      HttpRequestError.ConnectionError => "ECONNREFUSED",
      _ => null
    }
  };
  internal static async Task<HttpResult> Send(IHttpClientFactory factory, string url, JsonObject options, JsonObject? axiosDefaults, CancellationToken cancel, CookieContainer? cookies = null)
  {
    bool axios = axiosDefaults != null;
    string method = options["method"]?.ToString() ?? "GET";
    var root = options["baseURL"]?.ToString() ?? axiosDefaults?["baseURL"]?.ToString() ?? "";
    var full = axios && root != "" ? (Uri.TryCreate(url, UriKind.Absolute, out var absolute) && absolute.Scheme is "http" or "https" ? url : root.TrimEnd('/') + "/" + url.TrimStart('/')) : root + url;
    var original = full;
    if (options["params"] is JsonObject query)
    {
      var encoded = string.Join("&", query.Where(pair => !axios || pair.Value != null).Select(p => Encode(p.Key, axios) + "=" + Encode(Text(p.Value), axios)));
      if (encoded != "") full += (full.Contains('?') ? "&" : "?") + encoded;
    }
    var info = RequestInfo.From(axios ? url : full, options);
    string? redirect = options["redirect"]?.ToString();
    bool includeCookies = axios && (options["credentials"]?.ToString() ?? axiosDefaults?["credentials"]?.ToString()) == "include";
    using var client = includeCookies
      ? new HttpClient(new HttpClientHandler { UseCookies = true, CookieContainer = cookies ?? new CookieContainer(), AllowAutoRedirect = redirect is not ("manual" or "error") }, disposeHandler: true)
      : factory.CreateClient(redirect is "manual" or "error" ? "molecule-http-manual" : "molecule-http");
    client.Timeout = Timeout.InfiniteTimeSpan;
    var target = new Uri(full, UriKind.Absolute);
    // Keep the URLSearchParams escaping on the wire. Canonicalize the caller's URL first.
    if (!axios && full.Length > original.Length && full[original.Length..].Contains("%7E") && target.Fragment == "")
    {
      var canonical = new Uri(original, UriKind.Absolute).AbsoluteUri;
      target = new Uri(canonical + full[original.Length..], new UriCreationOptions { DangerousDisablePathAndQueryCanonicalization = true });
    }
    using var req = new HttpRequestMessage(new HttpMethod(method), target);
    Dictionary<string, string> headers = new(StringComparer.OrdinalIgnoreCase);
    if (!axios) headers["Content-Type"] = "application/json";
    foreach (var map in new[] { axiosDefaults?["headers"], options["headers"] }.OfType<JsonObject>()) foreach (var (key, value) in map) headers[key] = Text(value);
    if (options.TryGetPropertyValue("body", out var body))
    {
      if (!axios && (method.Equals("GET", StringComparison.OrdinalIgnoreCase) || method.Equals("HEAD", StringComparison.OrdinalIgnoreCase)))
        throw new InvalidOperationException("Request with GET/HEAD method cannot have body.");
      bool explicitJson = headers.TryGetValue("Content-Type", out var ct) && ct.Contains("application/json", StringComparison.OrdinalIgnoreCase);
      if (axios && !explicitJson && (body == null || body.GetValueKind() == JsonValueKind.False || (body.GetValueKind() == JsonValueKind.String && body.ToString() == "")))
      {
        req.Content = new ByteArrayContent([]);
        headers.TryAdd("Content-Type", "application/x-www-form-urlencoded");
      }
      else
      {
        var json = body?.GetValueKind() != JsonValueKind.String;
        var text = json ? body?.ToJsonString(new JsonSerializerOptions { Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping }) ?? "null" : body!.ToString();
        req.Content = new ByteArrayContent(Encoding.UTF8.GetBytes(text));
        headers.TryAdd("Content-Type", json ? "application/json" : "application/x-www-form-urlencoded");
      }
    }
    foreach (var (key, value) in headers)
    {
      if (req.Headers.TryAddWithoutValidation(key, value)) continue;
      req.Content ??= new ByteArrayContent([]);
      req.Content.Headers.Add(key, value);
    }
    using var source = CancellationTokenSource.CreateLinkedTokenSource(cancel);
    var ms = options["timeout"]?.GetValue<int>() ?? axiosDefaults?["timeout"]?.GetValue<int>() ?? 0;
    if (ms > 0 && (axios || !cancel.CanBeCanceled)) source.CancelAfter(ms);
    try
    {
      using var response = await client.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, source.Token);
      var status = (int)response.StatusCode;
      if (!axios && redirect == "error" && status is 301 or 302 or 303 or 307 or 308) throw new HttpRequestException("fetch failed");
      var bytes = await response.Content.ReadAsByteArrayAsync(source.Token);
      var responseType = options["responseType"]?.ToString() ?? axiosDefaults?["responseType"]?.ToString() ?? "json";
      JsonNode? data;
      if (responseType is "arraybuffer" or "blob") data = JsonValue.Create(bytes);
      else
      {
        var content = Encoding.UTF8.GetString(bytes).TrimStart('\ufeff');
        if (responseType != "json" || axios && content == "") data = content;
        else
        {
          try { data = content.Length == 0 ? null : JsonNode.Parse(content); }
          catch (JsonException) when (axios) { data = content; }
        }
      }
      var fields = response.Headers.Concat(response.Content.Headers).ToDictionary(p => p.Key.ToLowerInvariant(), p => string.Join(", ", p.Value));
      var result = new HttpResult(status, response.ReasonPhrase ?? "", fields, data, info);
      if (!response.IsSuccessStatusCode)
      {
        if (!axios) throw new HttpFailure($"HTTP {status}: {response.ReasonPhrase}", info, result);
        var safe = AxiosClient.SanitizeRequestOptions(info);
        throw new HttpFailure($"Request failed with status code {status}", safe, result with { Request = safe }, code: status is >= 400 and < 500 ? "ERR_BAD_REQUEST" : "ERR_BAD_RESPONSE");
      }
      return result;
    }
    catch (OperationCanceledException) when (axios)
    {
      bool aborted = cancel.IsCancellationRequested;
      throw new HttpFailure(aborted ? "canceled" : $"timeout of {ms}ms exceeded", AxiosClient.SanitizeRequestOptions(info), timeout: !aborted, code: aborted ? "ERR_CANCELED" : "ECONNABORTED");
    }
    catch (HttpRequestException e) when (axios)
    {
      var code = NetworkErrorCode(e);
      throw new HttpFailure(e.Message, AxiosClient.SanitizeRequestOptions(info), timeout: code == "ETIMEDOUT", code: code);
    }
  }
}

public sealed class AxiosClient(IHttpClientFactory factory, JsonObject? defaults = null) : IHttpProvider
{
  readonly object gate = new();
  readonly CookieContainer cookies = new();
  readonly List<Func<JsonObject, Task<JsonObject>>> requests = [];
  readonly List<Func<HttpResult, Task<HttpResult>>> responses = [];
  readonly List<Func<HttpFailure, Task<HttpFailure>>> errors = [];
  Action Register<T>(List<T> list, T handler)
  {
    lock (gate) list.Add(handler);
    return () => { lock (gate) list.Remove(handler); };
  }
  T[] Snapshot<T>(List<T> list) { lock (gate) return list.ToArray(); }
  public Action AddRequestInterceptor(Func<JsonObject, Task<JsonObject>> handler) => Register(requests, handler);
  public Action AddResponseInterceptor(Func<HttpResult, Task<HttpResult>> handler) => Register(responses, handler);
  public Action AddErrorInterceptor(Func<HttpFailure, Task<HttpFailure>> handler) => Register(errors, handler);
  public AxiosClient Create(JsonObject options)
  {
    var copy = defaults?.DeepClone().AsObject() ?? new JsonObject();
    foreach (var (key, value) in options) copy[key] = value?.DeepClone();
    return new(factory, copy);
  }
  IHttpProvider IHttpProvider.Create(JsonObject defaults) => Create(defaults);
  public static RequestInfo SanitizeRequestOptions(RequestInfo request)
  {
    var options = JsonSerializer.SerializeToNode(request, JsonSerializerOptions.Web)!.AsObject();
    if (options.ContainsKey("body")) options["body"] = "[REDACTED]";
    if (options["headers"] is JsonObject headers) foreach (var key in headers.Select(h => h.Key).ToArray()) if (key.Equals("authorization", StringComparison.OrdinalIgnoreCase)) headers[key] = "[REDACTED]";
    return RequestInfo.From(request.Url, options);
  }
  public async Task<HttpResult> Request(string url, JsonObject? options = null, CancellationToken cancel = default)
  {
    var current = options?.DeepClone().AsObject() ?? new JsonObject();
    current.TryAdd("url", url);
    foreach (var handler in Snapshot(requests)) current = await handler(current);
    try
    {
      var result = await FetchClient.Send(factory, current["url"]!.ToString(), current, defaults ?? new(), cancel, cookies);
      foreach (var handler in Snapshot(responses)) result = await handler(result);
      return result;
    }
    catch (Exception e)
    {
      var error = e as HttpFailure ?? new HttpFailure(e.Message, SanitizeRequestOptions(RequestInfo.From(url, current)));
      foreach (var handler in Snapshot(errors)) error = await handler(error);
      throw error;
    }
  }
}
