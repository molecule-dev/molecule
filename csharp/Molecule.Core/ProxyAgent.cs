using System.Collections.Concurrent;
using System.Net;

namespace Molecule.Core;

public sealed record ProxyAgentOptions(bool KeepAlive = true);

public sealed record ProxyAgents(SocketsHttpHandler? HttpAgent = null, SocketsHttpHandler? HttpsAgent = null);

public static class ProxyAgent
{
  private static readonly ConcurrentDictionary<string, SocketsHttpHandler> Cache = new(StringComparer.Ordinal);

  private static string? Env(Func<string, string?>? getEnv, string lower, string upper)
  {
    var lookup = getEnv ?? Environment.GetEnvironmentVariable;
    return lookup(lower) ?? lookup(upper);
  }

  private static int DefaultPort(string scheme) => scheme switch
  {
    "http" or "ws" => 80,
    "https" or "wss" => 443,
    "ftp" => 21,
    "gopher" => 70,
    _ => 0,
  };

  public static string? GetProxyUrl(string targetUrl, Func<string, string?>? getEnv = null)
  {
    if (!Uri.TryCreate(targetUrl, UriKind.Absolute, out var uri)) return null;
    var scheme = uri.Scheme.ToLowerInvariant();
    if (scheme.Length == 0 || string.IsNullOrEmpty(uri.Host)) return null;
    var host = uri.Host.Trim('[', ']').ToLowerInvariant();
    var port = uri.IsDefaultPort ? DefaultPort(scheme) : uri.Port;
    if (!ShouldProxyHost(host, port, getEnv)) return null;

    var proxy = Env(getEnv, $"{scheme}_proxy", $"{scheme.ToUpperInvariant()}_PROXY");
    if (string.IsNullOrEmpty(proxy)) proxy = Env(getEnv, "all_proxy", "ALL_PROXY");
    if (string.IsNullOrEmpty(proxy)) return null;
    if (!proxy.Contains("://", StringComparison.Ordinal)) proxy = $"{scheme}://{proxy}";
    return proxy;
  }

  private static bool ShouldProxyHost(string hostname, int port, Func<string, string?>? getEnv)
  {
    var noProxy = (Env(getEnv, "no_proxy", "NO_PROXY") ?? "").ToLowerInvariant();
    if (string.IsNullOrEmpty(noProxy)) return true;
    if (noProxy == "*") return false;
    foreach (var raw in noProxy.Split(','))
    {
      var entry = raw.Trim();
      if (entry.Length == 0) continue;
      if (entry == "*") return false;
      string entryHost;
      int entryPort = 0;
      if (entry.StartsWith('['))
      {
        var close = entry.IndexOf(']');
        if (close < 0) continue;
        entryHost = entry[1..close];
        if (close + 2 < entry.Length && entry[close + 1] == ':')
          int.TryParse(entry[(close + 2)..], out entryPort);
      }
      else
      {
        var colon = entry.LastIndexOf(':');
        if (colon > 0 && int.TryParse(entry[(colon + 1)..], out var parsedPort))
        {
          entryHost = entry[..colon];
          entryPort = parsedPort;
        }
        else
        {
          entryHost = entry;
        }
      }
      if (entryPort != 0 && entryPort != port) continue;
      if (entryHost.StartsWith('.')) entryHost = entryHost[1..];
      if (entryHost.StartsWith("*.", StringComparison.Ordinal)) entryHost = entryHost[2..];
      if (entryHost.Length == 0) continue;
      if (hostname == entryHost || hostname.EndsWith("." + entryHost, StringComparison.Ordinal))
        return false;
    }
    return true;
  }

  public static bool ShouldProxy(string targetUrl, Func<string, string?>? getEnv = null) =>
    GetProxyUrl(targetUrl, getEnv) is not null;

  public static SocketsHttpHandler? GetProxyAgent(string targetUrl, ProxyAgentOptions? options = null, Func<string, string?>? getEnv = null)
  {
    var proxyUrl = GetProxyUrl(targetUrl, getEnv);
    if (string.IsNullOrEmpty(proxyUrl)) return null;
    var keepAlive = options?.KeepAlive ?? true;
    var secure = targetUrl.StartsWith("https:", StringComparison.Ordinal);
    var key = $"{proxyUrl}|{(secure ? "https" : "http")}|{keepAlive}";
    return Cache.GetOrAdd(key, _ => new SocketsHttpHandler
    {
      Proxy = new WebProxy(proxyUrl),
      UseProxy = true,
      PooledConnectionLifetime = keepAlive ? TimeSpan.FromMinutes(2) : TimeSpan.Zero,
    });
  }

  public static ProxyAgents? GetProxyAgents(string targetUrl, ProxyAgentOptions? options = null, Func<string, string?>? getEnv = null)
  {
    var agent = GetProxyAgent(targetUrl, options, getEnv);
    if (agent is null) return null;
    return targetUrl.StartsWith("https:", StringComparison.Ordinal)
      ? new ProxyAgents(HttpsAgent: agent)
      : new ProxyAgents(HttpAgent: agent);
  }

  public static void ResetProxyAgents()
  {
    foreach (var key in Cache.Keys.ToArray())
    {
      if (Cache.TryRemove(key, out var handler)) handler.Dispose();
    }
  }
}
