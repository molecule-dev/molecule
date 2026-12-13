using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.IdentityModel.Tokens;
using Molecule.Api;
using Molecule.Core;

namespace Molecule.Tests;

public class WebJwtTests
{
  private sealed class FixedTime(DateTimeOffset now) : TimeProvider
  {
    public DateTimeOffset Now { get; set; } = now;
    public override DateTimeOffset GetUtcNow() => Now;
  }

  [Fact]
  public async Task PublishedWebCryptoSignatureAndClaims()
  {
    var secret = Convert.ToHexString(RandomNumberGenerator.GetBytes(32));
    var p = new WebCryptoJwt(secret, 120);
    IAsyncJwtProvider asyncProvider = p;
    var claims = new SessionClaims(Guid.NewGuid(), Guid.NewGuid(), Guid.NewGuid());
    var payload = JsonSerializer.SerializeToNode(claims, JsonSerializerOptions.Web)!.AsObject();
    payload["label"] = "café ☕";
    payload["nested"] = new JsonArray(1, "a", true);
    var token = await p.SignAsync(payload);
    var data = JsonNode.Parse(await Published.Run("webjwt.mjs", JsonSerializer.Serialize(new { secret, token, payload })))!;
    var peer = data["signed"]!.ToString();
    Assert.True(JsonNode.DeepEquals(data["verified"], WebCryptoJwt.Decode(token)));
    Assert.True(JsonNode.DeepEquals(data["verified"], asyncProvider.Decode(token)));
    Assert.True(JsonNode.DeepEquals(data["decoded"], await asyncProvider.VerifyAsync(peer)));
    Assert.Equal(claims, await p.VerifyAsync(peer));
    Assert.Null(await new WebCryptoJwt(secret + "2").VerifyAsync(peer));
    var decoded = data["verified"]!;
    Assert.Equal(120, decoded["exp"]!.GetValue<long>() - decoded["iat"]!.GetValue<long>());

    // Default 604800s lifetime
    var defaultProvider = new WebCryptoJwt(secret);
    var defaultTok = await defaultProvider.SignAsync(new JsonObject { ["sub"] = "default" });
    var defaultDec = WebCryptoJwt.Decode(defaultTok)!;
    Assert.Equal(data["defaultDelta"]!.GetValue<long>(), defaultDec["exp"]!.GetValue<long>() - defaultDec["iat"]!.GetValue<long>());

    // Multi-byte UTF-8 32-byte boundary
    var mb32 = string.Concat(Enumerable.Repeat("é", 16));
    var mb31 = string.Concat(Enumerable.Repeat("é", 15)) + "a";
    var mbProvider = new WebCryptoJwt(mb32);
    var mbTok = await mbProvider.SignAsync(new JsonObject { ["ok"] = true });
    Assert.Equal(data["mbVerifiedOk"]!.GetValue<bool>(), (await mbProvider.VerifyPayloadAsync(mbTok))["ok"]!.GetValue<bool>());
    Assert.Equal(data["mb31Error"]!.GetValue<string>(), Assert.Throws<ArgumentException>(() => new WebCryptoJwt(mb31)).Message);

    foreach (var row in data["cases"]!.AsArray())
    {
      var encoded = row!["encoded"]!.ToString();
      Assert.True(JsonNode.DeepEquals(row["decoded"], WebCryptoJwt.Decode(encoded)));
      if (row["valid"]!.GetValue<bool>()) Assert.Equal(claims, await p.VerifyAsync(encoded));
      else await Assert.ThrowsAnyAsync<SecurityTokenException>(() => p.VerifyPayloadAsync(encoded));
    }

    // alg: none / HS384 / HS512 and crit header rejection
    foreach (var row in data["rejectedTokens"]!.AsArray())
    {
      Assert.False(row!["valid"]!.GetValue<bool>());
      await Assert.ThrowsAnyAsync<SecurityTokenException>(() => p.VerifyPayloadAsync(row["encoded"]!.ToString()));
    }

    // Non-object payload Decode returns null
    foreach (var row in data["nonObjectDecodes"]!.AsArray())
    {
      Assert.Null(row!["decoded"]);
      var encoded = row["encoded"]!.ToString();
      Assert.Null(WebCryptoJwt.Decode(encoded));
      Assert.Null(asyncProvider.Decode(encoded));
    }

    // exp == now boundary is rejected; exp > now is accepted
    var clock = new FixedTime(new DateTimeOffset(2026, 1, 1, 0, 0, 0, TimeSpan.Zero));
    var timed = new WebCryptoJwt(secret, 60, clock);
    var timedTok = await timed.SignAsync(new JsonObject { ["sub"] = "boundary" });
    clock.Now = clock.Now.AddSeconds(59);
    Assert.Equal("boundary", (await timed.VerifyPayloadAsync(timedTok))["sub"]!.GetValue<string>());
    clock.Now = clock.Now.AddSeconds(1); // exp == now
    await Assert.ThrowsAnyAsync<SecurityTokenException>(() => timed.VerifyPayloadAsync(timedTok));

    foreach (string invalid in new[] { "", "broken", "x.y.z", "xx.xx", "a.e30.b.c" }) Assert.Null(WebCryptoJwt.Decode(invalid));
    Assert.Equal(data["errors"]!.Deserialize<string[]>(), new[] { Assert.Throws<ArgumentException>(() => new WebCryptoJwt("short")).Message, Assert.Throws<ArgumentException>(() => new WebCryptoJwt(secret, 0)).Message, Assert.Throws<ArgumentException>(() => new WebCryptoJwt(secret, -1)).Message });

    // DI wiring + ISessionTokens.Sign / VerifyAsync
    var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
    {
      ["injected:0"] = "@molecule/api-jwt-webcrypto",
      ["JWT_SECRET"] = secret,
      ["JWT_EXPIRES_TIME"] = "300",
    }).Build();
    var services = new ServiceCollection();
    services.AddSingleton<TimeProvider>(clock);
    services.AddMolecule();
    services.AddProviders(config);
    await using var sp = services.BuildServiceProvider();
    var sessionTokens = sp.GetRequiredService<Bonds>().Require<ISessionTokens>("jwt");
    Assert.IsType<WebCryptoJwt>(sessionTokens);
    var diSigned = sessionTokens.Sign(claims, clock.Now, clock.Now.AddSeconds(300));
    Assert.Equal(claims, await sessionTokens.VerifyAsync(diSigned));
  }
}
