using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Molecule.Api;

namespace Molecule.Tests;

public class PdfImageBrowserTests
{
  private static JsonElement ToElement(object obj) => JsonDocument.Parse(JsonSerializer.Serialize(obj)).RootElement.Clone();

  [Fact]
  public async Task PdfjsDocumentTextMatchesPublishedContract()
  {
    var expected = await Published.RunJson("pdf-image-browser.mjs", "{\"mode\":\"document-text-pdfjs\"}");
    Assert.Equal(PdfjsDocumentTextProvider.MaxTextCharsLimit, expected["limits"]!["maxTextChars"]!.GetValue<int>());
    Assert.Equal(PdfjsDocumentTextProvider.MaxPagesLimit, expected["limits"]!["maxPages"]!.GetValue<int>());
    Assert.Equal(PdfjsDocumentTextProvider.MaxPasswordCharsLimit, expected["limits"]!["maxPasswordChars"]!.GetValue<int>());

    var pdfB64 = expected["pdfB64"]!.GetValue<string>();
    var p = new PdfjsDocumentTextProvider(new PdfjsDocumentTextConfig(MaxTextChars: 1000));

    var full = await p.Extract(ToElement(new { data = pdfB64 }));
    Assert.Equal(expected["full"]!["pageCount"]!.GetValue<int>(), full.GetProperty("pageCount").GetInt32());
    Assert.Equal(expected["full"]!["pagesOmitted"]!.GetValue<int>(), full.GetProperty("pagesOmitted").GetInt32());
    Assert.Equal(expected["full"]!["truncated"]!.GetValue<bool>(), full.GetProperty("truncated").GetBoolean());
    Assert.Equal(expected["full"]!["text"]!.GetValue<string>(), full.GetProperty("text").GetString());
    Assert.Equal(expected["full"]!["info"]!["title"]!.GetValue<string>(), full.GetProperty("info").GetProperty("title").GetString());
    Assert.Equal(expected["full"]!["info"]!["author"]!.GetValue<string>(), full.GetProperty("info").GetProperty("author").GetString());

    var onePage = await p.Extract(ToElement(new { data = pdfB64 }), ToElement(new { maxPages = 1 }));
    Assert.Equal(expected["onePage"]!["pageCount"]!.GetValue<int>(), onePage.GetProperty("pageCount").GetInt32());
    Assert.Equal(expected["onePage"]!["pagesOmitted"]!.GetValue<int>(), onePage.GetProperty("pagesOmitted").GetInt32());
    Assert.Equal(expected["onePage"]!["text"]!.GetValue<string>(), onePage.GetProperty("text").GetString());

    var noPages = await p.Extract(ToElement(new { data = pdfB64 }), ToElement(new { includePages = false }));
    Assert.Equal(0, noPages.GetProperty("pages").GetArrayLength());
    Assert.Equal(expected["noPages"]!["pagesOmitted"]!.GetValue<int>(), noPages.GetProperty("pagesOmitted").GetInt32());

    var errs = expected["errors"]!;
    Assert.Equal(errs["emptyErr"]!["message"]!.GetValue<string>(), (await Assert.ThrowsAsync<InvalidOperationException>(() => p.Extract(ToElement(new { data = "" })))).Message);
    Assert.Equal(errs["emptyPwErr"]!["message"]!.GetValue<string>(), (await Assert.ThrowsAsync<InvalidOperationException>(() => p.Extract(ToElement(new { data = pdfB64, password = "" })))).Message);
    Assert.Equal(errs["longPwErr"]!["message"]!.GetValue<string>(), (await Assert.ThrowsAsync<InvalidOperationException>(() => p.Extract(ToElement(new { data = pdfB64, password = new string('a', 257) })))).Message);
    Assert.Equal(errs["badMaxPagesErr"]!["message"]!.GetValue<string>(), (await Assert.ThrowsAsync<InvalidOperationException>(() => p.Extract(ToElement(new { data = pdfB64 }), ToElement(new { maxPages = 0 })))).Message);
  }

  [Fact]
  public async Task PdfKitMatchesPublishedContract()
  {
    var expected = await Published.RunJson("pdf-image-browser.mjs", "{\"mode\":\"pdf-pdfkit\"}");
    var p = new PdfKitProvider();
    var pdf1 = await p.FromHTML("<h1>Invoice</h1><p>Total due: $99</p>", ToElement(new { format = "Letter" }));
    var pdf2 = await p.FromTemplate("<p>Hello {{user.name}}</p>", ToElement(new { user = new { name = "Alice" } }));
    var merged = await p.Merge([pdf1, pdf2]);
    var watermarked = await p.AddWatermark(pdf1, "DRAFT", ToElement(new { fontSize = 36, rotation = -30 }));

    Assert.Equal(expected["isPdf1"]!.GetValue<bool>(), Encoding.Latin1.GetString(pdf1, 0, 5) == "%PDF-");
    Assert.Equal(expected["isPdf2"]!.GetValue<bool>(), Encoding.Latin1.GetString(pdf2, 0, 5) == "%PDF-");
    Assert.Equal(expected["count1"]!.GetValue<int>(), (int)await p.GetPageCount(pdf1));
    Assert.Equal(expected["countMerged"]!.GetValue<int>(), (int)await p.GetPageCount(merged));
    Assert.Equal(expected["watermarkedCount"]!.GetValue<int>(), (int)await p.GetPageCount(watermarked));
    Assert.Equal(expected["meta1PageCount"]!.GetValue<int>(), (await p.GetMetadata(pdf1)).GetProperty("pageCount").GetInt32());

    // Cross-read published PDFKit bytes with C# PdfKitProvider
    var pubPdf1 = Convert.FromBase64String(expected["pdf1B64"]!.GetValue<string>());
    var pubPdf2 = Convert.FromBase64String(expected["pdf2B64"]!.GetValue<string>());
    var crossMerged = await p.Merge([pubPdf1, pubPdf2]);
    Assert.Equal(2, (int)await p.GetPageCount(crossMerged));
  }

  [Fact]
  public async Task PuppeteerPdfMatchesPublishedContract()
  {
    var expected = await Published.RunJson("pdf-image-browser.mjs", "{\"mode\":\"pdf-puppeteer\"}");
    var pdf1 = Convert.FromBase64String(expected["pdf1B64"]!.GetValue<string>());

    var p = new PuppeteerPdfProvider();
    var merged = await p.Merge([pdf1, pdf1]);
    var watermarked = await p.AddWatermark(pdf1, "SAMPLE");
    Assert.Equal(expected["pageCount"]!.GetValue<int>(), (int)await p.GetPageCount(merged));
    Assert.Equal(expected["watermarkedPages"]!.GetValue<int>(), (int)await p.GetPageCount(watermarked));
    var meta = await p.GetMetadata(pdf1);
    Assert.Equal(expected["metaTitle"]!.GetValue<string>(), meta.GetProperty("title").GetString());
    Assert.Equal(expected["metaPageCount"]!.GetValue<int>(), meta.GetProperty("pageCount").GetInt32());

    // Verify HTML-escaping template interpolation prevents SSRF/XSS markup injection
    var escaped = PuppeteerPdfProvider.InterpolateTemplate("<p>{{name}}</p>", ToElement(new { name = "<img src=\"http://169.254.169.254/\">" }));
    Assert.Equal("<p>&lt;img src=&quot;http://169.254.169.254/&quot;&gt;</p>", escaped);

    var rendered = await p.FromTemplate("<p>{{name}}</p>", ToElement(new { name = "Molecule" }));
    Assert.Equal("%PDF-", Encoding.Latin1.GetString(rendered, 0, 5));
    var images = await p.ToImages(merged);
    Assert.Equal(2, images.Length);
  }

  [Fact]
  public async Task PuppeteerScreenshotsMatchesPublishedContract()
  {
    var expected = await Published.RunJson("pdf-image-browser.mjs", "{\"mode\":\"screenshots-puppeteer\"}");
    Assert.Equal(PuppeteerScreenshotsProvider.MinViewport, expected["limits"]!["minViewport"]!.GetValue<int>());
    Assert.Equal(PuppeteerScreenshotsProvider.MaxViewport, expected["limits"]!["maxViewport"]!.GetValue<int>());
    Assert.Equal(PuppeteerScreenshotsProvider.MaxPixels, expected["limits"]!["maxPixels"]!.GetValue<int>());

    var pngBytes = Convert.FromBase64String(expected["pngB64"]!.GetValue<string>());
    var jpgBytes = Convert.FromBase64String(expected["jpgB64"]!.GetValue<string>());
    var pngDims = PuppeteerScreenshotsProvider.ImageDimensions(pngBytes);
    var jpgDims = PuppeteerScreenshotsProvider.ImageDimensions(jpgBytes);
    Assert.NotNull(pngDims);
    Assert.NotNull(jpgDims);
    Assert.Equal(expected["pngDims"]!["width"]!.GetValue<int>(), pngDims.Value.Width);
    Assert.Equal(expected["pngDims"]!["height"]!.GetValue<int>(), pngDims.Value.Height);
    Assert.Equal(expected["jpgDims"]!["width"]!.GetValue<int>(), jpgDims.Value.Width);
    Assert.Equal(expected["jpgDims"]!["height"]!.GetValue<int>(), jpgDims.Value.Height);
    Assert.Null(PuppeteerScreenshotsProvider.ImageDimensions("not-an-image"u8.ToArray()));

    var p = new PuppeteerScreenshotsProvider();
    var errs = expected["errors"]!;
    Assert.Equal(errs["bothErr"]!["message"]!.GetValue<string>(), (await Assert.ThrowsAsync<InvalidOperationException>(() => p.Capture(ToElement(new { url = "https://example.com", html = "<p>x</p>" })))).Message);
    Assert.Equal(errs["neitherErr"]!["message"]!.GetValue<string>(), (await Assert.ThrowsAsync<InvalidOperationException>(() => p.Capture(ToElement(new { })))).Message);
    Assert.Equal(errs["badUrlErr"]!["message"]!.GetValue<string>(), (await Assert.ThrowsAsync<InvalidOperationException>(() => p.Capture(ToElement(new { url = "ftp://example.com" })))).Message);
    Assert.Equal(errs["emptyHtmlErr"]!["message"]!.GetValue<string>(), (await Assert.ThrowsAsync<InvalidOperationException>(() => p.Capture(ToElement(new { html = "" })))).Message);
    Assert.Equal(errs["badWidthErr"]!["message"]!.GetValue<string>(), (await Assert.ThrowsAsync<InvalidOperationException>(() => p.Capture(ToElement(new { html = "<p>x</p>" }), ToElement(new { width = 8 })))).Message);
    Assert.Equal(errs["badScaleErr"]!["message"]!.GetValue<string>(), (await Assert.ThrowsAsync<InvalidOperationException>(() => p.Capture(ToElement(new { html = "<p>x</p>" }), ToElement(new { scale = 4 })))).Message);
    Assert.Equal(errs["badFormatErr"]!["message"]!.GetValue<string>(), (await Assert.ThrowsAsync<InvalidOperationException>(() => p.Capture(ToElement(new { html = "<p>x</p>" }), ToElement(new { format = "webp" })))).Message);
    Assert.Equal(errs["badQualityErr"]!["message"]!.GetValue<string>(), (await Assert.ThrowsAsync<InvalidOperationException>(() => p.Capture(ToElement(new { html = "<p>x</p>" }), ToElement(new { quality = 101 })))).Message);
    Assert.Equal(errs["badDelayErr"]!["message"]!.GetValue<string>(), (await Assert.ThrowsAsync<InvalidOperationException>(() => p.Capture(ToElement(new { html = "<p>x</p>" }), ToElement(new { delayMs = 6000 })))).Message);
    Assert.Equal(errs["tooManyPixelsErr"]!["message"]!.GetValue<string>(), (await Assert.ThrowsAsync<InvalidOperationException>(() => p.Capture(ToElement(new { html = "<p>x</p>" }), ToElement(new { width = 3840, height = 3840, scale = 3 })))).Message);

    // Private target blocked by default; HTML capture succeeds
    var privEx = await Assert.ThrowsAsync<InvalidOperationException>(() => p.Capture(ToElement(new { url = "http://127.0.0.1:8080/secret" })));
    Assert.Equal(PuppeteerScreenshotsProvider.PrivateTargetMessage, privEx.Message);
    var shot = await p.Capture(ToElement(new { html = "<h1>Hi</h1>" }), ToElement(new { width = 64, height = 48, format = "png" }));
    Assert.Equal((64, 48), PuppeteerScreenshotsProvider.ImageDimensions(shot));
  }

  [Fact]
  public async Task JimpImageMatchesPublishedContract()
  {
    var expected = await Published.RunJson("pdf-image-browser.mjs", "{\"mode\":\"image-jimp\"}");
    Assert.True(JsonNode.DeepEquals(expected["supportedFormats"], JsonSerializer.SerializeToNode(JimpImageProvider.GetSupportedFormats())));

    var pngBytes = Convert.FromBase64String(expected["pngB64"]!.GetValue<string>());
    var p = new JimpImageProvider();

    var meta = await p.GetMetadata(pngBytes);
    Assert.Equal(expected["meta"]!["width"]!.GetValue<int>(), meta["width"]!.GetValue<int>());
    Assert.Equal(expected["meta"]!["height"]!.GetValue<int>(), meta["height"]!.GetValue<int>());
    Assert.Equal(expected["meta"]!["format"]!.GetValue<string>(), meta["format"]!.GetValue<string>());
    Assert.Equal(expected["meta"]!["size"]!.GetValue<int>(), meta["size"]!.GetValue<int>());

    var resized = await p.GetMetadata(await p.Resize(pngBytes, new JsonObject { ["width"] = 20, ["height"] = 10 }));
    Assert.Equal(expected["resized"]!["width"]!.GetValue<int>(), resized["width"]!.GetValue<int>());
    Assert.Equal(expected["resized"]!["height"]!.GetValue<int>(), resized["height"]!.GetValue<int>());

    var cropped = await p.GetMetadata(await p.Crop(pngBytes, new JsonObject { ["left"] = 5, ["top"] = 2, ["width"] = 12, ["height"] = 8 }));
    Assert.Equal(expected["cropped"]!["width"]!.GetValue<int>(), cropped["width"]!.GetValue<int>());
    Assert.Equal(expected["cropped"]!["height"]!.GetValue<int>(), cropped["height"]!.GetValue<int>());

    var thumb = await p.GetMetadata(await p.Thumbnail(pngBytes, 16));
    Assert.Equal(expected["thumb"]!["width"]!.GetValue<int>(), thumb["width"]!.GetValue<int>());
    Assert.Equal(expected["thumb"]!["height"]!.GetValue<int>(), thumb["height"]!.GetValue<int>());

    var jpeg = await p.GetMetadata(await p.ConvertFormat(pngBytes, "jpeg", 75));
    Assert.Equal(expected["jpeg"]!["format"]!.GetValue<string>(), jpeg["format"]!.GetValue<string>());

    var rotated = await p.GetMetadata(await p.Rotate(pngBytes, new JsonObject { ["angle"] = 90 }));
    Assert.Equal(expected["rotated"]!["width"]!.GetValue<int>(), rotated["width"]!.GetValue<int>());
    Assert.Equal(expected["rotated"]!["height"]!.GetValue<int>(), rotated["height"]!.GetValue<int>());

    var flipped = await p.GetMetadata(await p.Flip(pngBytes));
    Assert.Equal(expected["flipped"]!["width"]!.GetValue<int>(), flipped["width"]!.GetValue<int>());
    var flopped = await p.GetMetadata(await p.Flop(pngBytes));
    Assert.Equal(expected["flopped"]!["width"]!.GetValue<int>(), flopped["width"]!.GetValue<int>());

    var errs = expected["errors"]!;
    Assert.Equal(errs["webpOutErr"]!["message"]!.GetValue<string>(), (await Assert.ThrowsAsync<InvalidOperationException>(() => p.ConvertFormat(pngBytes, "webp"))).Message);
    Assert.Equal(errs["avifOutErr"]!["message"]!.GetValue<string>(), (await Assert.ThrowsAsync<InvalidOperationException>(() => p.Optimize(pngBytes, new JsonObject { ["format"] = "avif" }))).Message);
    var fakeWebp = "RIFF\0\0\0\0WEBP\0\0\0\0\0\0\0\0"u8.ToArray();
    Assert.Equal(errs["webpInErr"]!["message"]!.GetValue<string>(), (await Assert.ThrowsAsync<InvalidOperationException>(() => p.GetMetadata(fakeWebp))).Message);
    var fakeAvif = "\0\0\0\0ftypavif\0\0\0\0\0\0\0\0"u8.ToArray();
    Assert.Equal(errs["avifInErr"]!["message"]!.GetValue<string>(), (await Assert.ThrowsAsync<InvalidOperationException>(() => p.GetMetadata(fakeAvif))).Message);
  }

  [Fact]
  public async Task SharpImageMatchesPublishedContract()
  {
    var expected = await Published.RunJson("pdf-image-browser.mjs", "{\"mode\":\"image-sharp\"}");
    var pngBytes = Convert.FromBase64String(expected["pngB64"]!.GetValue<string>());
    var p = new SharpImageProvider();

    var meta = await p.GetMetadata(pngBytes);
    Assert.Equal(expected["meta"]!["width"]!.GetValue<int>(), meta["width"]!.GetValue<int>());
    Assert.Equal(expected["meta"]!["height"]!.GetValue<int>(), meta["height"]!.GetValue<int>());
    Assert.Equal(expected["meta"]!["format"]!.GetValue<string>(), meta["format"]!.GetValue<string>());
    Assert.Equal(expected["meta"]!["size"]!.GetValue<int>(), meta["size"]!.GetValue<int>());

    var resized = await p.GetMetadata(await p.Resize(pngBytes, new JsonObject { ["width"] = 20, ["height"] = 10 }));
    Assert.Equal(expected["resized"]!["width"]!.GetValue<int>(), resized["width"]!.GetValue<int>());
    Assert.Equal(expected["resized"]!["height"]!.GetValue<int>(), resized["height"]!.GetValue<int>());

    var cropped = await p.GetMetadata(await p.Crop(pngBytes, new JsonObject { ["left"] = 4, ["top"] = 2, ["width"] = 12, ["height"] = 8 }));
    Assert.Equal(expected["cropped"]!["width"]!.GetValue<int>(), cropped["width"]!.GetValue<int>());
    Assert.Equal(expected["cropped"]!["height"]!.GetValue<int>(), cropped["height"]!.GetValue<int>());

    var thumb = await p.GetMetadata(await p.Thumbnail(pngBytes, 16));
    Assert.Equal(expected["thumb"]!["width"]!.GetValue<int>(), thumb["width"]!.GetValue<int>());
    Assert.Equal(expected["thumb"]!["height"]!.GetValue<int>(), thumb["height"]!.GetValue<int>());

    var webp = await p.GetMetadata(await p.ConvertFormat(pngBytes, "webp", 75));
    Assert.Equal(expected["webp"]!["format"]!.GetValue<string>(), webp["format"]!.GetValue<string>());

    var jpeg = await p.GetMetadata(await p.Optimize(pngBytes, new JsonObject { ["format"] = "jpeg", ["quality"] = 70 }));
    Assert.Equal(expected["jpeg"]!["format"]!.GetValue<string>(), jpeg["format"]!.GetValue<string>());

    var rotated = await p.GetMetadata(await p.Rotate(pngBytes, new JsonObject { ["angle"] = 90 }));
    Assert.Equal(expected["rotated"]!["width"]!.GetValue<int>(), rotated["width"]!.GetValue<int>());
    Assert.Equal(expected["rotated"]!["height"]!.GetValue<int>(), rotated["height"]!.GetValue<int>());

    var flipped = await p.GetMetadata(await p.Flip(pngBytes));
    Assert.Equal(expected["flipped"]!["width"]!.GetValue<int>(), flipped["width"]!.GetValue<int>());
    var flopped = await p.GetMetadata(await p.Flop(pngBytes));
    Assert.Equal(expected["flopped"]!["width"]!.GetValue<int>(), flopped["width"]!.GetValue<int>());
  }
}
