using System.Globalization;
using System.Security.Cryptography;
using System.Text;

namespace Molecule.Core;

public interface IBreachCache
{
  Task<string?> Get(string key);
  Task Set(string key, string body, int ttlMs);
}
public sealed record BreachOptions(string ApiUrl = "https://api.pwnedpasswords.com/range", string UserAgent = "molecule-api-breach-check", bool Padding = true, IBreachCache? Cache = null, int CacheTtlMs = 60000, int TimeoutMs = 5000);
public sealed record BreachResult(bool Pwned, double Count);
public sealed class BreachCheck(HttpClient client)
{
  public static (string Prefix, string Suffix) Sha1Split(string plaintext)
  {
    // SHA-1 is required by the range protocol. Only the five-character prefix leaves the client.
    var hash = Convert.ToHexString(SHA1.HashData(Encoding.UTF8.GetBytes(plaintext)));
    return (hash[..5], hash[5..]);
  }
  public static double FindCountForSuffix(string body, string suffix)
  {
    foreach (var line in body.Split('\n'))
    {
      var colon = line.IndexOf(':');
      if (colon < 0 || !line.AsSpan(0, colon).Equals(suffix, StringComparison.OrdinalIgnoreCase)) continue;
      var count = line.AsSpan(colon + 1).Trim();
      if (count.StartsWith("+")) count = count[1..];
      var length = 0;
      while (length < count.Length && char.IsAsciiDigit(count[length])) length++;
      return double.TryParse(count[..length], NumberStyles.None, CultureInfo.InvariantCulture, out var parsed) && double.IsFinite(parsed) ? parsed : 0;
    }
    return 0;
  }
  public async Task<BreachResult> CheckPassword(string plaintext, BreachOptions? options = null, CancellationToken cancel = default)
  {
    var config = options ?? new();
    var (prefix, suffix) = Sha1Split(plaintext);
    var key = $"breach-check:{prefix}:{(config.Padding ? "padded" : "plain")}";
    var cache = config.Cache;
    var body = cache == null ? null : await cache.Get(key);
    if (body == null)
    {
      using var request = new HttpRequestMessage(HttpMethod.Get, config.ApiUrl.TrimEnd('/') + "/" + prefix);
      request.Headers.Add("User-Agent", config.UserAgent);
      if (config.Padding) request.Headers.Add("Add-Padding", "true");
      using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancel);
      timeout.CancelAfter(Math.Max(0, config.TimeoutMs));
      using var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
      timeout.CancelAfter(Timeout.Infinite);
      if (!response.IsSuccessStatusCode) throw new HttpRequestException($"breach-check: HIBP API returned {(int)response.StatusCode} {response.ReasonPhrase}");
      body = await response.Content.ReadAsStringAsync(cancel);
      if (cache != null) await cache.Set(key, body, config.CacheTtlMs);
    }
    var count = FindCountForSuffix(body, suffix);
    return new(count > 0, count);
  }
}
