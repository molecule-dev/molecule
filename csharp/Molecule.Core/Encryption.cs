using Molecule.Core.Delegates;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

namespace Molecule.Core;

public sealed class WebCryptoAes(string key, int keyVersion = 1, IEnumerable<(int Version, string Key)>? priorKeys = null, string algorithm = "aes-256-gcm")
  : AesKeyRing(key, keyVersion, priorKeys, true, algorithm);

public abstract class AesKeyRing : IEncryptionProvider
{
  private readonly Dictionary<int, byte[]> keys = new();
  private readonly bool web;
  private int current;
  private readonly Lock gate = new();
  private protected AesKeyRing(string key, int version, IEnumerable<(int Version, string Key)>? prior, bool webCrypto, string algorithm = "aes-256-gcm")
  {
    web = webCrypto;
    if (algorithm != "aes-256-gcm") throw new ArgumentException("The Web Crypto encryption bond supports AES-256-GCM.");
    current = version;
    if (web) Validate(version);
    var active = Decode(key, "key");
    Validate(version);
    foreach (var (v, k) in prior ?? [])
    {
      if (web) Validate(v, true);
      if (web && (v == version || keys.ContainsKey(v))) throw new ArgumentException("Duplicate AES key version.");
      var value = Decode(k, $"priorKeys[v{v}]");
      Validate(v, true);
      if (v == version) throw new ArgumentException($"priorKeys[v{v}] names the current keyVersion; prior versions must differ.");
      keys[v] = value;
    }
    keys[current] = active;
  }
  void Validate(int version, bool prior = false)
  {
    if (version is < 0 or > 65535) throw new ArgumentException(web ? "AES key version must be an integer from 0 to 65535." : prior ? $"priorKeys versions must be integers from 0 to 65535 (got {version})." : $"keyVersion must be an integer from 0 to 65535 (got {version}).");
  }
  byte[] Decode(string value, string label)
  {
    if (value.Length != 64 || !value.All(char.IsAsciiHexDigit)) throw new ArgumentException(web ? "AES-256-GCM requires a 64-digit hexadecimal key." : $"Invalid AES {label}: expected exactly 64 hex characters (a 256-bit key); got {value.Length} character(s). Generate one with `openssl rand -hex 32`.");
    return Convert.FromHexString(value);
  }
  private protected (int, byte[]) Active() { lock (gate) return (current, keys[current]); }
  private protected byte[]? Resolve(int version) { lock (gate) return keys.GetValueOrDefault(version); }
  internal static string Missing(int version) => $"No encryption key available for key version {version}; seed it via priorKeys or do not prune it before re-encrypting its ciphertext";
  private protected int[] Prune(IEnumerable<int>? keep)
  {
    lock (gate)
    {
      var removed = keys.Keys.Except(keep ?? []).Where(v => v != current).ToArray();
      foreach (var v in removed) keys.Remove(v);
      return removed;
    }
  }
  public Task RotateKey(string oldKey, string newKey)
  {
    lock (gate)
    {
      var nextKey = web ? null : Decode(newKey, "newKey");
      if ((!web && (oldKey.Length != 64 || !oldKey.All(char.IsAsciiHexDigit))) || !CryptographicOperations.FixedTimeEquals(keys[current], Decode(oldKey, "oldKey")))
        throw new CryptographicException(web ? "Old key does not match the current key." : "Old key does not match the current encryption key");
      var next = keys.Keys.Max() + 1;
      if (!web && next > 65535) throw new InvalidOperationException("rotateKey: no key version left below 65536; prune old versions first.");
      Validate(next);
      keys[next] = nextKey ?? Decode(newKey, "newKey");
      current = next;
      return Task.CompletedTask;
    }
  }
  public Task<string> Hash(string data) => Task.FromResult(Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(data))));
  public async Task<bool> Verify(string data, string hashed)
  {
    var computed = Encoding.UTF8.GetBytes(await Hash(data));
    var given = Encoding.UTF8.GetBytes(hashed);
    return computed.Length == given.Length && CryptographicOperations.FixedTimeEquals(computed, given);
  }
  public Task<string> Encrypt(string plaintext, string? context = null)
  {
    var (version, key) = Active();
    using var cipher = new AesGcm(key, 16);
    var nonce = RandomNumberGenerator.GetBytes(12);
    var tag = new byte[16];
    var input = Encoding.UTF8.GetBytes(plaintext);
    var output = new byte[input.Length];
    cipher.Encrypt(nonce, input, output, tag, Encoding.UTF8.GetBytes(context ?? ""));
    return Task.FromResult($"v{version}:{Convert.ToHexStringLower(nonce)}:{Convert.ToHexStringLower(tag)}:{Convert.ToHexStringLower(output)}");
  }
  public Task<string> Decrypt(string ciphertext, string? context = null)
  {
    var p = ciphertext.Split(':');
    if (web && (p.Length != 4 || p[0].Length > 6 || !Regex.IsMatch(p[0], @"\Av[0-9]+\z") || p[1].Length != 24 || p[2].Length != 32 || p[3].Length % 2 != 0 || p.Skip(1).Any(s => !s.All(char.IsAsciiHexDigitLower)))) throw new FormatException("Invalid AES ciphertext format.");
    if (p.Length != 4) throw new FormatException("Invalid ciphertext format");
    if (!Regex.IsMatch(p[0], @"\Av[0-9]+\z") || !int.TryParse(p[0].AsSpan(1), out var version)) throw new FormatException("Invalid ciphertext format: missing or malformed key version prefix");
    var key = Resolve(version) ?? throw new CryptographicException(web ? "The ciphertext key version is unavailable." : Missing(version));
    using var cipher = new AesGcm(key, 16);
    var body = Convert.FromHexString(p[3]);
    var plain = new byte[body.Length];
    cipher.Decrypt(Convert.FromHexString(p[1]), body, Convert.FromHexString(p[2]), plain, Encoding.UTF8.GetBytes(context ?? ""));
    return Task.FromResult(Encoding.UTF8.GetString(web && plain.AsSpan().StartsWith(Encoding.UTF8.Preamble) ? plain.AsSpan(3) : plain));
  }
}
