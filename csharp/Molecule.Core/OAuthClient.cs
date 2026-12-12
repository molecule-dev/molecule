using Microsoft.AspNetCore.WebUtilities;
using Molecule.Core.Delegates;
using System.Globalization;
using System.Net;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Core;

public sealed class OAuthClient : IOauthClientProvider
{
  private readonly HttpClient client;
  private readonly TimeProvider clock;
  private readonly bool basic;
  private readonly string agent;
  private readonly int timeout;

  public OAuthClient(HttpClient client, TimeProvider clock, int timeout = 10000, string userAgent = "molecule-oauth-client/1.0", string clientAuthMethod = "body")
  {
    if (timeout <= 0) throw new ArgumentException("OAuth timeout must be positive and finite");
    if (clientAuthMethod is not ("body" or "header")) throw new ArgumentException("OAuth client authentication must use body or header");
    this.client = client; this.clock = clock; this.timeout = timeout; agent = userAgent; basic = clientAuthMethod == "header";
  }
  private static Uri Endpoint(string endpoint)
  {
    if (!Uri.TryCreate(endpoint, UriKind.Absolute, out var uri)) throw new ArgumentException("The configured OAuth URL is invalid.");
    if (uri.Scheme is not ("http" or "https") || uri.UserInfo.Length != 0) throw new ArgumentException("The configured OAuth URL must use HTTP or HTTPS without user info.");
    return uri;
  }
  private static string? Field(JsonElement? obj, string key) => obj?.TryGetProperty(key, out var item) == true && item.ValueKind == JsonValueKind.String ? item.GetString() : null;
  private static string Value(JsonElement obj, string key) => Field(obj, key) ?? "";
  private static void Merge(Dictionary<string, string> target, JsonElement? options, string key = "additionalParams")
  {
    if (options?.TryGetProperty(key, out var items) == true) foreach (var item in items.EnumerateObject()) target[item.Name] = item.Value.ToString();
  }
  private static string Component(string raw) => Uri.EscapeDataString(raw).Replace("%21", "!").Replace("%27", "'").Replace("%28", "(").Replace("%29", ")").Replace("%2A", "*");
  private static string Form(IEnumerable<KeyValuePair<string, string>> fields, Func<string, string> escape) => string.Join("&", fields.Select(p => escape(p.Key) + "=" + escape(p.Value)));
  public string GetAuthorizationUrl(JsonElement config, JsonElement? options = null)
  {
    var uri = Endpoint(Value(config, "authorizationUrl"));
    var args = new Dictionary<string, string> { { "client_id", Value(config, "clientId") }, { "redirect_uri", Value(config, "redirectUri") }, { "response_type", "code" } };
    if (config.TryGetProperty("scopes", out var scopes) && scopes.GetArrayLength() > 0) args["scope"] = string.Join(Field(config, "scopeDelimiter") ?? " ", scopes.EnumerateArray().Select(v => v.GetString()));
    if (Field(options, "state") is { Length: > 0 } state) args["state"] = state;
    if (Field(options, "codeChallenge") is { Length: > 0 } challenge) { args["code_challenge"] = challenge; args["code_challenge_method"] = Field(options, "codeChallengeMethod") ?? "S256"; }
    Merge(args, options);
    return WithQuery(uri, args);
  }
  internal static string WithQuery(Uri uri, Dictionary<string, string> args)
  {
    List<KeyValuePair<string, string>> query = [];
    HashSet<string> replaced = [];
    foreach (var pair in new QueryStringEnumerable(uri.Query))
    {
      var key = pair.DecodeName().ToString();
      if (!args.TryGetValue(key, out var value)) query.Add(new(key, pair.DecodeValue().ToString()));
      else if (replaced.Add(key)) query.Add(new(key, value));
    }
    query.AddRange(args.Where(p => !replaced.Contains(p.Key)));
    return uri.GetLeftPart(UriPartial.Path) + "?" + Form(query, x => Uri.EscapeDataString(x).Replace("%20", "+").Replace("~", "%7E").Replace("%2A", "*")) + uri.Fragment;
  }
  private async Task<(string body, bool json)> Send(string operation, string endpoint, string method, Dictionary<string, string> headers, string? body, string? type)
  {
    var uri = Endpoint(endpoint);
    try
    {
      using var request = new HttpRequestMessage(new HttpMethod(method), uri);
      if (body != null)
      {
        if (method.ToUpperInvariant() is "HEAD" or "GET") throw new HttpRequestException();
        request.Content = new ByteArrayContent(Encoding.UTF8.GetBytes(body));
        request.Content.Headers.Add("Content-Type", type);
      }
      foreach (var pair in headers) request.Headers.Add(pair.Key, pair.Value);
      using var limit = new CancellationTokenSource(timeout);
      using var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, limit.Token);
      if (!response.IsSuccessStatusCode) throw new InvalidOperationException($"OAuth {operation} failed ({(int)response.StatusCode}).");
      if (operation == "revocation") return ("", false);
      return (await response.Content.ReadAsStringAsync(limit.Token), response.Content.Headers.ContentType?.ToString().Contains("application/json", StringComparison.OrdinalIgnoreCase) == true);
    }
    catch (OperationCanceledException) { throw new InvalidOperationException($"OAuth {operation} failed (TimeoutError)."); }
    catch (Exception e) when (e is HttpRequestException or FormatException or IOException) { throw new InvalidOperationException($"OAuth {operation} failed (TypeError)."); }
  }
  private static JsonElement Json(string raw, string operation)
  {
    try { return JsonSerializer.Deserialize<JsonElement>(raw); }
    catch (JsonException) { throw new InvalidOperationException($"OAuth {operation} returned invalid JSON."); }
  }
  private JsonElement Parse(string body, bool json)
  {
    var data = json ? Json(body, "token exchange") : JsonSerializer.SerializeToElement(QueryHelpers.ParseQuery(body).ToDictionary(p => p.Key, p => p.Value.Last()));
    if (data.ValueKind != JsonValueKind.Object || data.TryGetProperty("error", out var err) && err.ValueKind is not (JsonValueKind.Null or JsonValueKind.False) && err.ToString() != "") throw new InvalidOperationException("OAuth token response reported an error.");
    if (Field(data, "access_token") is not { Length: > 0 } access) throw new InvalidOperationException("OAuth token response is missing access_token.");
    var result = new JsonObject { ["accessToken"] = access, ["tokenType"] = Field(data, "token_type") is { Length: > 0 } tokenType ? tokenType : "Bearer" };
    if (Field(data, "refresh_token") is { Length: > 0 } refresh) result["refreshToken"] = refresh;
    if (data.TryGetProperty("expires_in", out var expires) && expires.ValueKind is JsonValueKind.Number or JsonValueKind.String && expires.ToString() != "")
    {
      if (!double.TryParse(expires.ToString(), NumberStyles.Float, CultureInfo.InvariantCulture, out double seconds) || !double.IsFinite(seconds) || seconds < 0 || seconds * 1000 + clock.GetUtcNow().ToUnixTimeMilliseconds() > 8640000000000000) throw new InvalidOperationException("OAuth token response has invalid expiration.");
      result["expiresIn"] = seconds;
      var ms = (long)(clock.GetUtcNow().ToUnixTimeMilliseconds() + seconds * 1000);
      var cycles = Math.Max(0, ms / 12622780800000L - 1);
      var date = DateTimeOffset.FromUnixTimeMilliseconds(ms - cycles * 12622780800000L);
      long year = date.Year + cycles * 400;
      result["expiresAt"] = (year > 9999 ? "+" + year.ToString("D6", CultureInfo.InvariantCulture) : year.ToString("D4", CultureInfo.InvariantCulture)) + date.ToString("-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);
    }
    if (Field(data, "scope") is { Length: > 0 } scope) result["scope"] = scope;
    return JsonSerializer.SerializeToElement(result);
  }
  private async Task<JsonElement> Exchange(JsonElement config, string operation, Dictionary<string, string> args, JsonElement? options = null)
  {
    var endpoint = Value(config, operation == "revocation" ? "revocationUrl" : "tokenUrl");
    if (operation == "revocation" && endpoint == "") throw new InvalidOperationException("Token revocation URL not configured for this provider.");
    var headers = new Dictionary<string, string> { { "Accept", "application/json" }, { "User-Agent", agent } };
    var id = Value(config, "clientId"); var secret = Value(config, "clientSecret");
    if (basic) headers["Authorization"] = "Basic " + Convert.ToBase64String(Encoding.UTF8.GetBytes(id + ":" + secret));
    else { args["client_id"] = id; args["client_secret"] = secret; }
    if (Field(options, "codeVerifier") is { Length: > 0 } verifier) args["code_verifier"] = verifier;
    Merge(args, options);
    var (body, json) = await Send(operation, endpoint, "POST", headers, Form(args, Component), "application/x-www-form-urlencoded");
    return operation == "revocation" ? default : Parse(body, json);
  }
  public Task<JsonElement> GetToken(JsonElement config, string code, JsonElement? options = null) => Exchange(config, "token request", new() { { "grant_type", "authorization_code" }, { "code", code }, { "redirect_uri", Value(config, "redirectUri") } }, options);
  public Task<JsonElement> RefreshToken(JsonElement config, string token) => Exchange(config, "refresh request", new() { { "grant_type", "refresh_token" }, { "refresh_token", token } });
  public Task RevokeToken(JsonElement config, string token) => Exchange(config, "revocation", new() { { "token", token } });
  public async Task<JsonElement> Request(JsonElement tokens, string url, JsonElement? options = null)
  {
    var headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase) { { "Authorization", Value(tokens, "tokenType") + " " + Value(tokens, "accessToken") }, { "User-Agent", agent } };
    Merge(headers, options, "headers");
    string? content = null;
    if (options?.TryGetProperty("body", out var payload) == true) content = payload.ValueKind == JsonValueKind.String ? payload.GetString() : JsonSerializer.Serialize(payload, new JsonSerializerOptions { Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping });
    var (body, json) = await Send("request", url, Field(options, "method") ?? "GET", headers, content, Field(options, "contentType") ?? "application/json");
    return json ? Json(body, "resource request") : JsonSerializer.SerializeToElement(body);
  }
}
