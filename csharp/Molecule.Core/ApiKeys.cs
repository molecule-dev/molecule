using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Core;

public sealed record ApiKey(string Id, string UserId, string Name, string HashedToken, string Masked, string[] Scopes, DateTimeOffset? LastUsedAt, DateTimeOffset? ExpiresAt, DateTimeOffset CreatedAt, DateTimeOffset? RevokedAt, int Version);
public sealed class IssuedApiKey(ApiKey key, string plaintext)
{
  public ApiKey ApiKey => key;
  public string Plaintext => plaintext;
}
public sealed class ApiKeys(DatabaseApi database, TimeProvider clock)
{
  const string Table = "api_keys";
  public const string DefaultPrefix = "sk_";
  public const int PlaintextBytes = DeviceAuthTokens.PlaintextBytes;
  public const int MaskedTailLength = DeviceAuthTokens.MaskedTailLength;
  public static string GeneratePlaintextToken(string prefix = DefaultPrefix) => DeviceAuthTokens.GeneratePlaintextToken(prefix);
  public static string HashPlaintextToken(string plaintext) => DeviceAuthTokens.HashPlaintextToken(plaintext);
  public static bool ConstantTimeEqual(string a, string b) => DeviceAuthTokens.ConstantTimeEqual(a, b);
  public static string MaskPlaintextToken(string plaintext, string? prefix = null)
  {
    var match = Regex.Match(plaintext, "^[a-z]+(?:_[a-z]+)*_");
    return DeviceAuthTokens.MaskPlaintextToken(plaintext, prefix ?? (match.Success ? match.Value : DefaultPrefix));
  }
  static ApiKey Normalize(JsonObject row)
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
    return new(Field("id")!, Field("user_id")!, Field("name")!, Field("hashed_token")!, Field("masked")!, scopes, Stamp("last_used_at"), Stamp("expires_at"), Stamp("created_at") ?? DateTimeOffset.UnixEpoch, Stamp("revoked_at"), 1);
  }
  public async Task<IssuedApiKey> CreateApiKey(string userId, string name, string[]? scopes = null, DateTimeOffset? expiresAt = null, string prefix = DefaultPrefix)
  {
    var plaintext = GeneratePlaintextToken(prefix);
    var result = await database.Create(Table, new JsonObject
    {
      ["user_id"] = userId,
      ["name"] = name,
      ["hashed_token"] = HashPlaintextToken(plaintext),
      ["masked"] = MaskPlaintextToken(plaintext, prefix),
      ["scopes"] = JsonSerializer.SerializeToNode(scopes ?? []),
      ["last_used_at"] = null,
      ["expires_at"] = expiresAt,
      ["revoked_at"] = null,
      ["version"] = 1
    });
    return new(Normalize(result.Data ?? throw new InvalidOperationException("Failed to create API key")), plaintext);
  }
  public async Task<ApiKey?> VerifyApiKey(string? plaintext)
  {
    var hash = HashPlaintextToken(plaintext ?? "");
    var row = await database.FindOne(Table, JsonSerializer.SerializeToElement(new[] { new { field = "hashed_token", @operator = "=", value = hash } }));
    if (row == null || !ConstantTimeEqual(row["hashed_token"]!.ToString(), hash)) return null;
    var token = Normalize(row);
    return token.RevokedAt != null || token.ExpiresAt <= clock.GetUtcNow() ? null : token;
  }
  public Task RevokeApiKey(string id) => database.UpdateById(Table, id, new JsonObject { ["revoked_at"] = clock.GetUtcNow() });
  public Task RecordApiKeyUse(string id) => database.UpdateById(Table, id, new JsonObject { ["last_used_at"] = clock.GetUtcNow() });
  public async Task<IssuedApiKey> RotateApiKey(string id)
  {
    var row = await database.FindById(Table, id) ?? throw new InvalidOperationException("API key not found");
    await RevokeApiKey(id);
    var token = Normalize(row);
    return await CreateApiKey(token.UserId, token.Name, token.Scopes, token.ExpiresAt);
  }
}
