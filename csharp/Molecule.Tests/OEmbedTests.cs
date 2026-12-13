using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Molecule.Utilities;
using Xunit;

namespace Molecule.Tests;

public sealed class OEmbedTests
{
  [Fact]
  public async Task ProvidersDiscoverySanitizationAndFetchMatchPublishedOEmbed()
  {
    const string ytUrl = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
    const string pageUrl = "https://blog.example.com/video";
    const string pageHtml = """
      <html><head>
        <link rel="alternate" type="application/json+oembed" href="/oembed?format=json&amp;id=7" />
      </head><body>hi</body></html>
      """;
    const string dirtyHtml = """<iframe src="https://player.example.com/1" onload="evil()"></iframe><script>alert(1)</script><a href="javascript:alert(2)" onclick='bad()'>x</a>""";

    var builder = WebApplication.CreateSlimBuilder();
    builder.WebHost.UseUrls("http://127.0.0.1:0");
    await using var server = builder.Build();
    server.MapGet("/page", () => Results.Content(pageHtml, "text/html; charset=utf-8"));
    server.MapGet("/oembed", (HttpRequest req) => Results.Content(JsonSerializer.Serialize(new
    {
      type = "video",
      version = "1.0",
      title = "Demo Clip",
      width = req.Query["maxwidth"].ToString() is { Length: > 0 } w ? w : "640",
      height = "360",
      html = dirtyHtml
    }), "application/json; charset=utf-8"));
    await server.StartAsync();
    var addr = server.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First();
    var localPageUrl = $"{addr}/page";

    var expected = (await Published.RunJson("oembed.mjs", JsonSerializer.Serialize(new
    {
      ytUrl,
      pageUrl,
      pageHtml,
      dirtyHtml,
      localPageUrl
    }))).AsObject();

    var ytProvider = OEmbed.FindProvider(ytUrl);
    Assert.NotNull(ytProvider);
    Assert.Equal(expected["ytProviderName"]!.GetValue<string>(), ytProvider!.Name);
    Assert.Equal(expected["ytEndpoint"]!.GetValue<string>(), OEmbed.BuildProviderEndpoint(ytProvider, ytUrl, 640, 360));
    Assert.Equal(expected["discovered"]!.GetValue<string>(), OEmbed.DiscoverOembedUrl(pageHtml, pageUrl));
    Assert.Equal(expected["sanitized"]!.GetValue<string>(), OEmbed.SanitizeHtml(dirtyHtml));

    var privEx = await Assert.ThrowsAsync<OEmbedException>(() => OEmbed.FetchAsync("http://127.0.0.1/video"));
    Assert.Equal(expected["privateErr"]!["code"]!.GetValue<string>(), privEx.Code);
    Assert.Equal(expected["privateErr"]!["message"]!.GetValue<string>(), privEx.Message);

    var viaDiscovery = await OEmbed.FetchAsync(localPageUrl, new(AllowPrivateNetworks: true, MaxWidth: 500));
    Assert.True(JsonNode.DeepEquals(expected["viaDiscovery"], viaDiscovery),
      $"Expected:\n{expected["viaDiscovery"]!.ToJsonString()}\nActual:\n{viaDiscovery.ToJsonString()}");
  }
}
