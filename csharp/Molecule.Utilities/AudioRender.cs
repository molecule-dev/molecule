using System.Globalization;
using System.Text.RegularExpressions;

namespace Molecule.Utilities;

public sealed record AudioEffect(string Kind, IReadOnlyDictionary<string, object>? Params = null);

public sealed record AudioClip(string AudioUrl, double StartTime, double Duration, double? SourceOffset = null);

public sealed record AudioChannel(
  string Id,
  IReadOnlyList<AudioClip> Clips,
  double? Volume = null,
  double? Pan = null,
  bool Muted = false,
  IReadOnlyList<AudioEffect>? Effects = null);

public sealed record AudioSession(
  double Duration,
  IReadOnlyList<AudioChannel> Channels,
  double? MasterVolume = null);

public sealed record AudioRenderOptions(
  string Format = "wav",
  int SampleRate = 44100,
  int Channels = 2,
  string? Bitrate = null,
  bool AllowRemoteSources = false);

public sealed record AudioFfmpegCommand(
  IReadOnlyList<string> Args,
  string FilterGraph,
  string OutputStreamLabel);

public static class AudioRender
{
  static readonly Regex UnsafePathChars = new(@"[\x00-\x1f\x7f]", RegexOptions.CultureInvariant);
  static readonly Regex SafeChannelId = new(@"^[A-Za-z0-9_-]{1,64}$", RegexOptions.CultureInvariant);
  static readonly Regex SafeFilterToken = new(@"^[A-Za-z0-9._+-]+$", RegexOptions.CultureInvariant);
  static readonly Regex SchemeRe = new(@"^[A-Za-z][A-Za-z0-9+.-]*:", RegexOptions.CultureInvariant);

  const string LocalProtocols = "file";
  const string RemoteProtocols = "file,http,https,tcp,tls,crypto";

  public static string SanitizeAudioPath(string? value, string label)
  {
    if (string.IsNullOrEmpty(value)) throw new ArgumentException($"{label}: must be a non-empty string");
    if (UnsafePathChars.IsMatch(value)) throw new ArgumentException($"{label}: contains a control character");
    if (value.StartsWith('-')) throw new ArgumentException($"{label}: must not start with '-'");
    if (value.Split(['/', '\\']).Any(s => s == "..")) throw new ArgumentException($"{label}: must not contain '..' path segments");
    return value;
  }

  public static string AssertSafeChannelId(string? value)
  {
    if (string.IsNullOrEmpty(value) || !SafeChannelId.IsMatch(value))
      throw new ArgumentException("channel id must be 1-64 characters of [A-Za-z0-9_-]");
    return value;
  }

  public static bool HasTraversalSegment(string value) =>
    value.Split(['/', '\\']).Any(s => s == "..");

  public static string ResolveMediaSource(string? source, string mediaRoot, string label)
  {
    if (string.IsNullOrEmpty(source)) throw new ArgumentException($"{label} must be a non-empty string");
    if (SchemeRe.IsMatch(source)) throw new ArgumentException($"{label} must be a path inside the media root, not a URL");
    if (HasTraversalSegment(source)) throw new ArgumentException($"{label} must not contain '..' segments");

    var root = Path.GetFullPath(mediaRoot);
    var resolved = Path.IsPathRooted(source) ? Path.GetFullPath(source) : Path.GetFullPath(Path.Combine(root, source));
    var rel = Path.GetRelativePath(root, resolved);
    if (rel is "" or "." || rel.StartsWith("..", StringComparison.Ordinal) || Path.IsPathRooted(rel))
      throw new ArgumentException($"{label} must resolve to a file inside the media root");

    if (!File.Exists(resolved) && !Directory.Exists(resolved))
      throw new ArgumentException($"{label} must be an existing file inside the media root");

    var realRoot = ResolveRealPath(root);
    var realTarget = ResolveRealPath(resolved);
    var realRel = Path.GetRelativePath(realRoot, realTarget);
    if (realRel is "" or "." || realRel.StartsWith("..", StringComparison.Ordinal) || Path.IsPathRooted(realRel))
      throw new ArgumentException($"{label} must resolve to a file inside the media root");
    return realTarget;
  }

  static string ResolveRealPath(string path)
  {
    var info = new FileInfo(path);
    var resolved = info.ResolveLinkTarget(returnFinalTarget: true);
    return resolved != null ? Path.GetFullPath(resolved.FullName) : Path.GetFullPath(path);
  }

  public static string CreateOutputPath(string outputDir, string extension) =>
    Path.Combine(Path.GetFullPath(outputDir), $"{Guid.NewGuid()}.{extension}");

  static string EscapeFilterValue(object value)
  {
    if (value is double d)
    {
      if (!double.IsFinite(d)) throw new ArgumentException($"Filter value must be finite, received {d}");
      return d.ToString("G15", CultureInfo.InvariantCulture);
    }
    if (value is int i) return i.ToString(CultureInfo.InvariantCulture);
    if (value is long l) return l.ToString(CultureInfo.InvariantCulture);
    if (value is float f)
    {
      if (!float.IsFinite(f)) throw new ArgumentException($"Filter value must be finite, received {f}");
      return f.ToString("G7", CultureInfo.InvariantCulture);
    }
    var s = value.ToString() ?? "";
    if (!SafeFilterToken.IsMatch(s))
      throw new ArgumentException($"Filter value must match /^[A-Za-z0-9._+-]+$/, received \"{s}\"");
    return s;
  }

  static string? EffectToFilter(AudioEffect effect)
  {
    var p = effect.Params;
    object? Get(string k) => p != null && p.TryGetValue(k, out var v) ? v : null;
    return effect.Kind switch
    {
      "gain" => (Get("gain") ?? Get("value")) is { } g ? $"volume={EscapeFilterValue(g)}" : null,
      "lowpass" => $"lowpass=f={EscapeFilterValue(Get("frequency") ?? Get("f") ?? 1000)}",
      "highpass" => $"highpass=f={EscapeFilterValue(Get("frequency") ?? Get("f") ?? 1000)}",
      "reverb" => $"aecho=0.8:0.9:{EscapeFilterValue(Get("delays") ?? "60")}:{EscapeFilterValue(Get("decays") ?? "0.4")}",
      _ => null,
    };
  }

  static (List<string> Filters, string OutLabel, int InputCount) BuildChannelFilters(AudioChannel channel, int channelInputIndex)
  {
    var filters = new List<string>();
    var clipLabels = new List<string>();

    for (int clipIdx = 0; clipIdx < channel.Clips.Count; clipIdx++)
    {
      var clip = channel.Clips[clipIdx];
      var inputIdx = channelInputIndex + clipIdx;
      var clipLabel = $"c{channel.Id}_{clipIdx}";
      var startMs = Math.Max(0, (long)Math.Floor(clip.StartTime * 1000.0 + 0.5));
      var durationS = Math.Max(0.0, clip.Duration);

      var parts = new List<string>();
      if (clip.SourceOffset is { } off && off > 0)
        parts.Add($"atrim=start={EscapeFilterValue(off)}");
      parts.Add($"atrim=duration={EscapeFilterValue(durationS)}");
      parts.Add("asetpts=PTS-STARTPTS");
      if (startMs > 0) parts.Add($"adelay={startMs}|{startMs}");

      filters.Add($"[{inputIdx}:a]{string.Join(',', parts)}[{clipLabel}]");
      clipLabels.Add($"[{clipLabel}]");
    }

    var channelMixedLabel = $"ch{channel.Id}_mixed";
    var inputCount = channel.Clips.Count;
    if (clipLabels.Count == 0) return (filters, "", inputCount);

    if (clipLabels.Count == 1)
      filters.Add($"{clipLabels[0]}anull[{channelMixedLabel}]");
    else
      filters.Add($"{string.Concat(clipLabels)}amix=inputs={clipLabels.Count}:duration=longest:dropout_transition=0[{channelMixedLabel}]");

    var postFilters = new List<string>();
    if (channel.Volume is { } vol && vol != 1.0)
      postFilters.Add($"volume={EscapeFilterValue(vol)}");
    if (channel.Pan is { } pan && pan != 0.0)
    {
      var left = Math.Max(0.0, 1.0 - pan);
      var right = Math.Max(0.0, 1.0 + pan);
      postFilters.Add($"pan=stereo|c0={EscapeFilterValue(left.ToString("0.0000", CultureInfo.InvariantCulture))}*c0|c1={EscapeFilterValue(right.ToString("0.0000", CultureInfo.InvariantCulture))}*c1");
    }
    if (channel.Effects != null)
    {
      foreach (var effect in channel.Effects)
      {
        var frag = EffectToFilter(effect);
        if (frag != null) postFilters.Add(frag);
      }
    }

    if (postFilters.Count == 0) return (filters, channelMixedLabel, inputCount);
    var finalLabel = $"ch{channel.Id}_out";
    filters.Add($"[{channelMixedLabel}]{string.Join(',', postFilters)}[{finalLabel}]");
    return (filters, finalLabel, inputCount);
  }

  public static AudioFfmpegCommand BuildFfmpegArgs(AudioSession session, AudioRenderOptions options, string outputPath)
  {
    var safeOutput = SanitizeAudioPath(outputPath, "outputPath");
    var protocols = options.AllowRemoteSources ? RemoteProtocols : LocalProtocols;
    var args = new List<string> { "-nostdin", "-y", "-hide_banner", "-loglevel", "error" };

    var inputIndex = 0;
    var filterFragments = new List<string>();
    var activeChannelLabels = new List<string>();

    foreach (var channel in session.Channels)
    {
      if (channel.Muted || channel.Clips.Count == 0) continue;
      AssertSafeChannelId(channel.Id);
      foreach (var clip in channel.Clips)
      {
        args.AddRange(["-protocol_whitelist", protocols, "-i", SanitizeAudioPath(clip.AudioUrl, $"channel {channel.Id} clip audioUrl")]);
      }
      var (filters, outLabel, inputCount) = BuildChannelFilters(channel, inputIndex);
      inputIndex += inputCount;
      filterFragments.AddRange(filters);
      if (!string.IsNullOrEmpty(outLabel)) activeChannelLabels.Add($"[{outLabel}]");
    }

    string outputLabel;
    if (activeChannelLabels.Count == 0)
    {
      args.AddRange([
        "-f", "lavfi",
        "-t", EscapeFilterValue(session.Duration),
        "-i", $"anullsrc=channel_layout={(options.Channels == 1 ? "mono" : "stereo")}:sample_rate={EscapeFilterValue(options.SampleRate)}",
      ]);
      filterFragments.Add($"[{inputIndex}:a]anull[silent]");
      outputLabel = "silent";
    }
    else if (activeChannelLabels.Count == 1)
    {
      outputLabel = activeChannelLabels[0][1..^1];
    }
    else
    {
      outputLabel = "mix";
      filterFragments.Add($"{string.Concat(activeChannelLabels)}amix=inputs={activeChannelLabels.Count}:duration=longest:dropout_transition=0[{outputLabel}]");
    }

    if (session.MasterVolume is { } masterVol && masterVol != 1.0)
    {
      var next = $"{outputLabel}_master";
      filterFragments.Add($"[{outputLabel}]volume={EscapeFilterValue(masterVol)}[{next}]");
      outputLabel = next;
    }

    var filterGraph = string.Join(';', filterFragments);
    if (!string.IsNullOrEmpty(filterGraph))
      args.AddRange(["-filter_complex", filterGraph, "-map", $"[{outputLabel}]"]);

    args.AddRange(["-ar", EscapeFilterValue(options.SampleRate), "-ac", EscapeFilterValue(options.Channels)]);
    switch (options.Format)
    {
      case "wav": args.AddRange(["-c:a", "pcm_s16le", "-f", "wav"]); break;
      case "mp3":
        args.AddRange(["-c:a", "libmp3lame", "-f", "mp3"]);
        if (!string.IsNullOrEmpty(options.Bitrate)) args.AddRange(["-b:a", EscapeFilterValue(options.Bitrate)]);
        break;
      case "flac": args.AddRange(["-c:a", "flac", "-f", "flac"]); break;
      default: throw new ArgumentException($"Unsupported audio format: {options.Format}");
    }
    args.Add(safeOutput);
    return new(args, filterGraph, outputLabel);
  }
}
