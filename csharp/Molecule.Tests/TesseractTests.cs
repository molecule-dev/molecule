using System.IO.Compression;
using System.Text.Json.Nodes;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Molecule.Api;
using Molecule.Core;

namespace Molecule.Tests;

public class TesseractTests
{
  [Fact]
  public async Task PublishedWorkerAndLanguageGuards()
  {
    var output = JsonNode.Parse(await Published.Run("tesseract.mjs"))!;
    var data = Convert.FromBase64String(output["data"]!.ToString());
    var bmpData = Convert.FromBase64String(output["bmpData"]!.ToString());
    var blankData = Convert.FromBase64String(output["blankData"]!.ToString());
    var multiData = Convert.FromBase64String(output["multiData"]!.ToString());
    var source = output["langPath"]!.ToString();
    var temp = Directory.CreateTempSubdirectory();
    var cacheDir = Directory.CreateTempSubdirectory();
    try
    {
      await using (var stream = File.OpenRead(Path.Combine(source, "eng.traineddata")))
      await using (var dest = File.Create(Path.Combine(temp.FullName, "eng.traineddata.gz")))
      await using (var gzip = new GZipStream(dest, CompressionMode.Compress)) await stream.CopyToAsync(gzip);
      int i = 0;
      foreach (bool compressed in new[] { false, true })
      {
        var api = new Tesseract(new(LangPath: compressed ? temp.FullName : source, Gzip: compressed));
        Assert.Equal(output["providerName"]!.ToString(), api.Name);
        Assert.Equal("tesseract", ((IOcr)api).Name);
        Assert.Equal(13, output["errors"]!.AsArray().Count);
        foreach (var c in output["errors"]!.AsArray())
          Assert.Equal(c!["error"]!.ToString(), (await Assert.ThrowsAsync<ArgumentException>(() => api.Recognize(data, "image/png", c["language"]!.ToString()))).Message);
        await Assert.ThrowsAsync<InvalidDataException>(() => api.Recognize(new byte[64], "image/png"));
        foreach (var lang in new string?[] { null, "eng" })
        {
          var result = await api.Recognize(data, "image/png", lang);
          Assert.Equal("RUST OCR FIXTURE\n", result["text"]!.ToString());
          Assert.True(JsonNode.DeepEquals(output["results"]![i++], result), result.ToString());
          await api.DisposeAsync();
        }
      }
      Assert.Equal(4, i);

      // Default Gzip=true auto-detects uncompressed traineddata & normalizes file:// LangPath
      var defaultOpts = new TesseractOptions(LangPath: new Uri(source).AbsoluteUri);
      Assert.True(defaultOpts.Gzip);
      var autoApi = new Tesseract(defaultOpts);
      var bmpActual = await autoApi.Recognize(bmpData, "image/bmp");
      Assert.Equal("RUST OCR FIXTURE\n", bmpActual["text"]!.ToString());
      Assert.True(JsonNode.DeepEquals(output["bmpResult"], bmpActual), bmpActual.ToString());

      // Blank image returns empty text and confidence 0
      var blankActual = await autoApi.Recognize(blankData, "image/png");
      Assert.Equal("", blankActual["text"]!.ToString());
      Assert.Equal(0, blankActual["pages"]![0]!["confidence"]!.GetValue<double>());
      Assert.True(JsonNode.DeepEquals(output["blankResult"], blankActual), blankActual.ToString());

      // Multi-paragraph real image recognition
      var multiActual = await autoApi.Recognize(multiData, "image/png");
      Assert.Equal(output["multiResult"]!["text"]!.ToString(), multiActual["text"]!.ToString());
      Assert.True(JsonNode.DeepEquals(output["multiResult"], multiActual), multiActual.ToString());

      // Multi-line / multi-paragraph / blank TSV reconstruction unit verification
      var syntheticTsv = string.Join('\n',
        "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext",
        "5\t1\t1\t1\t1\t1\t0\t0\t10\t10\t90\tHello",
        "5\t1\t1\t1\t1\t2\t12\t0\t10\t10\t80\tworld",
        "5\t1\t1\t1\t2\t1\t0\t20\t10\t10\t70\tline2",
        "5\t1\t1\t2\t1\t1\t0\t50\t10\t10\t-1\t",
        "5\t1\t1\t2\t1\t2\t0\t50\t10\t10\t100\tpara2");
      var parsedTsv = Tesseract.ParseTsv(syntheticTsv);
      Assert.Equal("Hello world\nline2\n\npara2\n", parsedTsv["text"]!.GetValue<string>());
      Assert.Equal(0.85, parsedTsv["pages"]![0]!["confidence"]!.GetValue<double>());

      var emptyTsv = Tesseract.ParseTsv("level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext\n5\t1\t1\t1\t1\t1\t0\t0\t0\t0\t-1\t\n");
      Assert.Equal("", emptyTsv["text"]!.GetValue<string>());
      Assert.Equal(0, emptyTsv["pages"]![0]!["confidence"]!.GetValue<double>());

      // Failure recovery: invalid image and invalid language do not wedge subsequent calls
      await Assert.ThrowsAsync<InvalidDataException>(() => autoApi.Recognize(new byte[32], "image/png"));
      await Assert.ThrowsAsync<ArgumentException>(() => autoApi.Recognize(data, "image/png", "../eng"));
      var recovered = await autoApi.Recognize(data, "image/png");
      Assert.Equal("RUST OCR FIXTURE\n", recovered["text"]!.ToString());

      // CachePath reuses decompressed traineddata without re-reading the .gz source
      var cachedApi = new Tesseract(new(LangPath: temp.FullName, Gzip: true, CachePath: cacheDir.FullName));
      var firstCached = await cachedApi.Recognize(data, "image/png");
      Assert.Equal("RUST OCR FIXTURE\n", firstCached["text"]!.ToString());
      Assert.True(File.Exists(Path.Combine(cacheDir.FullName, "eng.traineddata")));
      File.Delete(Path.Combine(temp.FullName, "eng.traineddata.gz"));
      var secondCached = await cachedApi.Recognize(data, "image/png");
      Assert.Equal("RUST OCR FIXTURE\n", secondCached["text"]!.ToString());

      // DI wiring via ProviderRegistration
      var diConfig = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
      {
        ["injected:0"] = "@molecule/api-ocr-tesseract",
        ["Tesseract:Language"] = "eng",
        ["Tesseract:LangPath"] = source,
        ["Tesseract:Gzip"] = "false",
      }).Build();
      var services = new ServiceCollection();
      services.AddMolecule();
      services.AddProviders(diConfig);
      await using var sp = services.BuildServiceProvider();
      var ocr = sp.GetRequiredService<Bonds>().Require<IOcr>("ocr");
      Assert.IsType<Tesseract>(ocr);
      Assert.Equal("tesseract", ocr.Name);
      var diResult = await ocr.Recognize(data, "image/png");
      Assert.Equal("RUST OCR FIXTURE\n", diResult["text"]!.ToString());
    }
    finally
    {
      temp.Delete(true);
      cacheDir.Delete(true);
    }
  }
}
