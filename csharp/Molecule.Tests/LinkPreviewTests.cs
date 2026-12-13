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

public sealed class LinkPreviewTests
{
  [Fact]
  public async Task HtmlParsingSsrfAndRedirectFetchMatchPublishedLinkPreview()
  {
    const string html = """
      <!doctype html>
      <html>
      <head>
        <title>Fallback Title</title>
        <meta property="og:title" content="Molecule &amp; Friends &#x1F680;" />
        <meta content="OG description &lt;fast&gt;" property="og:description" />
        <meta property="og:image" content="/assets/hero.png" />
        <meta property="og:site_name" content="Molecule Dev" />
        <meta property="og:type" content="article" />
        <link rel="alternate" type="application/json+oembed" href="/oembed.json?url=1&amp;b=2" />
      </head>
      <body>ignored</body>
      </html>
      """;
    const string fallbackHtml = """
      <html><head>
        <title>Plain Title</title>
        <meta name="description" content="Plain desc" />
        <meta name="twitter:image" content="https://cdn.example.com/tw.jpg" />
      </head></html>
      """;
    const string finalUrl = "https://example.com/posts/1";

    var builder = WebApplication.CreateSlimBuilder();
    builder.WebHost.UseUrls("http://127.0.0.1:0");
    await using var server = builder.Build();
    server.MapGet("/start", () => Results.Redirect("/final"));
    server.MapGet("/final", () => Results.Content(html, "text/html; charset=utf-8"));
    await server.StartAsync();
    var addr = server.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First();
    var localUrl = $"{addr}/start";

    var expected = (await Published.RunJson("link-preview.mjs", JsonSerializer.Serialize(new
    {
      html,
      fallbackHtml,
      finalUrl,
      localUrl
    }))).AsObject();

    void AssertPreview(JsonObject exp, LinkPreviewResult act)
    {
      Assert.Equal(exp["title"]?.GetValue<string>(), act.Title);
      Assert.Equal(exp["description"]?.GetValue<string>(), act.Description);
      Assert.Equal(exp["image"]?.GetValue<string>(), act.Image);
      Assert.Equal(exp["siteName"]?.GetValue<string>(), act.SiteName);
      Assert.Equal(exp["url"]!.GetValue<string>(), act.Url);
      Assert.Equal(exp["type"]?.GetValue<string>(), act.Type);
      Assert.Equal(exp["oembedUrl"]?.GetValue<string>(), act.OembedUrl);
    }

    AssertPreview(expected["parsed"]!.AsObject(), LinkPreview.ParseHtml(html, finalUrl));
    AssertPreview(expected["fallback"]!.AsObject(), LinkPreview.ParseHtml(fallbackHtml, finalUrl));
    Assert.Equal(expected["resolvedRel"]!.GetValue<string>(), LinkPreview.ResolveUrl("/img/card.png", finalUrl));

    var ssrf = expected["ssrf"]!.AsObject();
    Assert.Equal(ssrf["localhost"]!.GetValue<bool>(), SsrfGuard.IsPrivateHost("localhost"));
    Assert.Equal(ssrf["subLocalhost"]!.GetValue<bool>(), SsrfGuard.IsPrivateHost("app.localhost"));
    Assert.Equal(ssrf["meta"]!.GetValue<bool>(), SsrfGuard.IsPrivateIPv4("169.254.169.254"));
    Assert.Equal(ssrf["pub"]!.GetValue<bool>(), SsrfGuard.IsPrivateIPv4("93.184.216.34"));
    Assert.Equal(ssrf["v6Mapped"]!.GetValue<bool>(), SsrfGuard.IsPrivateIPv6("::ffff:a9fe:a9fe"));
    Assert.Equal(ssrf["v6Loop"]!.GetValue<bool>(), SsrfGuard.IsPrivateIPv6("::1"));
    Assert.Equal(ssrf["v6Pub"]!.GetValue<bool>(), SsrfGuard.IsPrivateIPv6("2606:2800:220:1:248:1893:25c8:1946"));

    var privEx = await Assert.ThrowsAsync<LinkPreviewException>(() => LinkPreview.GetLinkPreviewAsync("http://127.0.0.1/secret"));
    Assert.Equal(expected["privateErr"]!["code"]!.GetValue<string>(), privEx.Code);
    Assert.Equal(expected["privateErr"]!["message"]!.GetValue<string>(), privEx.Message);

    var protoEx = await Assert.ThrowsAsync<LinkPreviewException>(() => LinkPreview.GetLinkPreviewAsync("ftp://example.com/file"));
    Assert.Equal(expected["protoErr"]!["code"]!.GetValue<string>(), protoEx.Code);
    Assert.Equal(expected["protoErr"]!["message"]!.GetValue<string>(), protoEx.Message);

    var fetched = await LinkPreview.GetLinkPreviewAsync(localUrl, new(AllowPrivateNetworks: true));
    AssertPreview(expected["fetched"]!.AsObject(), fetched);
  }
}
