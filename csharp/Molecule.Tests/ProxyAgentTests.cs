using System.Text.Json.Nodes;
using Molecule.Core;

namespace Molecule.Tests;

public class ProxyAgentTests
{
  [Fact]
  public async Task PublishedProxyAgentResolution()
  {
    var rows = JsonNode.Parse(await Published.Run("proxy-agent.mjs"))!.AsArray();
    Assert.Equal(9, rows.Count);
    foreach (var node in rows)
    {
      var row = node!.AsObject();
      var envMap = row["env"]!.AsObject().ToDictionary(p => p.Key, p => p.Value?.GetValue<string>());
      string? Lookup(string key) => envMap.GetValueOrDefault(key);
      var url = row["url"]!.GetValue<string>();
      ProxyAgent.ResetProxyAgents();
      try
      {
        Assert.Equal(row["proxyUrl"]?.GetValue<string>(), ProxyAgent.GetProxyUrl(url, Lookup));
        Assert.Equal(row["shouldProxy"]!.GetValue<bool>(), ProxyAgent.ShouldProxy(url, Lookup));
        var a1 = ProxyAgent.GetProxyAgent(url, null, Lookup);
        var a2 = ProxyAgent.GetProxyAgent(url, null, Lookup);
        var aNoKa = ProxyAgent.GetProxyAgent(url, new(KeepAlive: false), Lookup);
        var pair = ProxyAgent.GetProxyAgents(url, null, Lookup);
        Assert.Equal(row["hasAgent"]!.GetValue<bool>(), a1 is not null);
        if (a1 is not null)
        {
          Assert.Same(a1, a2);
          Assert.NotSame(a1, aNoKa);
        }
        var agentKey = pair is null ? null : pair.HttpsAgent is not null ? "httpsAgent" : "httpAgent";
        Assert.Equal(row["agentKey"]?.GetValue<string>(), agentKey);
      }
      finally
      {
        ProxyAgent.ResetProxyAgents();
      }
    }
  }
}
