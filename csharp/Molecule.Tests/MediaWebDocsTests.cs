using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Logging;
using Molecule.Core;
using Molecule.Core.Delegates;

namespace Molecule.Tests;

public class MediaWebDocsTests
{
  private static JsonElement ToElement(object obj) => JsonDocument.Parse(JsonSerializer.Serialize(obj)).RootElement.Clone();

  private static async Task<(WebApplication App, string Url)> StartStubAsync(Func<HttpContext, string, (int Status, string ContentType, string Body, Dictionary<string, string>? Headers)> handler)
  {
    var builder = WebApplication.CreateSlimBuilder();
    builder.Logging.ClearProviders();
    builder.WebHost.UseUrls("http://127.0.0.1:0");
    var app = builder.Build();
    app.Run(async ctx =>
    {
      using var reader = new StreamReader(ctx.Request.Body, Encoding.UTF8);
      var body = await reader.ReadToEndAsync();
      var (status, ct, resBody, headers) = handler(ctx, body);
      ctx.Response.StatusCode = status;
      ctx.Response.ContentType = ct;
      if (headers is not null)
        foreach (var (k, v) in headers) ctx.Response.Headers[k] = v;
      if (!string.IsNullOrEmpty(resBody)) await ctx.Response.WriteAsync(resBody);
    });
    await app.StartAsync();
    return (app, app.Urls.First());
  }

  [Fact]
  public async Task MoleculePdfMatchesPublishedContract()
  {
    var expected = await Published.RunJson("media-web-docs.mjs", "{\"mode\":\"pdf-molecule\"}");
    Assert.Equal(MoleculePdfProvider.DefaultServicesUrl, expected["defaultUrl"]!.GetValue<string>());
    Assert.Equal(MoleculePdfProvider.MaxHtmlChars, expected["limits"]!["maxHtmlChars"]!.GetValue<int>());
    Assert.Equal(MoleculePdfProvider.MaxDocumentBytes, expected["limits"]!["maxDocumentBytes"]!.GetValue<int>());
    Assert.Equal(MoleculePdfProvider.MaxMergeInputs, expected["limits"]!["maxMergeInputs"]!.GetValue<int>());

    var samplePdf = Convert.FromBase64String(expected["samplePdfB64"]!.GetValue<string>());
    var requests = new JsonArray();
    var (app, url) = await StartStubAsync((ctx, body) =>
    {
      var parsed = string.IsNullOrEmpty(body) ? new JsonObject() : JsonNode.Parse(body)!.AsObject();
      requests.Add(new JsonObject
      {
        ["path"] = ctx.Request.Path.Value,
        ["auth"] = ctx.Request.Headers.Authorization.ToString(),
        ["body"] = parsed.DeepClone(),
      });
      if (ctx.Request.Path == "/pdf/from-html" && parsed["html"]?.GetValue<string>() == "fail-402")
        return (402, "application/json", "{\"error\":\"quota exceeded\",\"errorKey\":\"billing.quotaExceeded\"}", null);
      var payload = new JsonObject
      {
        ["data"] = Convert.ToBase64String(samplePdf),
        ["mimeType"] = "application/pdf",
        ["pageCount"] = 2,
        ["bytes"] = samplePdf.Length,
      };
      return (200, "application/json", payload.ToJsonString(), null);
    });
    await using var _ = app;
    using var http = new HttpClient();

    var p = new MoleculePdfProvider(http, new MoleculePdfConfig("mol_test_key", url));
    var rendered = await p.RenderAsync("<h1>Hello</h1>", ToElement(new { format = "A4" }));
    Assert.Equal(expected["rendered"]!["pageCount"]!.GetValue<int>(), rendered.PageCount);
    Assert.Equal(expected["rendered"]!["bytes"]!.GetValue<int>(), rendered.Bytes);

    var merged = await p.Merge([samplePdf, samplePdf]);
    Assert.Equal(expected["mergedLen"]!.GetValue<int>(), merged.Length);
    var watermarked = await p.AddWatermark(samplePdf, "CONFIDENTIAL");
    Assert.Equal(expected["watermarkedLen"]!.GetValue<int>(), watermarked.Length);

    Assert.Equal(expected["pageCount"]!.GetValue<int>(), (int)await p.GetPageCount(samplePdf));
    var meta = await p.GetMetadata(samplePdf);
    Assert.Equal(expected["meta"]!["pageCount"]!.GetValue<int>(), meta.GetProperty("pageCount").GetInt32());
    Assert.Equal(expected["meta"]!["title"]!.GetValue<string>(), meta.GetProperty("title").GetString());
    Assert.Equal(expected["meta"]!["author"]!.GetValue<string>(), meta.GetProperty("author").GetString());
    Assert.Equal(expected["meta"]!["subject"]!.GetValue<string>(), meta.GetProperty("subject").GetString());
    Assert.Equal(expected["meta"]!["creator"]!.GetValue<string>(), meta.GetProperty("creator").GetString());

    var errs = expected["errors"]!;
    Assert.Equal(errs["emptyHtmlErr"]!["message"]!.GetValue<string>(), (await Assert.ThrowsAsync<MoleculePdfServiceException>(() => p.FromHTML(""))).Message);
    Assert.Equal(errs["fromTemplateErr"]!["message"]!.GetValue<string>(), (await Assert.ThrowsAsync<MoleculePdfServiceException>(() => p.FromTemplate("t", ToElement(new { })))).Message);
    Assert.Equal(errs["emptyMergeErr"]!["message"]!.GetValue<string>(), (await Assert.ThrowsAsync<MoleculePdfServiceException>(() => p.Merge([]))).Message);
    Assert.Equal(errs["badWatermarkErr"]!["message"]!.GetValue<string>(), (await Assert.ThrowsAsync<MoleculePdfServiceException>(() => p.AddWatermark(samplePdf, "   "))).Message);
    var ex402 = await Assert.ThrowsAsync<MoleculePdfServiceException>(() => p.FromHTML("fail-402"));
    Assert.Equal(errs["err402"]!["message"]!.GetValue<string>(), ex402.Message);
    Assert.Equal(errs["err402"]!["status"]!.GetValue<int>(), ex402.Status);
    Assert.Equal(errs["err402"]!["errorKey"]!.GetValue<string>(), ex402.ErrorKey);

    var noKeyEx = await Assert.ThrowsAsync<MoleculePdfServiceException>(() => new MoleculePdfProvider(http, new MoleculePdfConfig("", url)).FromHTML("<p>x</p>"));
    Assert.Equal(errs["noKeyErr"]!["message"]!.GetValue<string>(), noKeyEx.Message);
    var cleartextEx = Assert.Throws<InvalidOperationException>(() => new MoleculePdfProvider(http, new MoleculePdfConfig("k", "http://example.com/services")));
    Assert.Equal(errs["cleartextErr"]!["message"]!.GetValue<string>(), cleartextEx.Message);

    Assert.True(JsonNode.DeepEquals(expected["requests"], requests));
  }

  [Fact]
  public async Task HlsStreamingMatchesPublishedContract()
  {
    var expected = await Published.RunJson("media-web-docs.mjs", "{\"mode\":\"hls\"}");

    var segs = new[]
    {
      new HlsStreamSegment(0, 6, "/s1/seg-000.ts"),
      new HlsStreamSegment(1, 4.5, "/s1/seg-001.ts"),
    };
    Assert.Equal(expected["mediaPlaylist"]!.GetValue<string>(), HlsStreamingProvider.GenerateMediaPlaylist(segs));
    var variants = new[]
    {
      new HlsTranscodeVariant("720p", "/s1/720p/index.m3u8", 1280, 720, 2800000),
      new HlsTranscodeVariant("360p", "/s1/360p/index.m3u8", 640, 360, 800000),
    };
    Assert.Equal(expected["masterPlaylist"]!.GetValue<string>(), HlsStreamingProvider.GenerateMasterPlaylist(variants));

    var dir = Path.Combine(Path.GetTempPath(), "mol-hls-cs-" + Guid.NewGuid().ToString("N"));
    Directory.CreateDirectory(dir);
    try
    {
      var ffmpegCalls = new List<string[]>();
      var p = new HlsStreamingProvider(new HlsConfig(OutputBasePath: dir, SegmentDuration: 6, HlsVersion: 3), async (_, args) =>
      {
        ffmpegCalls.Add(args);
        var outM3u8 = args[^1];
        var outDir = Path.GetDirectoryName(outM3u8)!;
        await File.WriteAllBytesAsync(Path.Combine(outDir, "seg-000.ts"), "TS0"u8.ToArray());
        await File.WriteAllTextAsync(outM3u8, "#EXTM3U\n");
      });

      var segEls = new[] { ToElement(new { index = 0, duration = 6, uri = "/s1/seg-000.ts" }), ToElement(new { index = 1, duration = 4.5, uri = "/s1/seg-001.ts" }) };
      Assert.Equal(expected["manifest"]!.GetValue<string>(), p.GenerateManifest(segEls));

      var errs = expected["errors"]!;
      Assert.Equal(errs["badStreamErr"]!["message"]!.GetValue<string>(), (await Assert.ThrowsAsync<InvalidOperationException>(() => p.GetSegment("../etc", 0))).Message);
      Assert.Equal(errs["badSegIdxErr"]!["message"]!.GetValue<string>(), (await Assert.ThrowsAsync<InvalidOperationException>(() => p.GetSegment("stream-1", -1))).Message);
      Assert.Equal(errs["ssrfUrlErr"]!["message"]!.GetValue<string>(), (await Assert.ThrowsAsync<InvalidOperationException>(() => p.CreateStream(ToElement("http://169.254.169.254/latest/meta-data/")))).Message);
      Assert.Equal(errs["ssrfSchemeErr"]!["message"]!.GetValue<string>(), (await Assert.ThrowsAsync<InvalidOperationException>(() => p.CreateStream(ToElement("http:host/video.mp4")))).Message);
      Assert.Equal(errs["relPathErr"]!["message"]!.GetValue<string>(), (await Assert.ThrowsAsync<InvalidOperationException>(() => p.CreateStream(ToElement("relative/video.mp4")))).Message);

      // Exercise createStream + getSegment + transcode with fake ffmpeg runner
      var created = await p.CreateStream(ToElement(new { base64 = Convert.ToBase64String("DATA"u8.ToArray()) }));
      var sid = created.GetProperty("id").GetString()!;
      Assert.Equal("hls", created.GetProperty("protocol").GetString());
      var segBytes = await p.GetSegment(sid, 0);
      Assert.Equal("TS0", Encoding.UTF8.GetString(segBytes));
      Assert.Contains("-protocol_whitelist", ffmpegCalls[0]);
      Assert.Contains("file,crypto", ffmpegCalls[0]);

      var transcoded = await p.Transcode(ToElement(new { base64 = Convert.ToBase64String("DATA"u8.ToArray()) }), [ToElement(new { name = "720p", width = 1280, height = 720, videoBitrate = 2800000, audioBitrate = 128000 })]);
      Assert.Equal("720p", transcoded.GetProperty("variants")[0].GetProperty("profile").GetString());
    }
    finally
    {
      if (Directory.Exists(dir)) Directory.Delete(dir, true);
    }
  }

  [Fact]
  public async Task MjmlTemplatesMatchesPublishedContract()
  {
    var expected = await Published.RunJson("media-web-docs.mjs", "{\"mode\":\"mjml\"}");

    var p = new MjmlTemplates(new MjmlTemplateConfig(
      ValidationLevel: "strict",
      Helpers: new Dictionary<string, TemplateHelper> { ["upper"] = args => (args[0]?.ToString() ?? "").ToUpperInvariant() },
      Partials: new Dictionary<string, string> { ["greeting"] = "<mj-text>Hello {{upper team}} {{name}}</mj-text>" }));

    const string tpl = "<mjml><mj-head><mj-title>Welcome Mail</mj-title><mj-preview>Short preview</mj-preview></mj-head><mj-body><mj-section><mj-column>{{> greeting}}<mj-button href=\"https://example.com\">Go</mj-button></mj-column></mj-section></mj-body></mjml>";
    var rendered = await p.Render(tpl, ToElement(new { team = "molecule", name = "<Alice>" }));
    Assert.Equal(expected["renderedHasDoctype"]!.GetValue<bool>(), rendered.Contains("<!doctype html>", StringComparison.OrdinalIgnoreCase));
    Assert.Equal(expected["renderedHasTitle"]!.GetValue<bool>(), rendered.Contains("<title>Welcome Mail</title>", StringComparison.Ordinal));
    Assert.Equal(expected["renderedHasEscapedName"]!.GetValue<bool>(), rendered.Contains("Hello MOLECULE &lt;Alice&gt;", StringComparison.Ordinal));
    Assert.Equal(expected["renderedHasButton"]!.GetValue<bool>(), rendered.Contains("https://example.com", StringComparison.Ordinal) && rendered.Contains("Go", StringComparison.Ordinal));

    var unescaped = await p.Render("<mjml><mj-body><mj-section><mj-column><mj-text>{{raw}}</mj-text></mj-column></mj-section></mj-body></mjml>", ToElement(new { raw = "<b>Bold</b>" }), new TemplateOptions(Escape: false));
    Assert.Equal(expected["unescapedHasBold"]!.GetValue<bool>(), unescaped.Contains("<b>Bold</b>", StringComparison.Ordinal));

    var compiled = await p.Compile("<mjml><mj-body><mj-section><mj-column><mj-text>Hi {{who}}</mj-text></mj-column></mj-section></mj-body></mjml>");
    Assert.Equal(expected["compiledIdPrefix"]!.GetValue<bool>(), compiled.Id.StartsWith("mjml-", StringComparison.Ordinal));
    var compiledHtml = await p.RenderCompiled(compiled, ToElement(new { who = "Bob" }));
    Assert.Equal(expected["compiledHasBob"]!.GetValue<bool>(), compiledHtml.Contains("Hi Bob", StringComparison.Ordinal));

    var strictEx = await Assert.ThrowsAsync<InvalidOperationException>(() => p.Render("<mjml><mj-body><mj-bogus>x</mj-bogus></mj-body></mjml>", ToElement(new { })));
    Assert.Equal(expected["badStrictMentionsBogus"]!.GetValue<bool>(), strictEx.Message.Contains("mj-bogus", StringComparison.Ordinal));
  }

  [Fact]
  public async Task ReadabilityWebContentMatchesPublishedContract()
  {
    var expected = await Published.RunJson("media-web-docs.mjs", "{\"mode\":\"readability\"}");
    Assert.Equal(ReadabilityWebContentProvider.MaxContentChars, expected["limits"]!["maxContentChars"]!.GetValue<int>());
    Assert.Equal(ReadabilityWebContentProvider.MaxRedirects, expected["fetchLimits"]!["maxRedirects"]!.GetValue<int>());
    Assert.Equal(ReadabilityWebContentProvider.PrivateTargetMessage, expected["errors"]!["privateRefused"]!["message"]!.GetValue<string>());

    const string html = "<!doctype html><html><head><title>Molecule Guide</title><meta name=\"description\" content=\"Clean guide to molecule\"><style>.x{color:red}</style></head><body><article><h1>Getting Started</h1><p>Molecule provides composable full-stack packages for modern apps with strong contracts and clear boundaries across runtimes.</p><p>Read the <a href=\"/docs/intro\">Intro Docs</a> or visit <a href=\"https://molecule.dev/\">Molecule Home</a>.</p></article><script>window.evil=1</script></body></html>";

    var (app, url) = await StartStubAsync((ctx, _) =>
    {
      if (ctx.Request.Path == "/redirect")
        return (302, "text/plain", "", new Dictionary<string, string> { ["Location"] = "/article" });
      return (200, "text/html; charset=utf-8", html, null);
    });
    await using var _ = app;

    var publicOnly = new ReadabilityWebContentProvider();
    var privateAllowed = new ReadabilityWebContentProvider(config: new ReadabilityWebContentConfig(AllowPrivateNetworks: true));

    var extMd = await publicOnly.Extract(ToElement(new { html, baseUrl = "https://docs.example.com/start" }), ToElement(new { format = "markdown", includeLinks = true }));
    Assert.Equal(expected["extMd"]!["url"]!.GetValue<string>(), extMd.GetProperty("url").GetString());
    Assert.Equal(expected["extMd"]!["title"]!.GetValue<string>(), extMd.GetProperty("title").GetString());
    Assert.Equal(expected["extMd"]!["description"]!.GetValue<string>(), extMd.GetProperty("description").GetString());
    Assert.Equal(expected["extMd"]!["format"]!.GetValue<string>(), extMd.GetProperty("format").GetString());
    Assert.Equal(expected["extMd"]!["bytes"]!.GetValue<int>(), extMd.GetProperty("bytes").GetInt32());
    Assert.True(JsonNode.DeepEquals(expected["extMd"]!["links"], JsonNode.Parse(extMd.GetProperty("links").GetRawText())));
    Assert.Equal(expected["extMd"]!["hasHeading"]!.GetValue<bool>(), extMd.GetProperty("content").GetString()!.Contains("Getting Started", StringComparison.Ordinal));
    Assert.Equal(expected["extMd"]!["noScript"]!.GetValue<bool>(), !extMd.GetProperty("content").GetString()!.Contains("window.evil", StringComparison.Ordinal));

    var extTxt = await publicOnly.Extract(ToElement(new { html }), ToElement(new { format = "text" }));
    Assert.Equal(expected["extTxt"]!["title"]!.GetValue<string>(), extTxt.GetProperty("title").GetString());
    Assert.Equal(expected["extTxt"]!["format"]!.GetValue<string>(), extTxt.GetProperty("format").GetString());
    Assert.Equal(expected["extTxt"]!["hasPhrase"]!.GetValue<bool>(), extTxt.GetProperty("content").GetString()!.Contains("composable full-stack packages", StringComparison.Ordinal));

    var fetched = await privateAllowed.Fetch(ToElement(new { url = $"{url}/redirect" }), ToElement(new { format = "markdown", includeLinks = true }));
    Assert.Equal($"{url}/article", fetched.GetProperty("finalUrl").GetString());
    Assert.Equal(expected["fetched"]!["statusCode"]!.GetValue<int>(), fetched.GetProperty("statusCode").GetInt32());
    Assert.Equal(expected["fetched"]!["title"]!.GetValue<string>(), fetched.GetProperty("title").GetString());
    Assert.Equal(expected["fetched"]!["bytes"]!.GetValue<int>(), fetched.GetProperty("bytes").GetInt32());
    Assert.Equal(expected["fetched"]!["linksCount"]!.GetValue<int>(), fetched.GetProperty("links").GetArrayLength());

    var errs = expected["errors"]!;
    Assert.Equal(errs["privateRefused"]!["message"]!.GetValue<string>(), (await Assert.ThrowsAsync<InvalidOperationException>(() => publicOnly.Fetch(ToElement(new { url = $"{url}/article" })))).Message);
    Assert.Equal(errs["browserModeErr"]!["message"]!.GetValue<string>(), (await Assert.ThrowsAsync<InvalidOperationException>(() => publicOnly.Extract(ToElement(new { html }), ToElement(new { mode = "browser" })))).Message);
    Assert.Equal(errs["settleErr"]!["message"]!.GetValue<string>(), (await Assert.ThrowsAsync<InvalidOperationException>(() => publicOnly.Extract(ToElement(new { html }), ToElement(new { settleMs = 100 })))).Message);
    Assert.Equal(errs["bothErr"]!["message"]!.GetValue<string>(), (await Assert.ThrowsAsync<InvalidOperationException>(() => publicOnly.Extract(ToElement(new { url = "https://example.com", html })))).Message);
    Assert.Equal(errs["badFmtErr"]!["message"]!.GetValue<string>(), (await Assert.ThrowsAsync<InvalidOperationException>(() => publicOnly.Extract(ToElement(new { html }), ToElement(new { format = "xml" })))).Message);
  }
}
