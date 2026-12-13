using Microsoft.AspNetCore.WebUtilities;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Core;

public sealed record DeviceAuthToken(string Id, string DeviceId, string HashedToken, string Masked, string[] Scopes, DateTimeOffset? LastUsedAt, string? LastUsedIp, DateTimeOffset? ExpiresAt, DateTimeOffset CreatedAt, DateTimeOffset? RevokedAt, int Version);
public sealed class IssuedDeviceToken(DeviceAuthToken token, string plaintext)
{
  public DeviceAuthToken Token => token;
  public string Plaintext => plaintext;
}
public sealed class DeviceAuthTokens(DatabaseApi database, TimeProvider clock)
{
  const string Table = "device_auth_tokens";
  public const string DefaultPrefix = "dvt_";
  public const int PlaintextBytes = 32;
  public const int MaskedTailLength = 4;
  public static string GeneratePlaintextToken(string prefix = DefaultPrefix) => prefix + WebEncoders.Base64UrlEncode(RandomNumberGenerator.GetBytes(PlaintextBytes));
  public static string HashPlaintextToken(string plaintext) => Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(plaintext)));
  public static string MaskPlaintextToken(string plaintext, string? prefix = null)
  {
    var match = Regex.Match(plaintext, "^[a-z]+(?:_[a-z]+)*_");
    return (prefix ?? (match.Success ? match.Value : DefaultPrefix)) + "…" + plaintext[Math.Max(0, plaintext.Length - MaskedTailLength)..];
  }
  public static bool ConstantTimeEqual(string a, string b)
  {
    var x = Encoding.UTF8.GetBytes(a); var y = Encoding.UTF8.GetBytes(b);
    var same = x.Length == y.Length;
    var n = Math.Max(x.Length, y.Length);
    Array.Resize(ref x, n); Array.Resize(ref y, n);
    return CryptographicOperations.FixedTimeEquals(x, y) & same;
  }
  static DeviceAuthToken Normalize(JsonObject row)
  {
    string? Field(string key) => row[key]?.ToString();
    DateTimeOffset? Stamp(string key) => Field(key) is { } raw ? DateTimeOffset.Parse(raw, System.Globalization.CultureInfo.InvariantCulture, System.Globalization.DateTimeStyles.AssumeUniversal) : null;
    string[] scopes = [];
    try
    {
      var parsed = row["scopes"] as JsonArray ?? JsonNode.Parse(Field("scopes") ?? "[]") as JsonArray;
      if (parsed != null) scopes = parsed.Select(s => s?.ToString() ?? "null").ToArray();
    }
    catch (JsonException) { }
    return new(Field("id")!, Field("device_id")!, Field("hashed_token")!, Field("masked")!, scopes, Stamp("last_used_at"), Field("last_used_ip"), Stamp("expires_at"), Stamp("created_at") ?? DateTimeOffset.UnixEpoch, Stamp("revoked_at"), 1);
  }
  public async Task<IssuedDeviceToken> IssueToken(string deviceId, string[]? scopes = null, DateTimeOffset? expiresAt = null, string prefix = DefaultPrefix)
  {
    var plaintext = GeneratePlaintextToken(prefix);
    var result = await database.Create(Table, new JsonObject
    {
      ["device_id"] = deviceId,
      ["hashed_token"] = HashPlaintextToken(plaintext),
      ["masked"] = MaskPlaintextToken(plaintext, prefix),
      ["scopes"] = JsonSerializer.SerializeToNode(scopes ?? []),
      ["last_used_at"] = null,
      ["last_used_ip"] = null,
      ["expires_at"] = expiresAt,
      ["revoked_at"] = null,
      ["version"] = 1
    });
    return new(Normalize(result.Data ?? throw new InvalidOperationException("Failed to issue device auth token")), plaintext);
  }
  static object[] Where(string field, string value) => [new { field, @operator = "=", value }];
  public async Task<DeviceAuthToken?> VerifyToken(string? plaintext)
  {
    var hash = HashPlaintextToken(plaintext ?? "");
    var row = await database.FindOne(Table, JsonSerializer.SerializeToElement(Where("hashed_token", hash)));
    if (row == null || !ConstantTimeEqual(row["hashed_token"]!.ToString(), hash)) return null;
    var token = Normalize(row);
    return token.RevokedAt != null || token.ExpiresAt <= clock.GetUtcNow() ? null : token;
  }
  public Task RevokeToken(string id) => database.UpdateById(Table, id, new JsonObject { ["revoked_at"] = clock.GetUtcNow() });
  public Task RecordTokenUse(string id, string? ip = null)
  {
    var changes = new JsonObject { ["last_used_at"] = clock.GetUtcNow() };
    if (!string.IsNullOrEmpty(ip)) changes["last_used_ip"] = ip;
    return database.UpdateById(Table, id, changes);
  }
  public async Task<DeviceAuthToken[]> ListTokens(string deviceId)
  {
    var rows = await database.FindMany(Table, JsonSerializer.SerializeToElement(new { where = Where("device_id", deviceId), orderBy = new[] { new { field = "created_at", direction = "desc" } } }));
    return rows.Select(row => Normalize(row!.AsObject())).ToArray();
  }
  public async Task<IssuedDeviceToken> RotateToken(string id)
  {
    var row = await database.FindById(Table, id) ?? throw new InvalidOperationException("Device auth token not found");
    await RevokeToken(id);
    var token = Normalize(row);
    return await IssueToken(token.DeviceId, token.Scopes, token.ExpiresAt);
  }
}
