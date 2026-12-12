using System.Buffers.Binary;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Molecule.Core.Delegates;
using QRCoder;
namespace Molecule.Core;

public sealed class Totp(TimeProvider clock) : ITwoFactorProvider
{
  private const string Alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  public string GenerateSecret() => RandomNumberGenerator.GetString(Alphabet, 32);

  public Task<JsonElement> GetUrls(JsonElement input)
  {
    static string Component(string raw) => Uri.EscapeDataString(raw).Replace("%21", "!").Replace("%27", "'").Replace("%28", "(").Replace("%29", ")").Replace("%2A", "*");
    var service = Component(input.GetProperty("service").GetString()!);
    var label = Component(input.GetProperty("username").GetString()!);
    var keyUrl = $"otpauth://totp/{service}:{label}?secret={Component(input.GetProperty("secret").GetString()!)}&issuer={service}";
    using var code = QRCodeGenerator.GenerateQrCode(keyUrl, QRCodeGenerator.ECCLevel.M);
    using var png = new PngByteQRCode(code);
    var QRImageUrl = "data:image/png;base64," + Convert.ToBase64String(png.GetGraphic(4));
    return Task.FromResult(JsonSerializer.SerializeToElement(new { keyUrl, QRImageUrl }));
  }

  private static byte[] Decode(string? secret)
  {
    static FormatException Bad(string reason) => new($"Stored 2FA secret {reason} — the record is corrupted; re-run setup.");
    if (string.IsNullOrEmpty(secret)) throw Bad("is missing");
    var raw = secret.TrimEnd('=');
    const string invalid = "is not valid base32";
    if (raw.Length % 8 is 1 or 3 or 6) throw Bad(invalid);
    if (raw.Length > 103) throw Bad("exceeds the maximum supported length");
    var bytes = new byte[raw.Length * 5 / 8];
    int value = 0, bits = 0, index = 0;
    foreach (char c in raw)
    {
      int n = Alphabet.IndexOf(char.ToUpperInvariant(c));
      if (n < 0) throw Bad(invalid);
      value = (value << 5) | n;
      bits += 5;
      if (bits >= 8) { bits -= 8; bytes[index++] = (byte)(value >> bits); }
    }
    if ((value & ((1 << bits) - 1)) != 0) throw Bad(invalid);
    if (bytes.Length < 10) throw Bad("is too short (minimum 10 bytes / 16 base32 characters)");
    return bytes;
  }
  private static bool Matches(byte[] secret, long step, byte[] token)
  {
    Span<byte> counter = stackalloc byte[8];
    BinaryPrimitives.WriteInt64BigEndian(counter, step);
    // RFC 6238 defaults to the HMAC-SHA1 HOTP construction.
    var hash = HMACSHA1.HashData(secret, counter);
    int truncated = BinaryPrimitives.ReadInt32BigEndian(hash.AsSpan(hash[^1] & 15)) & int.MaxValue;
    return CryptographicOperations.FixedTimeEquals(token, Encoding.ASCII.GetBytes((truncated % 1000000).ToString("D6", System.Globalization.CultureInfo.InvariantCulture)));
  }
  public Task<JsonElement> Verify(JsonElement input)
  {
    static Task<JsonElement> Result(object data) => Task.FromResult(JsonSerializer.SerializeToElement(data));
    var raw = input.TryGetProperty("token", out var field) && field.ValueKind == JsonValueKind.String ? field.GetString()! : "";
    var token = new string(raw.Where(c => !char.IsWhiteSpace(c) && c != '\uFEFF').ToArray());
    if (token.Length != 6 || !token.All(char.IsAsciiDigit)) return Result(new { valid = false, reason = "format" });
    var secret = Decode(input.TryGetProperty("secret", out var key) ? key.GetString() : null);
    try
    {
      var now = clock.GetUtcNow().ToUnixTimeSeconds();
      var cursor = input.TryGetProperty("afterTimeStep", out var last) && last.ValueKind == JsonValueKind.Number && last.TryGetInt64(out long step) && step >= 0 ? step : -1;
      int before = 60, after = 30;
      if (input.TryGetProperty("epochTolerance", out var tolerance) && tolerance.ValueKind == JsonValueKind.Array) { before = tolerance[0].GetInt32(); after = tolerance[1].GetInt32(); }
      if (before < 0 || after < 0 || before > 2970 || after > 2970) throw new ArgumentOutOfRangeException(nameof(input));
      var digits = Encoding.ASCII.GetBytes(token);
      bool replay = false;
      for (long current = (now - before) / 30; current <= (now + after) / 30; current++)
      {
        if (!Matches(secret, current, digits)) continue;
        if (current > cursor) return Result(new { valid = true, timeStep = current });
        replay = true;
      }
      return replay ? Result(new { valid = false, reason = "replay" }) : Result(new { valid = false });
    }
    finally { CryptographicOperations.ZeroMemory(secret); }
  }
}
