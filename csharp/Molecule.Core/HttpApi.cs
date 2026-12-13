using System.Net;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Core;

public sealed record RequestInfo(string Url)
{
  [System.Text.Json.Serialization.JsonExtensionData]
  public Dictionary<string, JsonElement>? Options { get; init; }
  public static RequestInfo From(string url, JsonObject options) => new(options["url"]?.ToString() ?? url)
  {
    Options = options.Where(kv => kv.Key != "url").ToDictionary(kv => kv.Key, kv => JsonSerializer.SerializeToElement(kv.Value))
  };
}
public sealed record HttpResult(int Status, string StatusText, IReadOnlyDictionary<string, string> Headers, JsonNode? Data, RequestInfo Request);
public sealed class HttpFailure(string message, RequestInfo request, HttpResult? response = null, bool timeout = false, string? code = null) : Exception(message)
{
  public RequestInfo Request => request;
  public HttpResult? Response => response;
  public bool IsTimeout => timeout;
  public string? Code => code;
  public bool IsAborted => code == "ERR_CANCELED";
}
public interface IHttpProvider
{
  Task<HttpResult> Request(string url, JsonObject? options = null, CancellationToken cancel = default);
  private Task<HttpResult> Send(string method, string url, JsonNode? body, JsonObject? options, CancellationToken cancel)
  {
    var copy = options?.DeepClone().AsObject() ?? new JsonObject();
    copy["method"] = method;
    if (body != null) copy["body"] = body.DeepClone();
    return Request(url, copy, cancel);
  }
  Task<HttpResult> Get(string url, JsonObject? options = null, CancellationToken cancel = default) => Send("GET", url, null, options, cancel);
  Task<HttpResult> Post(string url, JsonNode? body = null, JsonObject? options = null, CancellationToken cancel = default) => Send("POST", url, body, options, cancel);
  Task<HttpResult> Put(string url, JsonNode? body = null, JsonObject? options = null, CancellationToken cancel = default) => Send("PUT", url, body, options, cancel);
  Task<HttpResult> Patch(string url, JsonNode? body = null, JsonObject? options = null, CancellationToken cancel = default) => Send("PATCH", url, body, options, cancel);
  Task<HttpResult> Delete(string url, JsonObject? options = null, CancellationToken cancel = default) => Send("DELETE", url, null, options, cancel);
  IHttpProvider Create(JsonObject defaults) => throw new NotSupportedException("This HTTP provider does not support creating child clients.");
  Action AddRequestInterceptor(Func<JsonObject, Task<JsonObject>> handler) => throw new NotSupportedException("This HTTP provider does not support request interceptors.");
  Action AddResponseInterceptor(Func<HttpResult, Task<HttpResult>> handler) => throw new NotSupportedException("This HTTP provider does not support response interceptors.");
  Action AddErrorInterceptor(Func<HttpFailure, Task<HttpFailure>> handler) => throw new NotSupportedException("This HTTP provider does not support error interceptors.");
}
public sealed class HttpApi(Bonds registry, IHttpClientFactory factory) : IHttpProvider
{
  public IHttpProvider DefaultClient { get; } = new NativeHttpProvider(factory);
  public bool HasClient() => registry.IsBonded("http-client");
  public IHttpProvider GetClient() => registry.Get<IHttpProvider>("http-client") ?? DefaultClient;
  public void SetClient(IHttpProvider client) => registry.Bond("http-client", client);
  public Task<HttpResult> Request(string url, JsonObject? options = null, CancellationToken cancel = default) => GetClient().Request(url, options, cancel);
  public Task<HttpResult> Get(string url, JsonObject? options = null, CancellationToken cancel = default) => GetClient().Get(url, options, cancel);
  public Task<HttpResult> Post(string url, JsonNode? body = null, JsonObject? options = null, CancellationToken cancel = default) => GetClient().Post(url, body, options, cancel);
  public Task<HttpResult> Put(string url, JsonNode? body = null, JsonObject? options = null, CancellationToken cancel = default) => GetClient().Put(url, body, options, cancel);
  public Task<HttpResult> Patch(string url, JsonNode? body = null, JsonObject? options = null, CancellationToken cancel = default) => GetClient().Patch(url, body, options, cancel);
  public Task<HttpResult> Del(string url, JsonObject? options = null, CancellationToken cancel = default) => GetClient().Delete(url, options, cancel);
  public Task<HttpResult> Delete(string url, JsonObject? options = null, CancellationToken cancel = default) => Del(url, options, cancel);
  public IHttpProvider Create(JsonObject defaults) => GetClient().Create(defaults);
  public Action AddRequestInterceptor(Func<JsonObject, Task<JsonObject>> handler) => GetClient().AddRequestInterceptor(handler);
  public Action AddResponseInterceptor(Func<HttpResult, Task<HttpResult>> handler) => GetClient().AddResponseInterceptor(handler);
  public Action AddErrorInterceptor(Func<HttpFailure, Task<HttpFailure>> handler) => GetClient().AddErrorInterceptor(handler);
}
public sealed class NativeHttpProvider(IHttpClientFactory factory) : IHttpProvider
{
  internal static string Encode(string value) => Uri.EscapeDataString(value).Replace("%21", "!").Replace("%27", "'").Replace("%28", "(").Replace("%29", ")").Replace("%2A", "*");
  public async Task<HttpResult> Request(string url, JsonObject? options = null, CancellationToken cancel = default)
  {
    options ??= new();
    var full = (options["baseURL"]?.ToString() ?? "") + url;
    if (options["params"] is JsonObject { Count: > 0 } query)
      full += (full.Contains('?') ? "&" : "?") + string.Join("&", query.Select(p => Encode(p.Key) + "=" + Encode(p.Value?.ToString() ?? "null")));
    var info = new RequestInfo(full);
    var redirect = options["redirect"]?.ToString();
    using var client = factory.CreateClient(redirect is "manual" or "error" ? "molecule-http-manual" : "molecule-http");
    using var request = new HttpRequestMessage(new HttpMethod(options["method"]?.ToString() ?? "GET"), full);
    if (options["body"] is JsonObject or JsonArray)
    {
      request.Content = new StringContent(options["body"]!.ToJsonString(new JsonSerializerOptions { Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping }), Encoding.UTF8);
      request.Content.Headers.ContentType = new("application/json");
    }
    else if (options["body"] is JsonValue value && value.TryGetValue<string>(out var text)) request.Content = new StringContent(text, Encoding.UTF8);
    if (options["headers"] is JsonObject headers)
    {
      foreach (var (key, v) in headers)
      {
        if (request.Headers.TryAddWithoutValidation(key, v?.ToString())) continue;
        if (request.Content == null) continue;
        request.Content.Headers.Remove(key);
        request.Content.Headers.Add(key, v?.ToString() ?? "");
      }
    }
    using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancel);
    var ms = options["timeout"]?.GetValue<int>() ?? 0;
    if (ms > 0) timeout.CancelAfter(ms);
    HttpResponseMessage response;
    try { response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, timeout.Token); }
    catch (OperationCanceledException) when (ms > 0 && !cancel.IsCancellationRequested) { throw new HttpFailure($"Request timed out after {ms}ms", info, timeout: true); }
    using (response)
    {
      var status = (int)response.StatusCode;
      if (redirect == "error" && status is 301 or 302 or 303 or 307 or 308) throw new HttpRequestException("fetch failed");
      JsonNode? data = null;
      if (options["responseType"]?.ToString() == "text") data = JsonValue.Create(await response.Content.ReadAsStringAsync(cancel));
      else if (status != 204 && response.Content.Headers.ContentLength != 0)
      {
        try { data = JsonNode.Parse(await response.Content.ReadAsByteArrayAsync(cancel)); }
        catch (JsonException) { data = null; }
      }
      var fields = response.Headers.Concat(response.Content.Headers).ToDictionary(p => p.Key.ToLowerInvariant(), p => string.Join(", ", p.Value));
      var result = new HttpResult(status, response.ReasonPhrase ?? "", fields, data, info);
      if (!response.IsSuccessStatusCode) throw new HttpFailure($"HTTP {status}: {response.ReasonPhrase}", info, result);
      return result;
    }
  }
}
