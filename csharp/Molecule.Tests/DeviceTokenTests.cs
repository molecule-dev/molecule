using Microsoft.Extensions.DependencyInjection;
using Molecule.Api;
using Molecule.Core;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class DeviceTokenTests
{
  [Fact]
  public async Task PublishedTokenLifecycle() => await RecoveryTests.WithAccountStores(Compare);
  static async Task Compare(string provider, string connection)
  {
    await using var services = new ServiceCollection().AddMolecule().AddSqlStore(provider == "sqlite" ? SqlDialect.Sqlite : SqlDialect.PostgreSql, connection).BuildServiceProvider();
    var database = services.GetRequiredService<DatabaseApi>();
    await database.Query("CREATE TABLE device_auth_tokens (id TEXT PRIMARY KEY,device_id TEXT NOT NULL,hashed_token TEXT NOT NULL UNIQUE,masked TEXT NOT NULL,scopes TEXT NOT NULL,last_used_at TEXT,last_used_ip TEXT,expires_at TEXT,created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,revoked_at TEXT,version INTEGER NOT NULL)");
    var tokens = services.GetRequiredService<DeviceAuthTokens>();
    var device = Guid.NewGuid().ToString();
    var issued = await tokens.IssueToken(device, ["read", "write"], prefix: "custom_");
    var data = JsonNode.Parse(await Published.Run("device-tokens.mjs", JsonSerializer.Serialize(new { plaintext = issued.Plaintext, device })))!;
    Assert.Equal("custom_".Length + 43, issued.Plaintext.Length);
    Assert.Equal(data["hash"]!.ToString(), issued.Token.HashedToken);
    Assert.Equal(data["masked"]!.ToString(), issued.Token.Masked);
    var raw = await database.FindById("device_auth_tokens", issued.Token.Id);
    Assert.False(raw!.ToJsonString().Contains(issued.Plaintext, StringComparison.Ordinal));
    async Task<bool> Verify(string plaintext) => await tokens.VerifyToken(plaintext) != null;
    List<bool> checks = [await Verify(issued.Plaintext), await Verify(issued.Plaintext + "!")];
    await tokens.RecordTokenUse(issued.Token.Id, "192.0.2.1");
    await tokens.RecordTokenUse(issued.Token.Id, "");
    await database.UpdateById("device_auth_tokens", issued.Token.Id, new JsonObject { ["created_at"] = "2000-01-01 00:00:00" });
    var rotated = await tokens.RotateToken(issued.Token.Id);
    Assert.StartsWith(data["prefix"]!.ToString(), rotated.Plaintext);
    checks.Add(await Verify(issued.Plaintext)); checks.Add(await Verify(rotated.Plaintext));
    var before = await tokens.ListTokens(device);
    Assert.True(JsonNode.DeepEquals(data["shape"], JsonSerializer.SerializeToNode(before.Select(r => new object?[] { r.Scopes, r.LastUsedIp, r.LastUsedAt != null, r.RevokedAt != null, r.Version }))));
    await tokens.RevokeToken(rotated.Token.Id);
    var expired = await tokens.IssueToken(device, expiresAt: DateTimeOffset.UnixEpoch);
    checks.Add(await Verify(rotated.Plaintext)); checks.Add(await Verify(expired.Plaintext));
    Assert.Equal(data["checks"]!.Deserialize<bool[]>(), checks);
    Assert.Empty(await tokens.ListTokens("other"));
    Assert.Equal(data["missing"]!.ToString(), (await Assert.ThrowsAsync<InvalidOperationException>(() => tokens.RotateToken("absent"))).Message);
    var cases = data["cases"]!.AsArray();
    foreach (var row in cases)
    {
      var a = row![0]!.ToString();
      Assert.Equal(row[1]!.ToString(), DeviceAuthTokens.HashPlaintextToken(a));
      Assert.Equal(row[2]!.ToString(), DeviceAuthTokens.MaskPlaintextToken(a));
      Assert.Equal(row[3]!.Deserialize<bool[]>(), cases.Select(b => DeviceAuthTokens.ConstantTimeEqual(a, b![0]!.ToString())));
    }
  }
}
