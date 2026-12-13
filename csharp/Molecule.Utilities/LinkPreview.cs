using System.Globalization;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.RegularExpressions;

namespace Molecule.Utilities;

public sealed record LinkPreviewResult(
  string Url,
  string? Title = null,
  string? Description = null,
  string? Image = null,
  string? SiteName = null,
  string? Type = "website",
  string? OembedUrl = null);

public interface ILinkPreviewCache
{
  Task<LinkPreviewResult?> GetAsync(string key);
  Task SetAsync(string key, LinkPreviewResult value, long? ttlMs = null);
}

public sealed record ResolvedAddress(string Address, int Family);

public delegate Task<IReadOnlyList<ResolvedAddress>> HostLookup(string hostname);

public sealed record GetLinkPreviewOptions(
  HttpMessageHandler? Handler = null,
  string? UserAgent = null,
  int TimeoutMs = 5_000,
  int MaxBodyBytes = 1_048_576,
  int MaxRedirects = 5,
  ILinkPreviewCache? Cache = null,
  long CacheTtlMs = 600_000,
  bool AllowPrivateNetworks = false,
  IReadOnlyList<string>? AcceptedContentTypes = null,
  HostLookup? DnsLookup = null);

public sealed class LinkPreviewException(string code, string message, string url) : Exception(message)
{
  public string Code { get; } = code;
  public string Url { get; } = url;
}

public static partial class SsrfGuard
{
  [GeneratedRegex(@"^\d{1,3}(?:\.\d{1,3}){3}$")]
  private static partial Regex Ipv4Regex();

  [GeneratedRegex(@"^::(?:ffff:)?(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$")]
  private static partial Regex Ipv4MappedDottedRegex();

  [GeneratedRegex(@"^::(?:ffff:)?(?:0:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$")]
  private static partial Regex Ipv4MappedHexRegex();

  public static bool IsPrivateHost(string? hostname)
  {
    if (string.IsNullOrEmpty(hostname)) return true;
    var host = hostname.ToLowerInvariant();
    if (host is "localhost" or "broadcasthost" ||
        host.EndsWith(".localhost", StringComparison.Ordinal) ||
        host.EndsWith(".local", StringComparison.Ordinal) ||
        host.EndsWith(".internal", StringComparison.Ordinal) ||
        host.EndsWith(".intranet", StringComparison.Ordinal))
      return true;

    if (Ipv4Regex().IsMatch(host)) return IsPrivateIPv4(host);

    var stripped = host.StartsWith('[') && host.EndsWith(']') ? host[1..^1] : host;
    if (stripped.Contains(':')) return IsPrivateIPv6(stripped);
    return false;
  }

  public static bool IsPrivateIPv4(string ip)
  {
    var parts = ip.Split('.');
    if (parts.Length != 4) return true;
    var nums = new int[4];
    for (var i = 0; i < 4; i++)
    {
      if (!int.TryParse(parts[i], NumberStyles.None, CultureInfo.InvariantCulture, out nums[i]) || nums[i] < 0 || nums[i] > 255)
        return true;
    }
    var a = nums[0];
    var b = nums[1];
    if (a is 0 or 10 or 127) return true;
    if (a == 169 && b == 254) return true;
    if (a == 172 && b is >= 16 and <= 31) return true;
    if (a == 192 && b is 168 or 0) return true;
    if (a == 100 && b is >= 64 and <= 127) return true;
    if (a == 198 && b is 18 or 19) return true;
    if (a >= 224) return true;
    return false;
  }

  public static bool IsPrivateIPv6(string ip)
  {
    var lower = ip.ToLowerInvariant();
    if (lower is "::1" or "::") return true;
    if (lower.StartsWith("fe8", StringComparison.Ordinal) ||
        lower.StartsWith("fe9", StringComparison.Ordinal) ||
        lower.StartsWith("fea", StringComparison.Ordinal) ||
        lower.StartsWith("feb", StringComparison.Ordinal))
      return true;
    if (lower.StartsWith("fc", StringComparison.Ordinal) || lower.StartsWith("fd", StringComparison.Ordinal))
      return true;

    var dotted = Ipv4MappedDottedRegex().Match(lower);
    if (dotted.Success) return IsPrivateIPv4(dotted.Groups[1].Value);

    var hex = Ipv4MappedHexRegex().Match(lower);
    if (hex.Success)
    {
      var hi = int.Parse(hex.Groups[1].Value, NumberStyles.HexNumber, CultureInfo.InvariantCulture);
      var lo = int.Parse(hex.Groups[2].Value, NumberStyles.HexNumber, CultureInfo.InvariantCulture);
      return IsPrivateIPv4($"{hi >> 8}.{hi & 255}.{lo >> 8}.{lo & 255}");
    }

    if (lower.StartsWith("::ffff:", StringComparison.Ordinal)) return true;
    return false;
  }

  public static bool IsPrivateAddress(string ip)
  {
    var stripped = ip.StartsWith('[') && ip.EndsWith(']') ? ip[1..^1] : ip;
    if (IPAddress.TryParse(stripped, out var parsed) && parsed.AddressFamily == AddressFamily.InterNetworkV6)
      return IsPrivateIPv6(stripped);
    return IsPrivateIPv4(stripped);
  }

  public static bool IsIpLiteral(string hostname)
  {
    var host = hostname.StartsWith('[') && hostname.EndsWith(']') ? hostname[1..^1] : hostname;
    return IPAddress.TryParse(host, out _);
  }

  public static async Task<IReadOnlyList<ResolvedAddress>> DefaultLookupAsync(string hostname)
  {
    var addrs = await Dns.GetHostAddressesAsync(hostname);
    return addrs.Select(a => new ResolvedAddress(
      a.ToString(),
      a.AddressFamily == AddressFamily.InterNetworkV6 ? 6 : 4)).ToArray();
  }

  public static async Task<bool> HostResolvesToPrivateAsync(string hostname, HostLookup? dnsLookup = null)
  {
    IReadOnlyList<ResolvedAddress> records;
    try
    {
      records = await (dnsLookup ?? DefaultLookupAsync)(hostname);
    }
    catch
    {
      return true;
    }
    if (records is null || records.Count == 0) return true;
    return records.Any(r => IsPrivateAddress(r.Address));
  }

  public static async Task<bool> IsHostBlockedAsync(string hostname, HostLookup? dnsLookup = null)
  {
    if (IsPrivateHost(hostname)) return true;
    if (IsIpLiteral(hostname)) return false;
    return await HostResolvesToPrivateAsync(hostname, dnsLookup);
  }

  internal static SocketsHttpHandler CreatePinnedHandler(bool allowPrivate)
  {
    var handler = new SocketsHttpHandler { AllowAutoRedirect = false };
    if (!allowPrivate)
    {
      handler.ConnectCallback = async (context, ct) =>
      {
        var addrs = await Dns.GetHostAddressesAsync(context.DnsEndPoint.Host, ct);
        if (addrs.Length == 0) throw new InvalidOperationException("DNS lookup returned no addresses");
        foreach (var addr in addrs)
        {
          if (IsPrivateAddress(addr.ToString()))
            throw new InvalidOperationException("Refusing to connect to a private/internal address (SSRF)");
        }
        var socket = new Socket(SocketType.Stream, ProtocolType.Tcp) { NoDelay = true };
        try
        {
          await socket.ConnectAsync(addrs[0], context.DnsEndPoint.Port, ct);
          return new NetworkStream(socket, ownsSocket: true);
        }
        catch
        {
          socket.Dispose();
          throw;
        }
      };
    }
    return handler;
  }

  internal static async Task<string> ReadTruncatedAsync(HttpResponseMessage response, int maxBytes, CancellationToken ct)
  {
    await using var stream = await response.Content.ReadAsStreamAsync(ct);
    using var ms = new MemoryStream(Math.Min(maxBytes, 65536));
    var buffer = new byte[Math.Min(maxBytes, 8192)];
    var remaining = maxBytes;
    while (remaining > 0)
    {
      var read = await stream.ReadAsync(buffer.AsMemory(0, Math.Min(buffer.Length, remaining)), ct);
      if (read == 0) break;
      ms.Write(buffer, 0, read);
      remaining -= read;
    }
    return Encoding.UTF8.GetString(ms.ToArray());
  }
}

public static partial class LinkPreview
{
  public const string DefaultUserAgent = "Mozilla/5.0 (compatible; LinkPreviewBot/1.0)";
  private static readonly string[] DefaultAcceptedContentTypes = ["text/html", "application/xhtml+xml"];

  [GeneratedRegex(@"</head\s*>", RegexOptions.IgnoreCase)]
  private static partial Regex HeadEndRegex();

  [GeneratedRegex(@"<title[^>]*>([\s\S]*?)</title>", RegexOptions.IgnoreCase)]
  private static partial Regex TitleRegex();

  [GeneratedRegex(@"<link\s[^>]*?type\s*=\s*[""']application/json\+oembed[""'][^>]*>", RegexOptions.IgnoreCase)]
  private static partial Regex OembedLinkRegex();

  [GeneratedRegex(@"href\s*=\s*[""']([^""']+)[""']", RegexOptions.IgnoreCase)]
  private static partial Regex HrefRegex();

  [GeneratedRegex(@"&#(\d+);")]
  private static partial Regex DecimalEntityRegex();

  [GeneratedRegex(@"&#x([0-9a-f]+);", RegexOptions.IgnoreCase)]
  private static partial Regex HexEntityRegex();

  private static string DecodeEntities(string raw)
  {
    var s = raw
      .Replace("&amp;", "&", StringComparison.Ordinal)
      .Replace("&lt;", "<", StringComparison.Ordinal)
      .Replace("&gt;", ">", StringComparison.Ordinal)
      .Replace("&quot;", "\"", StringComparison.Ordinal)
      .Replace("&#39;", "'", StringComparison.Ordinal)
      .Replace("&apos;", "'", StringComparison.Ordinal)
      .Replace("&nbsp;", " ", StringComparison.Ordinal);
    s = DecimalEntityRegex().Replace(s, m => char.ConvertFromUtf32(int.Parse(m.Groups[1].Value, CultureInfo.InvariantCulture)));
    s = HexEntityRegex().Replace(s, m => char.ConvertFromUtf32(int.Parse(m.Groups[1].Value, NumberStyles.HexNumber, CultureInfo.InvariantCulture)));
    return s;
  }

  private static string GetHeadRegion(string html)
  {
    var match = HeadEndRegex().Match(html);
    if (match.Success && match.Index > 0) return html[..match.Index];
    return html.Length > 262_144 ? html[..262_144] : html;
  }

  private static string? GetMetaContent(string head, string attrName, string attrValue)
  {
    var escaped = Regex.Escape(attrValue);
    var m1 = Regex.Match(head, $@"<meta\s[^>]*?{attrName}\s*=\s*[""']{escaped}[""'][^>]*?content\s*=\s*[""']([^""']*)[""']", RegexOptions.IgnoreCase);
    if (m1.Success && m1.Groups[1].Value.Length > 0) return DecodeEntities(m1.Groups[1].Value).Trim();
    var m2 = Regex.Match(head, $@"<meta\s[^>]*?content\s*=\s*[""']([^""']*)[""'][^>]*?{attrName}\s*=\s*[""']{escaped}[""']", RegexOptions.IgnoreCase);
    if (m2.Success && m2.Groups[1].Value.Length > 0) return DecodeEntities(m2.Groups[1].Value).Trim();
    return null;
  }

  private static string? GetTitle(string head)
  {
    var m = TitleRegex().Match(head);
    if (!m.Success || m.Groups[1].Value.Length == 0) return null;
    var decoded = DecodeEntities(m.Groups[1].Value).Trim();
    return decoded.Length == 0 ? null : decoded;
  }

  private static string? GetOembedUrl(string head)
  {
    var tag = OembedLinkRegex().Match(head);
    if (!tag.Success) return null;
    var href = HrefRegex().Match(tag.Value);
    if (!href.Success || href.Groups[1].Value.Length == 0) return null;
    var decoded = DecodeEntities(href.Groups[1].Value).Trim();
    return decoded.Length == 0 ? null : decoded;
  }

  public static string? ResolveUrl(string? maybeRelative, string baseUrl)
  {
    if (string.IsNullOrEmpty(maybeRelative)) return null;
    if (!Uri.TryCreate(baseUrl, UriKind.Absolute, out var baseUri)) return null;
    return Uri.TryCreate(baseUri, maybeRelative, out var resolved) ? resolved.AbsoluteUri : null;
  }

  public static LinkPreviewResult ParseHtml(string html, string finalUrl)
  {
    var head = GetHeadRegion(html);
    var ogTitle = GetMetaContent(head, "property", "og:title");
    var twitterTitle = GetMetaContent(head, "name", "twitter:title");
    var docTitle = GetTitle(head);

    var ogDescription = GetMetaContent(head, "property", "og:description");
    var twitterDescription = GetMetaContent(head, "name", "twitter:description");
    var metaDescription = GetMetaContent(head, "name", "description");

    var ogImage = GetMetaContent(head, "property", "og:image")
      ?? GetMetaContent(head, "property", "og:image:url")
      ?? GetMetaContent(head, "property", "og:image:secure_url");
    var twitterImage = GetMetaContent(head, "name", "twitter:image")
      ?? GetMetaContent(head, "name", "twitter:image:src");

    var ogSiteName = GetMetaContent(head, "property", "og:site_name");
    var ogType = GetMetaContent(head, "property", "og:type");
    var oembedUrl = GetOembedUrl(head);

    var siteName = ogSiteName;
    if (string.IsNullOrEmpty(siteName) && Uri.TryCreate(finalUrl, UriKind.Absolute, out var parsedUrl))
      siteName = parsedUrl.Host;

    return new LinkPreviewResult(
      Url: finalUrl,
      Title: ogTitle ?? twitterTitle ?? docTitle,
      Description: ogDescription ?? twitterDescription ?? metaDescription,
      Image: ResolveUrl(ogImage ?? twitterImage, finalUrl),
      SiteName: siteName,
      Type: ogType ?? "website",
      OembedUrl: ResolveUrl(oembedUrl, finalUrl));
  }

  public static Uri ValidateUrl(string rawUrl, bool allowPrivate)
  {
    if (!Uri.TryCreate(rawUrl, UriKind.Absolute, out var parsed) || string.IsNullOrEmpty(parsed.Scheme))
      throw new LinkPreviewException("invalid-url", $"Invalid URL: {rawUrl}", rawUrl);
    if (parsed.Scheme is not ("http" or "https"))
      throw new LinkPreviewException("unsupported-protocol", $"Unsupported URL protocol: {parsed.Scheme}:", rawUrl);
    if (!allowPrivate && SsrfGuard.IsPrivateHost(parsed.Host))
      throw new LinkPreviewException("private-network-blocked", $"Refusing to fetch private/loopback host: {parsed.Host}", rawUrl);
    return parsed;
  }

  public static async Task<(string Body, string FinalUrl)> FetchHtmlAsync(string inputUrl, GetLinkPreviewOptions? options = null)
  {
    options ??= new GetLinkPreviewOptions();
    var userAgent = options.UserAgent ?? DefaultUserAgent;
    var accepted = (options.AcceptedContentTypes ?? DefaultAcceptedContentTypes).Select(s => s.ToLowerInvariant()).ToArray();
    var currentUri = ValidateUrl(inputUrl, options.AllowPrivateNetworks);
    var currentUrl = currentUri.AbsoluteUri;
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
          throw new LinkPreviewException("private-network-blocked", $"Refusing to fetch private/loopback host: {currentHost}", currentUrl);
      }

      HttpResponseMessage response;
      try
      {
        using var req = new HttpRequestMessage(HttpMethod.Get, currentUrl);
        req.Headers.TryAddWithoutValidation("User-Agent", userAgent);
        req.Headers.TryAddWithoutValidation("Accept", "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1");
        req.Headers.TryAddWithoutValidation("Accept-Language", "en;q=0.9, *;q=0.5");
        response = await client.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, cts.Token);
      }
      catch (OperationCanceledException) when (cts.IsCancellationRequested)
      {
        throw new LinkPreviewException("timeout", $"Request timed out after {options.TimeoutMs}ms", currentUrl);
      }
      catch (Exception ex)
      {
        throw new LinkPreviewException("fetch-failed", $"Fetch failed: {ex.Message}", currentUrl);
      }

      using (response)
      {
        var status = (int)response.StatusCode;
        if (status is >= 300 and < 400)
        {
          var location = response.Headers.Location?.OriginalString
            ?? (response.Headers.TryGetValues("Location", out var vals) ? vals.FirstOrDefault() : null);
          if (string.IsNullOrEmpty(location))
            throw new LinkPreviewException("http-error", $"HTTP {status} without Location header", currentUrl);
          if (redirects >= options.MaxRedirects)
            throw new LinkPreviewException("too-many-redirects", $"Exceeded {options.MaxRedirects} redirects", currentUrl);
          if (!Uri.TryCreate(new Uri(currentUrl), location, out var nextUri))
            throw new LinkPreviewException("http-error", $"Invalid redirect target: {location}", currentUrl);
          ValidateUrl(nextUri.AbsoluteUri, options.AllowPrivateNetworks);
          currentUrl = nextUri.AbsoluteUri;
          redirects++;
          continue;
        }

        if (status is < 200 or >= 300)
          throw new LinkPreviewException("http-error", $"HTTP {status}", currentUrl);

        var rawCt = response.Content.Headers.ContentType?.MediaType?.ToLowerInvariant() ?? "";
        if (rawCt.Length == 0 || !accepted.Any(t => rawCt.StartsWith(t, StringComparison.Ordinal)))
          throw new LinkPreviewException("unsupported-content-type", $"Unsupported content-type: {(rawCt.Length == 0 ? "(none)" : rawCt)}", currentUrl);

        var body = await SsrfGuard.ReadTruncatedAsync(response, options.MaxBodyBytes, cts.Token);
        return (body, currentUrl);
      }
    }
  }

  public static async Task<LinkPreviewResult> GetLinkPreviewAsync(string url, GetLinkPreviewOptions? options = null)
  {
    options ??= new GetLinkPreviewOptions();
    if (options.Cache != null)
    {
      var cached = await options.Cache.GetAsync(url);
      if (cached != null) return cached;
    }

    var (body, finalUrl) = await FetchHtmlAsync(url, options);
    var preview = ParseHtml(body, finalUrl);

    if (options.Cache != null)
      await options.Cache.SetAsync(url, preview, options.CacheTtlMs);

    return preview;
  }
}
