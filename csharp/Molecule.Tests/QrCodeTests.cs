using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Molecule.Core;

namespace Molecule.Tests;

public class QrCodeTests
{
  [Fact]
  public async Task PublishedQrCodeGenerationAndHandler()
  {
    var expected = JsonNode.Parse(await Published.Run("qr-code.mjs", "{}"))!.AsObject();
    Assert.Equal(QrCode.SvgContentType, expected["contentTypes"]![0]!.GetValue<string>());
    Assert.Equal(QrCode.PngContentType, expected["contentTypes"]![1]!.GetValue<string>());

    var colors = expected["colors"]!.AsArray();
    var c0 = QrCode.ParseColor("#000");
    var c1 = QrCode.ParseColor("#ff00aa");
    var c2 = QrCode.ParseColor("abc");
    Assert.Equal(colors[0]!.AsArray().Select(n => (byte)n!.GetValue<int>()).ToArray(), new[] { c0.R, c0.G, c0.B });
    Assert.Equal(colors[1]!.AsArray().Select(n => (byte)n!.GetValue<int>()).ToArray(), new[] { c1.R, c1.G, c1.B });
    Assert.Equal(colors[2]!.AsArray().Select(n => (byte)n!.GetValue<int>()).ToArray(), new[] { c2.R, c2.G, c2.B });

    Action[] bad =
    [
      () => QrCode.GenerateQrCode(""),
      () => QrCode.GenerateQrCode("ok", new(Margin: -1)),
      () => QrCode.GenerateQrCode("ok", new(Format: "gif")),
      () => QrCode.GenerateQrCode("ok", new(Format: "png", Size: 0)),
      () => QrCode.ParseColor("not-a-color"),
    ];
    var expErrors = expected["errors"]!.AsArray();
    for (var i = 0; i < bad.Length; i++)
      Assert.Equal(expErrors[i]!.GetValue<string>(), Assert.Throws<ArgumentException>(bad[i]).Message);

    var png = (byte[])QrCode.GenerateQrCode("TICKET-2026-XYZ", new("png", 220, "H", 3, "#123", "#fafafa"));
    var decoded = JsonNode.Parse(await Published.Run("qr-code.mjs", JsonSerializer.Serialize(new { decodePngBase64 = Convert.ToBase64String(png) })))!.AsObject();
    Assert.Equal(expected["pngMeta"]!["width"]!.GetValue<int>(), decoded["width"]!.GetValue<int>());
    Assert.Equal(expected["pngMeta"]!["height"]!.GetValue<int>(), decoded["height"]!.GetValue<int>());
    Assert.Equal("TICKET-2026-XYZ", decoded["data"]!.GetValue<string>());

    var cases = expected["handlerCases"]!.AsArray();
    var hDefault = QrCode.CreateHandler();
    var hValidate = QrCode.CreateHandler(new(Validate: v => v.StartsWith("bad", StringComparison.Ordinal) ? throw new InvalidOperationException("blocked") : Task.CompletedTask));
    var hMax = QrCode.CreateHandler(new(MaxSize: 300));

    QrCodeHttpResponse[] actual =
    [
      await hDefault("", null),
      await hValidate("bad-code", null),
      await hDefault("ok", new Dictionary<string, string[]> { ["format"] = ["bmp"] }),
      await hDefault("ok", new Dictionary<string, string[]> { ["size"] = ["0"] }),
      await hMax("ok", new Dictionary<string, string[]> { ["size"] = ["301"] }),
      await hDefault("ok", new Dictionary<string, string[]> { ["errorCorrection"] = ["Z"] }),
      await hDefault("ok", new Dictionary<string, string[]> { ["margin"] = ["-2"] }),
      await hDefault("https%3A%2F%2Fmolecule.dev%2Fqr", new Dictionary<string, string[]> { ["format"] = ["png"], ["size"] = ["240"] }),
      await hDefault("HELLO-SVG", new Dictionary<string, string[]> { ["format"] = ["svg"], ["size"] = ["180"], ["fgColor"] = ["#111"], ["bgColor"] = ["#eee"] }),
      await hDefault("HELLO-URL", new Dictionary<string, string[]> { ["format"] = ["dataUrl"], ["size"] = ["180"] }),
    ];

    Assert.Equal(cases.Count, actual.Length);
    for (var i = 0; i < 7; i++)
    {
      Assert.Equal(cases[i]!["status"]!.GetValue<int>(), actual[i].Status);
      Assert.True(JsonNode.DeepEquals(cases[i]!["body"], actual[i].JsonBody));
    }

    Assert.Equal(200, actual[7].Status);
    Assert.Equal(QrCode.PngContentType, actual[7].Headers["Content-Type"]);
    Assert.Equal(actual[7].BufferBody!.Length.ToString(), actual[7].Headers["Content-Length"]);
    var dec7 = JsonNode.Parse(await Published.Run("qr-code.mjs", JsonSerializer.Serialize(new { decodePngBase64 = Convert.ToBase64String(actual[7].BufferBody!) })))!.AsObject();
    Assert.Equal("https://molecule.dev/qr", dec7["data"]!.GetValue<string>());
    Assert.Equal(cases[7]!["body"]!["width"]!.GetValue<int>(), dec7["width"]!.GetValue<int>());

    Assert.Equal(200, actual[8].Status);
    Assert.Equal(QrCode.SvgContentType, actual[8].Headers["Content-Type"]);
    Assert.StartsWith("<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"180\" height=\"180\"", actual[8].TextBody!);
    Assert.Contains("fill=\"#111\"", actual[8].TextBody!);
    Assert.Contains("fill=\"#eee\"", actual[8].TextBody!);

    Assert.Equal(200, actual[9].Status);
    Assert.Equal("text/plain; charset=utf-8", actual[9].Headers["Content-Type"]);
    Assert.StartsWith("data:image/svg+xml;base64,", actual[9].TextBody!);
    var decodedSvg = Encoding.UTF8.GetString(Convert.FromBase64String(actual[9].TextBody!["data:image/svg+xml;base64,".Length..]));
    Assert.StartsWith("<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"180\" height=\"180\"", decodedSvg);
  }
}
