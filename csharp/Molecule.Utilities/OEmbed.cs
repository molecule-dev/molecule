using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Utilities;

public sealed record OEmbedProvider(string Name, Regex Match, string Endpoint);

public interface IOEmbedCache
{
  Task<JsonObject?> GetAsync(string key);
  Task SetAsync(string key, JsonObject value, long? ttlMs = null);
}

public sealed record OEmbedOptions(
  HttpMessageHandler? Handler = null,
  string? UserAgent = null,
  int TimeoutMs = 5_000,
  int MaxBodyBytes = 262_144,
  int MaxRedirects = 5,
  IOEmbedCache? Cache = null,
  long CacheTtlMs = 600_000,
  bool AllowPrivateNetworks = false,
  IReadOnlyList<OEmbedProvider>? Providers = null,
  int? MaxWidth = null,
  int? MaxHeight = null,
  HostLookup? DnsLookup = null);

public sealed class OEmbedException(string code, string message, string url) : Exception(message)
{
  public string Code { get; } = code;
  public string Url { get; } = url;
}

public static partial class OEmbed
{
  public const string DefaultUserAgent = "Mozilla/5.0 (compatible; oEmbedBot/1.0)";

  private static readonly HashSet<string> ValidTypes = new(StringComparer.Ordinal)
  {
    "photo", "video", "link", "rich"
  };

  private static readonly string[] NumericKeys =
    ["width", "height", "thumbnail_width", "thumbnail_height", "cache_age"];

  public static readonly IReadOnlyList<OEmbedProvider> BuiltinProviders =
  [
    new("YouTube", new Regex(@"^https?://(?:www\.)?youtube\.com/(?:watch\?|embed/|shorts/|playlist\?)", RegexOptions.IgnoreCase | RegexOptions.Compiled), "https://www.youtube.com/oembed?format=json"),
    new("YouTube", new Regex(@"^https?://youtu\.be/", RegexOptions.IgnoreCase | RegexOptions.Compiled), "https://www.youtube.com/oembed?format=json"),
    new("Vimeo", new Regex(@"^https?://(?:www\.)?vimeo\.com/(?:\d+|channels/|groups/)", RegexOptions.IgnoreCase | RegexOptions.Compiled), "https://vimeo.com/api/oembed.json"),
    new("Twitter", new Regex(@"^https?://(?:www\.)?(?:twitter\.com|x\.com)/[^/]+/status/\d+", RegexOptions.IgnoreCase | RegexOptions.Compiled), "https://publish.twitter.com/oembed?format=json"),
    new("SoundCloud", new Regex(@"^https?://(?:www\.)?soundcloud\.com/", RegexOptions.IgnoreCase | RegexOptions.Compiled), "https://soundcloud.com/oembed?format=json"),
    new("Spotify", new Regex(@"^https?://open\.spotify\.com/(?:track|album|artist|playlist|episode|show)/", RegexOptions.IgnoreCase | RegexOptions.Compiled), "https://open.spotify.com/oembed"),
    new("CodePen", new Regex(@"^https?://codepen\.io/[^/]+/(?:pen|details|full)/", RegexOptions.IgnoreCase | RegexOptions.Compiled), "https://codepen.io/api/oembed?format=json")
  ];

  [GeneratedRegex(@"</head\s*>", RegexOptions.IgnoreCase)]
  private static partial Regex HeadEndRegex();

  [GeneratedRegex(@"<link\s[^>]*?type\s*=\s*[""']application/json\+oembed[""'][^>]*>", RegexOptions.IgnoreCase)]
  private static partial Regex OembedLinkRegex();

  [GeneratedRegex(@"href\s*=\s*[""']([^""']+)[""']", RegexOptions.IgnoreCase)]
  private static partial Regex HrefRegex();

  [GeneratedRegex(@"<script\b[^>]*>[\s\S]*?</script\s*>", RegexOptions.IgnoreCase)]
  private static partial Regex ScriptBlockRegex();

  [GeneratedRegex(@"<script\b[^>]*\/?>", RegexOptions.IgnoreCase)]
  private static partial Regex ScriptTagRegex();

  [GeneratedRegex(@"\s+on[a-z]+\s*=\s*""[^""]*""", RegexOptions.IgnoreCase)]
  private static partial Regex OnAttrDoubleRegex();

  [GeneratedRegex(@"\s+on[a-z]+\s*=\s*'[^']*'", RegexOptions.IgnoreCase)]
  private static partial Regex OnAttrSingleRegex();

  [GeneratedRegex(@"\s+on[a-z]+\s*=\s*[^\s>]+", RegexOptions.IgnoreCase)]
  private static partial Regex OnAttrBareRegex();

  [GeneratedRegex(@"(\s(?:href|src)\s*=\s*)([""'])\s*javascript:[^""']*\2", RegexOptions.IgnoreCase)]
  private static partial Regex JsUrlQuotedRegex();

  [GeneratedRegex(@"(\s(?:href|src)\s*=\s*)javascript:[^\s>]+", RegexOptions.IgnoreCase)]
  private static partial Regex JsUrlBareRegex();

  [GeneratedRegex(@"^\d+$")]
  private static partial Regex DigitsOnlyRegex();

  public static OEmbedProvider? FindProvider(string url, IReadOnlyList<OEmbedProvider>? providers = null)
  {
    if (providers != null)
      foreach (var p in providers)
        if (p.Match.IsMatch(url)) return p;
    foreach (var p in BuiltinProviders)
      if (p.Match.IsMatch(url)) return p;
    return null;
  }

  public static string BuildProviderEndpoint(OEmbedProvider provider, string targetUrl, int? maxWidth = null, int? maxHeight = null)
  {
    var sep = provider.Endpoint.Contains('?') ? "&" : "?";
    List<string> parts = [$"url={Uri.EscapeDataString(targetUrl)}"];
    if (maxWidth.HasValue) parts.Add($"maxwidth={maxWidth.Value.ToString(CultureInfo.InvariantCulture)}");
    if (maxHeight.HasValue) parts.Add($"maxheight={maxHeight.Value.ToString(CultureInfo.InvariantCulture)}");
    return $"{provider.Endpoint}{sep}{string.Join('&', parts)}";
  }

  public static string? DiscoverOembedUrl(string html, string baseUrl)
  {
    var match = HeadEndRegex().Match(html);
    var head = match.Success && match.Index > 0 ? html[..match.Index] : (html.Length > 262_144 ? html[..262_144] : html);
    var tag = OembedLinkRegex().Match(head);
    if (!tag.Success) return null;
    var hrefMatch = HrefRegex().Match(tag.Value);
    if (!hrefMatch.Success || hrefMatch.Groups[1].Value.Length == 0) return null;
    var href = hrefMatch.Groups[1].Value
      .Replace("&amp;", "&", StringComparison.Ordinal)
      .Replace("&lt;", "<", StringComparison.Ordinal)
      .Replace("&gt;", ">", StringComparison.Ordinal)
      .Replace("&quot;", "\"", StringComparison.Ordinal)
      .Replace("&#39;", "'", StringComparison.Ordinal)
      .Replace("&apos;", "'", StringComparison.Ordinal)
      .Replace("&nbsp;", " ", StringComparison.Ordinal)
      .Trim();
    if (href.Length == 0) return null;
    if (!Uri.TryCreate(baseUrl, UriKind.Absolute, out var baseUri)) return null;
    return Uri.TryCreate(baseUri, href, out var resolved) ? resolved.AbsoluteUri : null;
  }

  public static string SanitizeHtml(string? html)
  {
    if (string.IsNullOrEmpty(html)) return "";
    var outStr = ScriptBlockRegex().Replace(html, "");
    outStr = ScriptTagRegex().Replace(outStr, "");
    outStr = OnAttrDoubleRegex().Replace(outStr, "");
    outStr = OnAttrSingleRegex().Replace(outStr, "");
    outStr = OnAttrBareRegex().Replace(outStr, "");
    outStr = JsUrlQuotedRegex().Replace(outStr, "$1$2about:blank$2");
    outStr = JsUrlBareRegex().Replace(outStr, "$1about:blank");
    return outStr;
  }

  public static Uri ValidateUrl(string rawUrl, bool allowPrivate)
  {
    if (!Uri.TryCreate(rawUrl, UriKind.Absolute, out var parsed) || string.IsNullOrEmpty(parsed.Scheme))
      throw new OEmbedException("invalid-url", $"Invalid URL: {rawUrl}", rawUrl);
    if (parsed.Scheme is not ("http" or "https"))
      throw new OEmbedException("unsupported-protocol", $"Unsupported URL protocol: {parsed.Scheme}:", rawUrl);
    if (!allowPrivate && SsrfGuard.IsPrivateHost(parsed.Host))
      throw new OEmbedException("private-network-blocked", $"Refusing to fetch private/loopback host: {parsed.Host}", rawUrl);
    return parsed;
  }

  private static async Task<(string Body, string FinalUrl, string ContentType)> FetchTextAsync(
    string inputUrl,
    OEmbedOptions options,
    string accept,
    string[] acceptedContentTypes,
    int maxBodyBytes)
  {
    var userAgent = options.UserAgent ?? DefaultUserAgent;
    var currentUrl = ValidateUrl(inputUrl, options.AllowPrivateNetworks).AbsoluteUri;
    var redirects = 0;

    var disposeHandler = options.Handler is null;
    var handler = options.Handler ?? SsrfGuard.CreatePinnedHandler(options.AllowPrivateNetworks);
    using var client = new HttpClient(handler, disposeHandler) { Timeout = Timeout.InfiniteTimeSpan };
    using var cts = new CancellationTokenSource(options.TimeoutMs);

    while (true)
    {
      if (!options.AllowPrivateNetworks)
      {
        var currentHost = new Uri(currentUrl).Host;
        if (await SsrfGuard.IsHostBlockedAsync(currentHost, options.DnsLookup))
          throw new OEmbedException("private-network-blocked", $"Refusing to fetch private/loopback host: {currentHost}", currentUrl);
      }

      HttpResponseMessage response;
      try
      {
        using var req = new HttpRequestMessage(HttpMethod.Get, currentUrl);
        req.Headers.TryAddWithoutValidation("User-Agent", userAgent);
        req.Headers.TryAddWithoutValidation("Accept", accept);
        req.Headers.TryAddWithoutValidation("Accept-Language", "en;q=0.9, *;q=0.5");
        response = await client.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, cts.Token);
      }
      catch (OperationCanceledException) when (cts.IsCancellationRequested)
      {
        throw new OEmbedException("timeout", $"Request timed out after {options.TimeoutMs}ms", currentUrl);
      }
      catch (Exception ex)
      {
        throw new OEmbedException("fetch-failed", $"Fetch failed: {ex.Message}", currentUrl);
      }

      using (response)
      {
        var status = (int)response.StatusCode;
        if (status is >= 300 and < 400)
        {
          var location = response.Headers.Location?.OriginalString
            ?? (response.Headers.TryGetValues("Location", out var vals) ? vals.FirstOrDefault() : null);
          if (string.IsNullOrEmpty(location))
            throw new OEmbedException("http-error", $"HTTP {status} without Location header", currentUrl);
          if (redirects >= options.MaxRedirects)
            throw new OEmbedException("too-many-redirects", $"Exceeded {options.MaxRedirects} redirects", currentUrl);
          if (!Uri.TryCreate(new Uri(currentUrl), location, out var nextUri))
            throw new OEmbedException("http-error", $"Invalid redirect target: {location}", currentUrl);
          ValidateUrl(nextUri.AbsoluteUri, options.AllowPrivateNetworks);
          currentUrl = nextUri.AbsoluteUri;
          redirects++;
          continue;
        }

        if (status is < 200 or >= 300)
          throw new OEmbedException("http-error", $"HTTP {status}", currentUrl);

        var rawCt = response.Content.Headers.ContentType?.MediaType?.ToLowerInvariant() ?? "";
        if (!acceptedContentTypes.Any(t => rawCt.StartsWith(t, StringComparison.Ordinal)))
          throw new OEmbedException("unsupported-content-type", $"Unsupported content-type: {(rawCt.Length == 0 ? "(none)" : rawCt)}", currentUrl);

        var body = await SsrfGuard.ReadTruncatedAsync(response, maxBodyBytes, cts.Token);
        return (body, currentUrl, rawCt);
      }
    }
  }

  private static JsonObject ParseOembed(string raw, string sourceUrl)
  {
    JsonNode? parsed;
    try
    {
      parsed = JsonNode.Parse(raw);
    }
    catch
    {
      throw new OEmbedException("invalid-oembed-payload", "oEmbed payload is not valid JSON", sourceUrl);
    }

    if (parsed is not JsonObject obj)
      throw new OEmbedException("invalid-oembed-payload", "oEmbed payload is not a JSON object", sourceUrl);

    var typeNode = obj["type"];
    var typeStr = typeNode?.GetValueKind() == JsonValueKind.String ? typeNode.GetValue<string>() : null;
    if (typeStr is null || !ValidTypes.Contains(typeStr))
      throw new OEmbedException("invalid-oembed-payload", $"oEmbed payload has invalid type: {typeNode?.ToJsonString() ?? "undefined"}", sourceUrl);

    var version = obj["version"]?.GetValueKind() == JsonValueKind.String ? obj["version"]!.GetValue<string>() : "1.0";
    obj["type"] = typeStr;
    obj["version"] = version;

    if (obj.TryGetPropertyValue("html", out var htmlNode))
    {
      if (htmlNode?.GetValueKind() == JsonValueKind.String)
        obj["html"] = SanitizeHtml(htmlNode.GetValue<string>());
      else
        obj.Remove("html");
    }

    foreach (var key in NumericKeys)
    {
      if (obj[key]?.GetValueKind() == JsonValueKind.String)
      {
        var s = obj[key]!.GetValue<string>();
        if (DigitsOnlyRegex().IsMatch(s) && int.TryParse(s, NumberStyles.None, CultureInfo.InvariantCulture, out var n))
          obj[key] = n;
      }
    }

    return obj;
  }

  public static async Task<JsonObject> FetchAsync(string url, OEmbedOptions? options = null)
  {
    options ??= new OEmbedOptions();
    if (options.Cache != null)
    {
      var cached = await options.Cache.GetAsync(url);
      if (cached != null) return cached;
    }

    ValidateUrl(url, options.AllowPrivateNetworks);

    string endpointUrl;
    var provider = FindProvider(url, options.Providers);
    if (provider != null)
    {
      endpointUrl = BuildProviderEndpoint(provider, url, options.MaxWidth, options.MaxHeight);
    }
    else
    {
      var html = await FetchTextAsync(
        url,
        options,
        "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1",
        ["text/html", "application/xhtml+xml"],
        options.MaxBodyBytes == 262_144 ? 1_048_576 : options.MaxBodyBytes);

      var discovered = DiscoverOembedUrl(html.Body, html.FinalUrl);
      if (string.IsNullOrEmpty(discovered))
        throw new OEmbedException("no-oembed-endpoint", "No oEmbed discovery link found on page", url);

      if (options.MaxWidth.HasValue || options.MaxHeight.HasValue)
      {
        if (Uri.TryCreate(discovered, UriKind.Absolute, out var u))
        {
          var ub = new UriBuilder(u);
          var q = System.Web.HttpUtility.ParseQueryString(ub.Query);
          if (options.MaxWidth.HasValue) q["maxwidth"] = options.MaxWidth.Value.ToString(CultureInfo.InvariantCulture);
          if (options.MaxHeight.HasValue) q["maxheight"] = options.MaxHeight.Value.ToString(CultureInfo.InvariantCulture);
          ub.Query = q.ToString();
          endpointUrl = ub.Uri.AbsoluteUri;
        }
        else
        {
          endpointUrl = discovered;
        }
      }
      else
      {
        endpointUrl = discovered;
      }
    }

    var json = await FetchTextAsync(
      endpointUrl,
      options,
      "application/json,*/*;q=0.1",
      ["application/json", "text/javascript", "application/javascript"],
      options.MaxBodyBytes);

    var response = ParseOembed(json.Body, endpointUrl);
    if (options.Cache != null)
      await options.Cache.SetAsync(url, response, options.CacheTtlMs);
    return response;
  }
}
