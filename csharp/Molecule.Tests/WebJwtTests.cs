using Molecule.Api;
using Molecule.Core;
using Microsoft.IdentityModel.Tokens;
using System.Text.Json.Nodes;
using System.Text.Json;
using System.Security.Cryptography;

namespace Molecule.Tests;

public class WebJwtTests
{
  [Fact]
  public async Task PublishedWebCryptoSignatureAndClaims()
  {
    var secret = Convert.ToHexString(RandomNumberGenerator.GetBytes(32));
    var p = new WebCryptoJwt(secret, 120);
    var claims = new SessionClaims(Guid.NewGuid(), Guid.NewGuid(), Guid.NewGuid());
    var payload = JsonSerializer.SerializeToNode(claims, JsonSerializerOptions.Web)!.AsObject();
    payload["label"] = "café ☕";
    payload["nested"] = new JsonArray(1, "a", true);
    var token = await p.SignAsync(payload);
    var data = JsonNode.Parse(await Published.Run("webjwt.mjs", JsonSerializer.Serialize(new { secret, token, payload })))!;
    var peer = data["signed"]!.ToString();
    Assert.True(JsonNode.DeepEquals(data["verified"], WebCryptoJwt.Decode(token)));
    Assert.True(JsonNode.DeepEquals(data["decoded"], await p.VerifyPayloadAsync(peer)));
    Assert.Equal(claims, await p.VerifyAsync(peer));
    Assert.Null(await new WebCryptoJwt(secret + "2").VerifyAsync(peer));
    var decoded = data["verified"]!;
    Assert.Equal(120, decoded["exp"]!.GetValue<long>() - decoded["iat"]!.GetValue<long>());
    foreach (var row in data["cases"]!.AsArray())
    {
      var encoded = row!["encoded"]!.ToString();
      Assert.True(JsonNode.DeepEquals(row["decoded"], WebCryptoJwt.Decode(encoded)));
      if (row["valid"]!.GetValue<bool>()) Assert.Equal(claims, await p.VerifyAsync(encoded));
      else await Assert.ThrowsAnyAsync<SecurityTokenException>(() => p.VerifyPayloadAsync(encoded));
    }
    foreach (string invalid in new[] { "", "broken", "x.y.z", "xx.xx", "a.e30.b.c" }) Assert.Null(WebCryptoJwt.Decode(invalid));
    Assert.Equal(data["errors"]!.Deserialize<string[]>(), new[] { Assert.Throws<ArgumentException>(() => new WebCryptoJwt("short")).Message, Assert.Throws<ArgumentException>(() => new WebCryptoJwt(secret, 0)).Message, Assert.Throws<ArgumentException>(() => new WebCryptoJwt(secret, -1)).Message });
  }
}
