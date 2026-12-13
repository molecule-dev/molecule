using System.IO.Compression;
using System.Text;
using System.Text.Json.Nodes;
using Molecule.Utilities;
using Xunit;

namespace Molecule.Tests;

public sealed class MediaUtilitiesTests
{
  [Fact]
  public async Task ImageCompositorMatchesPublishedContract()
  {
    var expected = await Published.RunJson("media-utilities.mjs", "{\"mode\":\"image-compositor\"}");

    var hex3 = ImageCompositor.ParseCssColor("#f80")!.Value;
    Assert.Equal(expected["colors"]!["hex3"]!["r"]!.GetValue<int>(), hex3.R);
    Assert.Equal(expected["colors"]!["hex3"]!["g"]!.GetValue<int>(), hex3.G);
    Assert.Equal(expected["colors"]!["hex3"]!["b"]!.GetValue<int>(), hex3.B);
    Assert.Equal(expected["colors"]!["hex3"]!["a"]!.GetValue<int>(), hex3.A);

    var hex8 = ImageCompositor.ParseCssColor("#11223380")!.Value;
    Assert.Equal(expected["colors"]!["hex8"]!["a"]!.GetValue<int>(), hex8.A);

    var rgba = ImageCompositor.ParseCssColor("rgba(100, 150, 200, 0.5)")!.Value;
    Assert.Equal(expected["colors"]!["rgba"]!["r"]!.GetValue<int>(), rgba.R);
    Assert.Equal(expected["colors"]!["rgba"]!["a"]!.GetValue<int>(), rgba.A);
    Assert.Null(ImageCompositor.ParseCssColor("notacolor"));

    Assert.Equal(expected["blends"]!["normal"]!.GetValue<int>(), ImageCompositor.BlendChannel("normal", 100, 200));
    Assert.Equal(expected["blends"]!["multiply"]!.GetValue<int>(), ImageCompositor.BlendChannel("multiply", 128, 200));
    Assert.Equal(expected["blends"]!["screen"]!.GetValue<int>(), ImageCompositor.BlendChannel("screen", 128, 200));
    Assert.Equal(expected["blends"]!["overlayDark"]!.GetValue<int>(), ImageCompositor.BlendChannel("overlay", 100, 80));
    Assert.Equal(expected["blends"]!["overlayLight"]!.GetValue<int>(), ImageCompositor.BlendChannel("overlay", 100, 200));

    var lerped = ImageCompositor.LerpRgba(new(0, 100, 200, 255), new(200, 0, 100, 127), 0.5);
    Assert.Equal(expected["lerped"]!["r"]!.GetValue<int>(), lerped.R);
    Assert.Equal(expected["lerped"]!["g"]!.GetValue<int>(), lerped.G);
    Assert.Equal(expected["lerped"]!["b"]!.GetValue<int>(), lerped.B);
    Assert.Equal(expected["lerped"]!["a"]!.GetValue<int>(), lerped.A);

    var raw = await ImageCompositor.CompositeRgbaAsync(new LayeredImage(
      4,
      2,
      [
        new CompositeLayer("fill", new LayerPosition(0, 0, 2, 2), Opacity: 0.5, BlendMode: "normal", Color: "#ff0000"),
        new CompositeLayer("fill", new LayerPosition(1, 0, 2, 2), Opacity: 1.0, BlendMode: "multiply", Color: "#0000ff"),
      ],
      Background: "#ffffff"));
    var expectedPixels = expected["pixels"]!.AsArray().Select(n => (byte)n!.GetValue<int>()).ToArray();
    Assert.Equal(expectedPixels, raw.Data);

    var png = ImageCompositor.EncodePng(raw);
    Assert.Equal(new byte[] { 0x89, 0x50, 0x4E, 0x47 }, png[..4]);
  }

  [Fact]
  public async Task CanvasRenderMatchesPublishedContract()
  {
    var expected = await Published.RunJson("media-utilities.mjs", "{\"mode\":\"canvas-render\"}");
    var doc = new CanvasDocument(
      200,
      100,
      [
        new CanvasLayer("rect", X: 10, Y: 20, Width: 80, Height: 40, Radius: 6, Fill: "#224466", Stroke: "#000000", StrokeWidth: 2),
        new CanvasLayer("ellipse", X: 100, Y: 10, Width: 60, Height: 40, Fill: "#ffaa00", Opacity: 0.75),
        new CanvasLayer("line", X1: 0, Y1: 0, X2: 200, Y2: 100, Stroke: "#ff0000", StrokeWidth: 1.5),
        new CanvasLayer("text", X: 20, Y: 80, Text: "Hello <World> & Co", FontSize: 18, Align: "center", Baseline: "middle", Fill: "#111111"),
      ],
      Background: "#f0f4f8");

    var svg = Encoding.UTF8.GetString(CanvasRender.RenderSvg(doc, new("svg")));
    Assert.Equal(expected["svg"]!.GetValue<string>(), svg);

    var scaled = CanvasRender.RenderDocument(doc, new("svg", Width: 400, Height: 200));
    Assert.Equal(expected["scaledSvg"]!.GetValue<string>(), Encoding.UTF8.GetString(scaled.Buffer));
    Assert.Equal(expected["svgContentType"]!.GetValue<string>(), scaled.ContentType);
    Assert.Equal(expected["svgExtension"]!.GetValue<string>(), scaled.Extension);

    var pdf = Encoding.Latin1.GetString(CanvasRender.RenderPdf(doc, new("pdf")));
    Assert.Equal(expected["pdfLatin1"]!.GetValue<string>(), pdf);

    var png = CanvasRender.RenderDocument(doc, new("png"));
    Assert.Equal("image/png", png.ContentType);
    Assert.Equal(new byte[] { 0x89, 0x50, 0x4E, 0x47 }, png.Buffer[..4]);
  }

  [Fact]
  public async Task AnimationRendererMatchesPublishedContract()
  {
    var expected = await Published.RunJson("media-utilities.mjs", "{\"mode\":\"animation-renderer\"}");

    Assert.Equal(expected["easings"]!["linear"]!.GetValue<double>(), AnimationRenderer.ApplyEasing(0.25, "linear"), 6);
    Assert.Equal(expected["easings"]!["step"]!.GetValue<double>(), AnimationRenderer.ApplyEasing(0.5, "step"), 6);
    Assert.Equal(expected["easings"]!["easeIn"]!.GetValue<double>(), AnimationRenderer.ApplyEasing(0.5, "ease-in"), 6);
    Assert.Equal(expected["easings"]!["easeOut"]!.GetValue<double>(), AnimationRenderer.ApplyEasing(0.5, "ease-out"), 6);
    Assert.Equal(expected["easings"]!["easeInOutLow"]!.GetValue<double>(), AnimationRenderer.ApplyEasing(0.25, "ease-in-out"), 6);
    Assert.Equal(expected["easings"]!["easeInOutHigh"]!.GetValue<double>(), AnimationRenderer.ApplyEasing(0.75, "ease-in-out"), 6);
    Assert.Equal(expected["lerpVal"]!.GetValue<double>(), AnimationRenderer.Lerp(10, 30, 0.25), 6);
    Assert.Equal(expected["colorMid"]!.GetValue<string>(), AnimationRenderer.LerpColor("#000000", "#ffffff", 0.5));
    Assert.Equal(expected["colorAlpha"]!.GetValue<string>(), AnimationRenderer.LerpColor("#ff0000ff", "#0000ff00", 0.5));

    var trackVal = AnimationRenderer.ValueAtTime(
      [
        new AnimationKeyframe(0, JsonValue.Create(0)!, "ease-in"),
        new AnimationKeyframe(2, JsonValue.Create(100)!),
      ],
      1);
    Assert.Equal(expected["trackVal"]!.GetValue<double>(), trackVal!.GetValue<double>(), 6);

    var lottie = AnimationRenderer.ToLottie(
      new AnimationDocument(
        Duration: 2,
        Fps: 30,
        Width: 640,
        Height: 360,
        Layers:
        [
          new AnimationLayer(
            Id: "box",
            Kind: "rect",
            Shape: new JsonObject { ["width"] = 50, ["height"] = 50, ["fill"] = "#ff0000" },
            Transform: new AnimationTransform(X: 10, Y: 20, ScaleX: 1, Opacity: 1),
            Tracks: new Dictionary<string, IReadOnlyList<AnimationKeyframe>>
            {
              ["transform.x"] =
              [
                new AnimationKeyframe(0, JsonValue.Create(10)!, "linear"),
                new AnimationKeyframe(2, JsonValue.Create(110)!, "ease-out"),
              ],
              ["transform.opacity"] =
              [
                new AnimationKeyframe(0, JsonValue.Create(0)!, "ease-in"),
                new AnimationKeyframe(1, JsonValue.Create(1)!),
              ],
            }),
        ]),
      fps: 30,
      width: 640,
      height: 360);
    Assert.True(JsonNode.DeepEquals(expected["lottie"], lottie));
  }

  [Fact]
  public async Task AudioRenderMatchesPublishedContract()
  {
    var expected = await Published.RunJson("media-utilities.mjs", "{\"mode\":\"audio-render\"}");

    var cmd = AudioRender.BuildFfmpegArgs(
      new AudioSession(
        Duration: 5,
        MasterVolume: 0.8,
        Channels:
        [
          new AudioChannel(
            Id: "vocals",
            Volume: 1.2,
            Pan: -0.25,
            Effects:
            [
              new AudioEffect("gain", new Dictionary<string, object> { ["gain"] = 1.5 }),
              new AudioEffect("lowpass", new Dictionary<string, object> { ["frequency"] = 8000 }),
            ],
            Clips:
            [
              new AudioClip("/media/v1.wav", 0.5, 2.5, 0.25),
              new AudioClip("/media/v2.wav", 3, 2),
            ]),
          new AudioChannel("muted_ch", [new AudioClip("/media/m.wav", 0, 1)], Muted: true),
        ]),
      new AudioRenderOptions("mp3", 48000, 2, "192k"),
      "/out/mix.mp3");

    var expArgs = expected["cmd"]!["args"]!.AsArray().Select(n => n!.GetValue<string>()).ToArray();
    Assert.Equal(expArgs, cmd.Args);
    Assert.Equal(expected["cmd"]!["filterGraph"]!.GetValue<string>(), cmd.FilterGraph);
    Assert.Equal(expected["cmd"]!["outputStreamLabel"]!.GetValue<string>(), cmd.OutputStreamLabel);

    var silent = AudioRender.BuildFfmpegArgs(
      new AudioSession(3, []),
      new AudioRenderOptions("wav", 44100, 1),
      "/out/silent.wav");
    Assert.Equal(expected["silent"]!["args"]!.AsArray().Select(n => n!.GetValue<string>()).ToArray(), silent.Args);

    var badPath = Assert.Throws<ArgumentException>(() => AudioRender.SanitizeAudioPath("-bad.wav", "clip"));
    Assert.Equal(expected["badPathErr"]!.GetValue<string>(), badPath.Message);
    var badId = Assert.Throws<ArgumentException>(() => AudioRender.AssertSafeChannelId("bad;id"));
    Assert.Equal(expected["badIdErr"]!.GetValue<string>(), badId.Message);
  }

  [Fact]
  public async Task VideoRenderMatchesPublishedContract()
  {
    var expected = await Published.RunJson("media-utilities.mjs", "{\"mode\":\"video-render\"}");

    var args = VideoRender.BuildFfmpegArgs(
      new VideoTimeline(
        Duration: 10,
        Resolution: new(1280, 720),
        Fps: 30,
        Tracks:
        [
          new VideoTrack(
            Id: "v1",
            Kind: "video",
            Clips: [new VideoClip("c1", "/media/clip1.mp4", 0, 5, SourceStart: 1.5)],
            Effects:
            [
              new VideoEffect("fade-in", 0, 1),
              new VideoEffect("scale", 0, 5, new Dictionary<string, double> { ["width"] = 640, ["height"] = 360 }),
            ]),
        ]),
      new VideoRenderOptions("/out/video.mp4", "mp4", "libx264", Crf: 23));

    var expArgs = expected["args"]!.AsArray().Select(n => n!.GetValue<string>()).ToArray();
    Assert.Equal(expArgs, args);

    var crop = VideoRender.EffectToFilter(new VideoEffect("crop", 0, 2, new Dictionary<string, double>
    {
      ["width"] = 320,
      ["height"] = 240,
      ["x"] = 10,
      ["y"] = 20,
    }));
    Assert.Equal(expected["crop"]!.GetValue<string>(), crop);

    var oddErr = Assert.Throws<ArgumentException>(() => VideoRender.AssertEvenDimension(101, "width"));
    Assert.Equal(expected["oddErr"]!.GetValue<string>(), oddErr.Message);
  }

  [Fact]
  public async Task ExportPptxMatchesPublishedContract()
  {
    var expected = await Published.RunJson("media-utilities.mjs", "{\"mode\":\"export-pptx\"}");

    var res = ExportPptx.Export(new PptxDeck(
      Slides:
      [
        new PptxSlide(
          Layout: "widescreen",
          Elements: [new SlideElement("text", 1, 1, 8, 1, Body: "Hello Slides")]),
      ],
      Title: "Q4 Report: <2026>?",
      Author: "Ada"));

    Assert.Equal(expected["filename"]!.GetValue<string>(), res.Filename);
    Assert.Equal(expected["contentType"]!.GetValue<string>(), res.ContentType);
    Assert.Equal(expected["zipMagic"]!.GetValue<string>(), Encoding.ASCII.GetString(res.Buffer, 0, 2));
    Assert.Equal(expected["sanitizedBlank"]!.GetValue<string>(), ExportPptx.SanitizeFilename("///"));

    Assert.Equal(expected["sniffIcns"]!.GetValue<string>(), ExportPptx.SniffBlockedFormat([0x69, 0x63, 0x6E, 0x73, 0, 0, 0, 0]));
    Assert.Equal(expected["sniffJxl"]!.GetValue<string>(), ExportPptx.SniffBlockedFormat([0xFF, 0x0A, 0, 0]));
    Assert.Equal(expected["sniffHeic"]!.GetValue<string>(), ExportPptx.SniffBlockedFormat([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63]));
    Assert.Equal(expected["sniffPngMime"]!.GetValue<string>(), ExportPptx.SniffImageMime([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A]));
    Assert.Equal(expected["blockedLabel"]!.GetValue<string>(), ExportPptx.BlockedFormatFromLabel("photo.heic"));

    Assert.Throws<InvalidOperationException>(() =>
      ExportPptx.Export(new PptxDeck([new PptxSlide([new SlideElement("image", Bytes: [0x69, 0x63, 0x6E, 0x73, 0, 0, 0, 0])])])));

    using var zip = new ZipArchive(new MemoryStream(res.Buffer), ZipArchiveMode.Read);
    Assert.NotNull(zip.GetEntry("ppt/presentation.xml"));
    Assert.NotNull(zip.GetEntry("ppt/slides/slide1.xml"));
  }
}
