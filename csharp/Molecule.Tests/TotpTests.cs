using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Molecule.Api;
using Molecule.Core;
using Molecule.Core.Delegates;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class TotpTests
{
  internal sealed class Clock : TimeProvider
  {
    public long Epoch = 1800000015;
    public override DateTimeOffset GetUtcNow() => DateTimeOffset.FromUnixTimeSeconds(Epoch);
  }
  [Fact]
  public async Task PublishedTwoFactor()
  {
    var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?> { ["injected:0"] = "@molecule/api-two-factor-otplib" }).Build();
    using var services = new ServiceCollection().AddSingleton<TimeProvider>(new Clock()).AddMolecule().AddProviders(config).BuildServiceProvider();
    var provider = services.GetRequiredService<TwoFactorApi>();
    var secret = provider.GenerateSecret();
    Assert.Matches("^[A-Z2-7]{32}$", secret);
    Assert.NotEqual(secret, provider.GenerateSecret());
    var input = JsonSerializer.SerializeToElement(new { secret, username = "a+b@a.com", service = "Portal & Équipe" });
    var urls = await provider.GetUrls(input);
    var expected = JsonNode.Parse(await Published.Run("totp.mjs", JsonSerializer.Serialize(new { @params = input, QRImageUrl = urls.GetProperty("QRImageUrl").GetString() })))!;
    Assert.Equal(expected["keyUrl"]!.ToString(), urls.GetProperty("keyUrl").GetString());
    var cases = expected["cases"]!.AsArray();
    Assert.Equal(542, cases.Count);
    foreach (var row in cases)
    {
      var args = row!["input"]!.Deserialize<JsonElement>();
      if (row["error"] != null)
      {
        var failure = await Assert.ThrowsAsync<FormatException>(() => provider.Verify(args));
        Assert.Equal(row["error"]!.ToString(), failure.Message);
      }
      else
      {
        var actual = await provider.Verify(args);
        Assert.True(JsonElement.DeepEquals(row["result"]!.Deserialize<JsonElement>(), actual), $"expected {row["result"]}, got {actual}");
      }
    }
  }
}
