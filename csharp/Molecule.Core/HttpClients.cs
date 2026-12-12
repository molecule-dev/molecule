using System.Net;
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
  internal static async Task<HttpResult> Send(IHttpClientFactory factory, string url, JsonObject options, JsonObject? axiosDefaults, CancellationToken cancel)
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
    using var client = factory.CreateClient(redirect is "manual" or "error" ? "molecule-http-manual" : "molecule-http");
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
      if (!axios && method is "GET" or "HEAD") throw new InvalidOperationException("Request with GET/HEAD method cannot have body.");
      var json = body?.GetValueKind() != JsonValueKind.String;
      var text = json ? body?.ToJsonString(new JsonSerializerOptions { Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping }) ?? "null" : body!.ToString();
      req.Content = new ByteArrayContent(Encoding.UTF8.GetBytes(text));
      headers.TryAdd("Content-Type", json ? "application/json" : "application/x-www-form-urlencoded");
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
      var responseType = options["responseType"]?.ToString() ?? "json";
      JsonNode? data;
      if (responseType == "arraybuffer" || !axios && responseType == "blob") data = JsonValue.Create(bytes);
      else
      {
        var content = Encoding.UTF8.GetString(bytes).TrimStart('\ufeff');
        if (responseType != "json" || axios && content == "") data = content;
        else
        {
          try { data = content.Length == 0 ? null : JsonNode.Parse(content); }
          catch (JsonException) when (axios && options["responseType"] == null) { data = content; }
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
      throw new HttpFailure(e.Message, AxiosClient.SanitizeRequestOptions(info));
    }
  }
}

public sealed class AxiosClient(IHttpClientFactory factory, JsonObject? defaults = null) : IHttpProvider
{
  readonly object gate = new();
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
      var result = await FetchClient.Send(factory, current["url"]!.ToString(), current, defaults ?? new(), cancel);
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
