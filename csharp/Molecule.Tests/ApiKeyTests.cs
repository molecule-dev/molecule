using Microsoft.Extensions.DependencyInjection;
using Molecule.Api;
using Molecule.Core;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class ApiKeyTests
{
  [Fact]
  public async Task PublishedApiKeyLifecycle() => await RecoveryTests.WithAccountStores(Compare);
  static async Task Compare(string provider, string connection)
  {
    await using var services = new ServiceCollection().AddMolecule().AddSqlStore(provider == "sqlite" ? SqlDialect.Sqlite : SqlDialect.PostgreSql, connection).BuildServiceProvider();
    var database = services.GetRequiredService<DatabaseApi>();
    await database.Query("CREATE TABLE api_keys (id TEXT PRIMARY KEY,user_id TEXT NOT NULL,name TEXT NOT NULL,hashed_token TEXT NOT NULL UNIQUE,masked TEXT NOT NULL,scopes TEXT NOT NULL,last_used_at TEXT,expires_at TEXT,created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,revoked_at TEXT,version INTEGER NOT NULL)");
    var tokens = services.GetRequiredService<ApiKeys>();
    var user = Guid.NewGuid().ToString();
    var issued = await tokens.CreateApiKey(user, "example", ["read", "write"], prefix: "custom_");
    var data = JsonNode.Parse(await Published.Run("api-keys.mjs", JsonSerializer.Serialize(new { plaintext = issued.Plaintext, user })))!;
    Assert.Equal("custom_".Length + 43, issued.Plaintext.Length);
    Assert.Equal(data["hash"]!.ToString(), issued.ApiKey.HashedToken);
    Assert.Equal(data["masked"]!.ToString(), issued.ApiKey.Masked);
    var raw = await database.FindById("api_keys", issued.ApiKey.Id);
    Assert.False(raw!.ToJsonString().Contains(issued.Plaintext, StringComparison.Ordinal));
    async Task<bool> Verify(string plaintext) => await tokens.VerifyApiKey(plaintext) != null;
    List<bool> checks = [await Verify(issued.Plaintext), await Verify(issued.Plaintext + "!")];
    await tokens.RecordApiKeyUse(issued.ApiKey.Id);
    var used = await tokens.VerifyApiKey(issued.Plaintext);
    var rotated = await tokens.RotateApiKey(issued.ApiKey.Id);
    Assert.StartsWith(data["prefix"]!.ToString(), rotated.Plaintext);
    checks.Add(await Verify(issued.Plaintext)); checks.Add(await Verify(rotated.Plaintext));
    var record = rotated.ApiKey;
    Assert.True(JsonNode.DeepEquals(data["shape"], JsonSerializer.SerializeToNode(new object[] { record.Name, record.Scopes, record.UserId, used?.LastUsedAt != null, record.Version })));
    await tokens.RevokeApiKey(rotated.ApiKey.Id);
    var expired = await tokens.CreateApiKey(user, "example", expiresAt: DateTimeOffset.UnixEpoch);
    checks.Add(await Verify(rotated.Plaintext)); checks.Add(await Verify(expired.Plaintext));
    Assert.Equal(data["checks"]!.Deserialize<bool[]>(), checks);

    Assert.Equal(data["missing"]!.ToString(), (await Assert.ThrowsAsync<InvalidOperationException>(() => tokens.RotateApiKey("absent"))).Message);
    var cases = data["cases"]!.AsArray();
    foreach (var row in cases)
    {
      var a = row![0]!.ToString();
      Assert.Equal(row[1]!.ToString(), ApiKeys.HashPlaintextToken(a));
      Assert.Equal(row[2]!.ToString(), ApiKeys.MaskPlaintextToken(a));
      Assert.Equal(row[3]!.Deserialize<bool[]>(), cases.Select(b => ApiKeys.ConstantTimeEqual(a, b![0]!.ToString())));
    }
  }
}
