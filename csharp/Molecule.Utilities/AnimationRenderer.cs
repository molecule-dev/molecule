using System.Text.Json.Nodes;

namespace Molecule.Utilities;

public sealed record AnimationKeyframe(double Time, JsonNode Value, string? Easing = null);

public sealed record AnimationTransform(
  double? X = null,
  double? Y = null,
  double? ScaleX = null,
  double? ScaleY = null,
  double? Rotation = null,
  double? Opacity = null);

public sealed record AnimationLayer(
  string Id,
  string Kind,
  JsonObject Shape,
  AnimationTransform? Transform = null,
  IReadOnlyDictionary<string, IReadOnlyList<AnimationKeyframe>>? Tracks = null);

public sealed record AnimationDocument(
  double Duration,
  IReadOnlyList<AnimationLayer> Layers,
  double Fps = 30,
  double Width = 512,
  double Height = 512,
  string? Background = null);

public static class AnimationRenderer
{
  public const string LottieVersion = "5.7.6";

  public static double ApplyEasing(double u, string? easing)
  {
    if (u <= 0) return 0;
    if (u >= 1) return 1;
    return easing switch
    {
      null or "linear" => u,
      "step" => 0,
      "ease-in" => u * u,
      "ease-out" => 1.0 - (1.0 - u) * (1.0 - u),
      "ease-in-out" => u < 0.5 ? 2.0 * u * u : 1.0 - Math.Pow(-2.0 * u + 2.0, 2.0) / 2.0,
      _ => throw new ArgumentException($"Unknown easing: {easing}"),
    };
  }

  public static double Lerp(double a, double b, double u) => a + (b - a) * u;

  public static string LerpColor(string a, string b, double u)
  {
    var ca = ParseHex(a);
    var cb = ParseHex(b);
    if (ca == null || cb == null) return u < 0.5 ? a : b;
    int r = (int)Math.Floor(Lerp(ca.Value.R, cb.Value.R, u) + 0.5);
    int g = (int)Math.Floor(Lerp(ca.Value.G, cb.Value.G, u) + 0.5);
    int bl = (int)Math.Floor(Lerp(ca.Value.B, cb.Value.B, u) + 0.5);
    int aa = (int)Math.Floor(Lerp(ca.Value.A, cb.Value.A, u) + 0.5);
    return ca.Value.HasAlpha || cb.Value.HasAlpha
      ? $"#{Hex(r)}{Hex(g)}{Hex(bl)}{Hex(aa)}"
      : $"#{Hex(r)}{Hex(g)}{Hex(bl)}";
  }

  public static JsonNode? ValueAtTime(IReadOnlyList<AnimationKeyframe> track, double t)
  {
    if (track.Count == 0) return null;
    if (track.Count == 1 || t <= track[0].Time) return track[0].Value.DeepClone();
    if (t >= track[^1].Time) return track[^1].Value.DeepClone();

    for (int i = 0; i < track.Count - 1; i++)
    {
      var a = track[i];
      var b = track[i + 1];
      if (t >= a.Time && t <= b.Time)
      {
        var span = b.Time - a.Time;
        var u = span <= 0 ? 1.0 : ApplyEasing((t - a.Time) / span, a.Easing);
        if (a.Value.GetValueKind() == System.Text.Json.JsonValueKind.Number &&
            b.Value.GetValueKind() == System.Text.Json.JsonValueKind.Number)
          return JsonValue.Create(Lerp(ToNumber(a.Value)!.Value, ToNumber(b.Value)!.Value, u));
        if (a.Value.GetValueKind() == System.Text.Json.JsonValueKind.String &&
            b.Value.GetValueKind() == System.Text.Json.JsonValueKind.String)
          return JsonValue.Create(LerpColor(a.Value.GetValue<string>(), b.Value.GetValue<string>(), u));
        return (u < 1 ? a.Value : b.Value).DeepClone();
      }
    }
    return track[^1].Value.DeepClone();
  }

  public static JsonObject ToLottie(AnimationDocument doc, double? fps = null, double? width = null, double? height = null)
  {
    var fr = fps ?? doc.Fps;
    var w = width ?? doc.Width;
    var h = height ?? doc.Height;
    var totalFrames = Math.Max(1, (int)Math.Floor(doc.Duration * fr));

    var layers = new JsonArray();
    for (int i = 0; i < doc.Layers.Count; i++)
      layers.Add(ToLottieLayer(doc.Layers[i], i, totalFrames, fr));

    return new JsonObject
    {
      ["v"] = LottieVersion,
      ["fr"] = fr,
      ["ip"] = 0,
      ["op"] = totalFrames,
      ["w"] = w,
      ["h"] = h,
      ["nm"] = "molecule-animation",
      ["ddd"] = 0,
      ["assets"] = new JsonArray(),
      ["layers"] = layers,
    };
  }

  static JsonObject ToLottieLayer(AnimationLayer layer, int index, int totalFrames, double fps) => new()
  {
    ["nm"] = layer.Id,
    ["ty"] = 4,
    ["ind"] = index,
    ["sr"] = 1,
    ["ip"] = 0,
    ["op"] = totalFrames,
    ["st"] = 0,
    ["bm"] = 0,
    ["ks"] = ToLottieTransform(layer, fps),
    ["shapes"] = new JsonArray(new JsonObject
    {
      ["ty"] = ShapeType(layer.Kind),
      ["nm"] = $"{layer.Id}-shape",
      ["kind"] = layer.Kind,
      ["payload"] = layer.Shape.DeepClone(),
    }),
  };

  static JsonObject ToLottieTransform(AnimationLayer layer, double fps)
  {
    var tracks = layer.Tracks;
    var t = layer.Transform;
    IReadOnlyList<AnimationKeyframe>? xTrack = null;
    IReadOnlyList<AnimationKeyframe>? yTrack = null;
    tracks?.TryGetValue("transform.x", out xTrack);
    tracks?.TryGetValue("transform.y", out yTrack);

    JsonObject position;
    if (xTrack != null || yTrack != null)
    {
      var times = new SortedSet<double>();
      if (xTrack != null) foreach (var kf in xTrack) times.Add(kf.Time);
      if (yTrack != null) foreach (var kf in yTrack) times.Add(kf.Time);
      var kfs = new JsonArray();
      var idx = 0;
      foreach (var time in times)
      {
        var xVal = xTrack != null && xTrack.Count > 0 ? ToNumber(xTrack[Math.Min(idx, xTrack.Count - 1)].Value) ?? t?.X ?? 0 : t?.X ?? 0;
        var yVal = yTrack != null && yTrack.Count > 0 ? ToNumber(yTrack[Math.Min(idx, yTrack.Count - 1)].Value) ?? t?.Y ?? 0 : t?.Y ?? 0;
        var easing = (xTrack != null && idx < xTrack.Count ? xTrack[idx].Easing : null) ??
                     (yTrack != null && idx < yTrack.Count ? yTrack[idx].Easing : null);
        var kfObj = new JsonObject
        {
          ["t"] = (int)Math.Floor(time * fps + 0.5),
          ["s"] = new JsonArray(xVal, yVal, 0),
        };
        AddEasingFields(kfObj, easing);
        kfs.Add(kfObj);
        idx++;
      }
      position = new JsonObject { ["a"] = 1, ["k"] = kfs };
    }
    else
    {
      position = new JsonObject { ["a"] = 0, ["k"] = new JsonArray(t?.X ?? 0, t?.Y ?? 0, 0) };
    }

    IReadOnlyList<AnimationKeyframe>? scaleXTrack = null;
    IReadOnlyList<AnimationKeyframe>? rotTrack = null;
    IReadOnlyList<AnimationKeyframe>? opTrack = null;
    tracks?.TryGetValue("transform.scaleX", out scaleXTrack);
    tracks?.TryGetValue("transform.rotation", out rotTrack);
    tracks?.TryGetValue("transform.opacity", out opTrack);

    return new JsonObject
    {
      ["a"] = new JsonObject { ["a"] = 0, ["k"] = new JsonArray(0, 0, 0) },
      ["p"] = position,
      ["s"] = ScalarTrack(scaleXTrack, (t?.ScaleX ?? 1) * 100, fps, scale100: true),
      ["r"] = ScalarTrack(rotTrack, t?.Rotation ?? 0, fps, scale100: false),
      ["o"] = ScalarTrack(opTrack, (t?.Opacity ?? 1) * 100, fps, scale100: true),
    };
  }

  static JsonObject ScalarTrack(IReadOnlyList<AnimationKeyframe>? track, double staticValue, double fps, bool scale100)
  {
    if (track == null || track.Count == 0) return new JsonObject { ["a"] = 0, ["k"] = staticValue };
    if (track.Count == 1)
    {
      var v = ToNumber(track[0].Value) ?? staticValue;
      return new JsonObject { ["a"] = 0, ["k"] = scale100 ? v * 100 : v };
    }
    var kfs = new JsonArray();
    foreach (var kf in track)
    {
      var val = ToNumber(kf.Value) ?? 0;
      var obj = new JsonObject
      {
        ["t"] = (int)Math.Floor(kf.Time * fps + 0.5),
        ["s"] = new JsonArray(scale100 ? val * 100 : val),
      };
      AddEasingFields(obj, kf.Easing);
      kfs.Add(obj);
    }
    return new JsonObject { ["a"] = 1, ["k"] = kfs };
  }

  static void AddEasingFields(JsonObject target, string? easing)
  {
    switch (easing)
    {
      case null or "linear":
        target["i"] = new JsonObject { ["x"] = new JsonArray(1), ["y"] = new JsonArray(1) };
        target["o"] = new JsonObject { ["x"] = new JsonArray(0), ["y"] = new JsonArray(0) };
        break;
      case "step":
        target["h"] = 1;
        break;
      case "ease-in":
        target["i"] = new JsonObject { ["x"] = new JsonArray(1), ["y"] = new JsonArray(1) };
        target["o"] = new JsonObject { ["x"] = new JsonArray(0.42), ["y"] = new JsonArray(0) };
        break;
      case "ease-out":
        target["i"] = new JsonObject { ["x"] = new JsonArray(0.58), ["y"] = new JsonArray(1) };
        target["o"] = new JsonObject { ["x"] = new JsonArray(0), ["y"] = new JsonArray(0) };
        break;
      case "ease-in-out":
        target["i"] = new JsonObject { ["x"] = new JsonArray(0.58), ["y"] = new JsonArray(1) };
        target["o"] = new JsonObject { ["x"] = new JsonArray(0.42), ["y"] = new JsonArray(0) };
        break;
      default:
        throw new ArgumentException($"Unknown easing: {easing}");
    }
  }

  static string ShapeType(string kind) => kind switch
  {
    "rect" => "rc",
    "ellipse" => "el",
    "line" or "path" => "sh",
    "text" => "tx",
    "image" => "im",
    "group" => "gr",
    _ => throw new ArgumentException($"Unknown shape kind: {kind}"),
  };

  static double? ToNumber(JsonNode node) =>
    node.GetValueKind() == System.Text.Json.JsonValueKind.Number
      ? double.Parse(node.ToJsonString(), System.Globalization.CultureInfo.InvariantCulture)
      : null;

  static (int R, int G, int B, int A, bool HasAlpha)? ParseHex(string s)
  {
    if (string.IsNullOrEmpty(s) || s[0] != '#') return null;
    var body = s[1..];
    try
    {
      if (body.Length == 3)
        return (Convert.ToInt32(new string(body[0], 2), 16), Convert.ToInt32(new string(body[1], 2), 16), Convert.ToInt32(new string(body[2], 2), 16), 255, false);
      if (body.Length == 6)
        return (Convert.ToInt32(body[..2], 16), Convert.ToInt32(body[2..4], 16), Convert.ToInt32(body[4..6], 16), 255, false);
      if (body.Length == 8)
        return (Convert.ToInt32(body[..2], 16), Convert.ToInt32(body[2..4], 16), Convert.ToInt32(body[4..6], 16), Convert.ToInt32(body[6..8], 16), true);
    }
    catch (FormatException) { }
    return null;
  }

  static string Hex(int n) => Math.Clamp(n, 0, 255).ToString("x2");
}
