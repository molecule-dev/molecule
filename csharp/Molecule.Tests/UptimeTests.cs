using Molecule.Core;
using System.Net;
using System.Text.Json;
using System.Text.Json.Nodes;
namespace Molecule.Tests;

public class UptimeTests
{
  private sealed class Echo : IUptime
  {
    public Task<JsonObject> Probe(JsonObject spec) => Task.FromResult(new JsonObject { ["spec"] = spec });
  }
  [Fact]
  public async Task PublishedValidationAndVerdicts()
  {
    var data = JsonNode.Parse(await Published.Run("uptime.mjs"))!;
    JsonArray Rows(string key, int count)
    {
      var rows = data[key]!.AsArray(); Assert.Equal(count, rows.Count); return rows;
    }
    Assert.True(JsonNode.DeepEquals(data["limits"], JsonSerializer.SerializeToNode(Uptime.Limits)));
    foreach (var entry in Rows("specs", 48))
    {
      var result = Uptime.ValidateProbeSpec(entry![0]);
      Assert.True(JsonNode.DeepEquals(entry[1], result), $"expected {entry[1]}, got {result}");
    }
    foreach (var entry in Rows("verdicts", 480))
    {
      var result = Uptime.DeriveProbeStatus(entry![0]!.AsObject(), entry[1]!.AsObject());
      Assert.True(JsonNode.DeepEquals(entry[2], result), $"expected {entry[2]}, got {result}");
    }
    foreach (var entry in Rows("ipv4", 2048)) Assert.Equal(entry![1]!.GetValue<bool>(), Uptime.IsPublicIpv4(entry[0]!.ToString()));
    foreach (var entry in Rows("addresses", 13))
    {
      var ip = entry![0]!.ToString();
      Assert.Equal(entry[1]?.Deserialize<int[]>(), Uptime.Ipv6ToBytes(ip)?.Select(b => (int)b).ToArray());
      Assert.Equal(entry[2]!.GetValue<bool>(), Uptime.IsPublicIpv6(ip));
    }
    foreach (var entry in Rows("resolved", 5))
    {
      var list = entry![0]!.Deserialize<string[]>()!;
      Assert.Equal(entry[1]!.GetValue<bool>(), Uptime.IsDialable(list.Select(a => new ResolvedAddress(a, a.Contains(':') ? 6 : 4))));
      var found = await Uptime.ResolvePublicAddress("fixture.invalid", _ => Task.FromResult(list.Select(IPAddress.Parse).ToArray()));
      Assert.True(JsonNode.DeepEquals(entry[2], JsonSerializer.SerializeToNode(found, JsonSerializerOptions.Web)));
    }
    var api = new Uptime(new Bonds([]));
    var observed = new JsonArray(api.HasProvider(), Assert.Throws<InvalidOperationException>(api.GetProvider).Message);
    api.SetProvider(new Echo());
    observed.Add(api.HasProvider());
    observed.Add(await api.Probe(new JsonObject { ["url"] = "https://example.org" }));
    Assert.True(JsonNode.DeepEquals(data["trace"], observed));
  }
}
