using System.Globalization;
using System.Text.RegularExpressions;

namespace Molecule.Utilities;

public sealed record VideoResolution(int Width, int Height);

public sealed record VideoEffect(string Kind, double Start, double Duration, IReadOnlyDictionary<string, double>? Params = null);

public sealed record VideoClip(string Id, string Source, double Start, double Duration, double? SourceStart = null, double? Volume = null);

public sealed record VideoTrack(string Id, string Kind, IReadOnlyList<VideoClip> Clips, IReadOnlyList<VideoEffect>? Effects = null);

public sealed record VideoTimeline(double Duration, VideoResolution Resolution, double Fps, IReadOnlyList<VideoTrack> Tracks);

public sealed record VideoRenderOptions(
  string OutputPath,
  string Format,
  string Codec,
  double? Fps = null,
  VideoResolution? Resolution = null,
  double? Crf = null,
  bool AllowRemoteSources = false);

public static class VideoRender
{
  static readonly Regex SafePathRe = new(@"^[A-Za-z0-9_./:\-+@%]+$", RegexOptions.CultureInvariant);
  static readonly HashSet<string> AllowedFormats = new(StringComparer.Ordinal) { "mp4", "webm" };
  static readonly HashSet<string> AllowedCodecs = new(StringComparer.Ordinal)
  {
    "libx264", "libx265", "libvpx", "libvpx-vp9", "libaom-av1",
  };

  const string LocalProtocols = "file";
  const string RemoteProtocols = "file,http,https,tcp,tls,crypto";

  public static void AssertSafePath(string? value, string label)
  {
    if (value == null) throw new ArgumentException($"{label} must be a string");
    if (value.Length == 0 || value.Length > 2048) throw new ArgumentException($"{label} length out of range");
    if (value.StartsWith('-')) throw new ArgumentException($"{label} must not start with '-' (would be parsed as ffmpeg option)");
    if (!SafePathRe.IsMatch(value)) throw new ArgumentException($"{label} contains characters outside the safe set [A-Za-z0-9_./:\\-+@%]");
    if (value.Split('/').Any(s => s == "..")) throw new ArgumentException($"{label} must not contain '..' path segments");
  }

  public static string AssertAllowedFormat(string? value)
  {
    if (string.IsNullOrEmpty(value) || !AllowedFormats.Contains(value))
      throw new ArgumentException($"options.format must be one of: {string.Join(", ", AllowedFormats)}");
    return value;
  }

  public static string AssertAllowedCodec(string? value)
  {
    if (string.IsNullOrEmpty(value) || !AllowedCodecs.Contains(value))
      throw new ArgumentException($"options.codec must be one of: {string.Join(", ", AllowedCodecs)}");
    return value;
  }

  public static double AssertFiniteNonNegative(double value, string label, double max = 86_400)
  {
    if (!double.IsFinite(value) || value < 0) throw new ArgumentException($"{label} must be a finite non-negative number");
    if (value > max) throw new ArgumentException($"{label} exceeds maximum of {max}");
    return value;
  }

  public static int AssertEvenDimension(double value, string label)
  {
    if (!double.IsFinite(value) || Math.Floor(value) != value || value <= 0)
      throw new ArgumentException($"{label} must be a positive integer");
    var i = (int)value;
    if (i % 2 != 0) throw new ArgumentException($"{label} must be even");
    if (i > 8192) throw new ArgumentException($"{label} exceeds maximum of 8192");
    return i;
  }

  static string Num(double v) => v.ToString("G15", CultureInfo.InvariantCulture);

  public static string EffectToFilter(VideoEffect effect)
  {
    var start = AssertFiniteNonNegative(effect.Start, "effect.start");
    var duration = AssertFiniteNonNegative(effect.Duration, "effect.duration");
    var p = effect.Params;
    double? Get(string k) => p != null && p.TryGetValue(k, out var v) ? v : null;

    return effect.Kind switch
    {
      "fade-in" or "crossfade" => $"fade=t=in:st={Num(start)}:d={Num(duration)}",
      "fade-out" => $"fade=t=out:st={Num(start)}:d={Num(duration)}",
      "crop" =>
        $"crop={AssertEvenDimension(Get("width") ?? double.NaN, "effect.params.width")}:{AssertEvenDimension(Get("height") ?? double.NaN, "effect.params.height")}:{Num(AssertFiniteNonNegative(Get("x") ?? 0, "effect.params.x", 8192))}:{Num(AssertFiniteNonNegative(Get("y") ?? 0, "effect.params.y", 8192))}",
      "scale" =>
        $"scale={AssertEvenDimension(Get("width") ?? double.NaN, "effect.params.width")}:{AssertEvenDimension(Get("height") ?? double.NaN, "effect.params.height")}",
      "volume" => ValidateVolume(Get("level")),
      _ => throw new ArgumentException($"Unsupported effect kind: {effect.Kind}"),
    };
  }

  static string ValidateVolume(double? level)
  {
    if (level == null || !double.IsFinite(level.Value) || level.Value < 0 || level.Value > 8)
      throw new ArgumentException("effect.params.level must be a finite number in [0, 8]");
    return $"volume={Num(level.Value)}";
  }

  public static void AssertValidTimeline(VideoTimeline timeline)
  {
    AssertFiniteNonNegative(timeline.Duration, "timeline.duration");
    AssertEvenDimension(timeline.Resolution.Width, "timeline.resolution.width");
    AssertEvenDimension(timeline.Resolution.Height, "timeline.resolution.height");
    if (!double.IsFinite(timeline.Fps) || timeline.Fps <= 0 || timeline.Fps > 240)
      throw new ArgumentException("timeline.fps must be a finite positive number <= 240");

    foreach (var track in timeline.Tracks)
    {
      if (string.IsNullOrEmpty(track.Id)) throw new ArgumentException("track.id must be a non-empty string");
      if (track.Kind is not ("video" or "audio")) throw new ArgumentException($"track[{track.Id}].kind must be 'video' or 'audio'");
      foreach (var clip in track.Clips)
      {
        if (string.IsNullOrEmpty(clip.Id)) throw new ArgumentException($"track[{track.Id}].clip.id must be a non-empty string");
        AssertSafePath(clip.Source, $"track[{track.Id}].clip[{clip.Id}].source");
        AssertFiniteNonNegative(clip.Start, $"track[{track.Id}].clip[{clip.Id}].start");
        AssertFiniteNonNegative(clip.Duration, $"track[{track.Id}].clip[{clip.Id}].duration");
        if (clip.SourceStart.HasValue) AssertFiniteNonNegative(clip.SourceStart.Value, $"track[{track.Id}].clip[{clip.Id}].sourceStart");
        if (clip.Volume is { } vol && (!double.IsFinite(vol) || vol < 0 || vol > 8))
          throw new ArgumentException($"track[{track.Id}].clip[{clip.Id}].volume must be in [0, 8]");
      }
      if (track.Effects != null) foreach (var eff in track.Effects) EffectToFilter(eff);
    }
  }

  public static IReadOnlyList<string> BuildFfmpegArgs(VideoTimeline timeline, VideoRenderOptions options)
  {
    AssertValidTimeline(timeline);
    AssertSafePath(options.OutputPath, "options.outputPath");
    AssertAllowedFormat(options.Format);
    AssertAllowedCodec(options.Codec);

    var args = new List<string> { "-nostdin" };
    var protocols = options.AllowRemoteSources ? RemoteProtocols : LocalProtocols;

    foreach (var track in timeline.Tracks)
    {
      foreach (var clip in track.Clips)
      {
        if (clip.SourceStart is { } ss && ss > 0) args.AddRange(["-ss", Num(ss)]);
        args.AddRange(["-t", Num(clip.Duration), "-protocol_whitelist", protocols, "-i", clip.Source]);
      }
    }

    var filterTokens = new List<string>();
    foreach (var track in timeline.Tracks)
      if (track.Effects != null)
        foreach (var eff in track.Effects) filterTokens.Add(EffectToFilter(eff));
    if (filterTokens.Count > 0) args.AddRange(["-filter_complex", string.Join(',', filterTokens)]);

    args.AddRange(["-c:v", options.Codec, "-r", Num(options.Fps ?? timeline.Fps)]);
    var res = options.Resolution ?? timeline.Resolution;
    args.AddRange(["-s", $"{res.Width}x{res.Height}"]);

    if (options.Crf is { } crf)
    {
      if (!double.IsFinite(crf) || crf < 0 || crf > 63)
        throw new ArgumentException("options.crf must be a finite number in [0, 63]");
      args.AddRange(["-crf", Num(crf)]);
    }

    args.AddRange(["-f", options.Format, "-y", options.OutputPath]);
    return args;
  }
}
