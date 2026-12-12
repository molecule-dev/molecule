using Molecule.Core;
using System.IO.Compression;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class TesseractTests
{
  [Fact]
  public async Task PublishedWorkerAndLanguageGuards()
  {
    var output = JsonNode.Parse(await Published.Run("tesseract.mjs"))!;
    var data = Convert.FromBase64String(output["data"]!.ToString());
    var source = output["langPath"]!.ToString();
    var temp = Directory.CreateTempSubdirectory();
    try
    {
      await using (var stream = File.OpenRead(Path.Combine(source, "eng.traineddata")))
      await using (var dest = File.Create(Path.Combine(temp.FullName, "eng.traineddata.gz")))
      await using (var gzip = new GZipStream(dest, CompressionMode.Compress)) await stream.CopyToAsync(gzip);
      int i = 0;
      foreach (bool compressed in new[] { false, true })
      {
        var api = new Tesseract(new(LangPath: compressed ? temp.FullName : source, Gzip: compressed));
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
    }
    finally { temp.Delete(true); }
  }
}
