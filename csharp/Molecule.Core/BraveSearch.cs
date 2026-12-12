using System.Net;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Core;

public sealed class BraveWebSearchError(string message, int status) : Exception(message)
{
  public int Status => status;
}
public sealed record BraveOptions(string ApiKey, string BaseUrl = "https://api.search.brave.com", int TimeoutMs = 15000, int Count = 5, string? Country = null, string? SearchLang = null);
public sealed class BraveSearch(HttpClient client, BraveOptions config) : IWebSearch
{
  public string Name => "brave";
  public async Task<JsonObject> Search(string query, JsonObject? options = null, CancellationToken cancel = default)
  {
    if (string.IsNullOrWhiteSpace(query)) throw new BraveWebSearchError("\"query\" must be non-empty text.", 0);
    if (query.Length > 400) throw new BraveWebSearchError($"The query is {query.Length} characters; the limit is 400.", 0);
    if (string.IsNullOrEmpty(config.ApiKey)) throw new BraveWebSearchError("BRAVE_SEARCH_API_KEY is not set. Create a subscription at https://brave.com/search/api/ and put the key in the API .env.", 0);
    var count = Math.Clamp(options?["count"]?.GetValue<int>() ?? config.Count, 1, 20);
    var country = options?["country"]?.ToString() ?? config.Country;
    var language = options?["searchLang"]?.ToString() ?? config.SearchLang;
    var url = config.BaseUrl.TrimEnd('/') + "/res/v1/web/search?q=" + WebUtility.UrlEncode(query) + "&count=" + count;
    if (!string.IsNullOrEmpty(country)) url += "&country=" + WebUtility.UrlEncode(country);
    if (!string.IsNullOrEmpty(language)) url += "&search_lang=" + WebUtility.UrlEncode(language);
    using var req = new HttpRequestMessage(HttpMethod.Get, url);
    req.Headers.Add("Accept", "application/json");
    req.Headers.Add("X-Subscription-Token", config.ApiKey);
    using var timer = CancellationTokenSource.CreateLinkedTokenSource(cancel);
    timer.CancelAfter(config.TimeoutMs);
    using var response = await client.SendAsync(req, timer.Token);
    var content = await response.Content.ReadAsStringAsync(timer.Token);
    int status = (int)response.StatusCode;
    if (!response.IsSuccessStatusCode) throw new BraveWebSearchError($"Brave web search failed ({status}): " + content[..Math.Min(200, content.Length)], status);
    JsonNode? data;
    try { data = JsonNode.Parse(content); }
    catch (JsonException) { throw new BraveWebSearchError($"Brave returned {status} with a non-JSON body.", status); }
    var results = new JsonArray();
    foreach (var item in data?["web"]?["results"] as JsonArray ?? [])
    {
      var result = new JsonObject { ["title"] = item?["title"]?.ToString() ?? "", ["url"] = item?["url"]?.ToString() ?? "" };
      if (item?["description"]?.ToString() is { Length: > 0 } description) result["description"] = description;
      results.Add(result);
    }
    return new JsonObject { ["query"] = data?["query"]?["original"]?.ToString() ?? query, ["results"] = results };
  }
}
