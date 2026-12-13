package dev.molecule;

import java.util.*;
import java.util.concurrent.ConcurrentHashMap;
import java.util.regex.Pattern;

/** Media compositing, animation, audio render, and video render utilities. */
public final class MediaRenderUtilities {
  private MediaRenderUtilities() {}

  // ---- @molecule/api-image-compositor ----
  public static final class ImageCompositor {
    public record Rgba(int r, int g, int b, int a) {}

    public static int clamp(double value, int min, int max) {
      return (int) Math.max(min, Math.min(max, Math.round(value)));
    }

    public static Rgba parseCssColor(String color) {
      if (color == null || color.isBlank()) throw new IllegalArgumentException("Empty color");
      String s = color.trim();
      if (s.startsWith("#")) {
        String hex = s.substring(1);
        if (hex.length() == 3) {
          int r = Integer.parseInt("" + hex.charAt(0) + hex.charAt(0), 16);
          int g = Integer.parseInt("" + hex.charAt(1) + hex.charAt(1), 16);
          int b = Integer.parseInt("" + hex.charAt(2) + hex.charAt(2), 16);
          return new Rgba(r, g, b, 255);
        }
        if (hex.length() == 6 || hex.length() == 8) {
          int r = Integer.parseInt(hex.substring(0, 2), 16);
          int g = Integer.parseInt(hex.substring(2, 4), 16);
          int b = Integer.parseInt(hex.substring(4, 6), 16);
          int a = hex.length() == 8 ? Integer.parseInt(hex.substring(6, 8), 16) : 255;
          return new Rgba(r, g, b, a);
        }
      }
      throw new IllegalArgumentException("Unsupported CSS color: " + color);
    }

    public static String contentTypeForFormat(String format) {
      return switch (format.toLowerCase(Locale.ROOT)) {
        case "png" -> "image/png";
        case "jpg", "jpeg" -> "image/jpeg";
        case "webp" -> "image/webp";
        default -> throw new IllegalArgumentException("Unsupported format: " + format);
      };
    }

    public static String extensionForFormat(String format) {
      return switch (format.toLowerCase(Locale.ROOT)) {
        case "png" -> "png";
        case "jpg", "jpeg" -> "jpg";
        case "webp" -> "webp";
        default -> throw new IllegalArgumentException("Unsupported format: " + format);
      };
    }

    public static double blendChannel(double base, double top, String mode) {
      return switch (mode == null ? "normal" : mode) {
        case "multiply" -> base * top;
        case "screen" -> 1.0 - (1.0 - base) * (1.0 - top);
        case "darken" -> Math.min(base, top);
        case "lighten" -> Math.max(base, top);
        default -> top;
      };
    }

    public static Rgba composePixel(Rgba dst, Rgba src, String blendMode, double opacity) {
      double sa = (src.a() / 255.0) * Math.max(0.0, Math.min(1.0, opacity));
      double da = dst.a() / 255.0;
      double outA = sa + da * (1.0 - sa);
      if (outA <= 0.0) return new Rgba(0, 0, 0, 0);
      double r = blendChannel(dst.r() / 255.0, src.r() / 255.0, blendMode);
      double g = blendChannel(dst.g() / 255.0, src.g() / 255.0, blendMode);
      double b = blendChannel(dst.b() / 255.0, src.b() / 255.0, blendMode);
      int outR = clamp(((dst.r() / 255.0 * da * (1 - sa)) + r * sa) / outA * 255.0, 0, 255);
      int outG = clamp(((dst.g() / 255.0 * da * (1 - sa)) + g * sa) / outA * 255.0, 0, 255);
      int outB = clamp(((dst.b() / 255.0 * da * (1 - sa)) + b * sa) / outA * 255.0, 0, 255);
      return new Rgba(outR, outG, outB, clamp(outA * 255.0, 0, 255));
    }
  }

  // ---- @molecule/api-animation-renderer ----
  public static final class AnimationRenderer {
    public static double lerp(double a, double b, double t) {
      return a + (b - a) * t;
    }

    public static String lerpColor(String hexA, String hexB, double t) {
      var a = ImageCompositor.parseCssColor(hexA);
      var b = ImageCompositor.parseCssColor(hexB);
      int r = ImageCompositor.clamp(lerp(a.r(), b.r(), t), 0, 255);
      int g = ImageCompositor.clamp(lerp(a.g(), b.g(), t), 0, 255);
      int bl = ImageCompositor.clamp(lerp(a.b(), b.b(), t), 0, 255);
      return String.format("#%02x%02x%02x", r, g, bl);
    }

    public static double applyEasing(double t, String easing) {
      double clamped = Math.max(0.0, Math.min(1.0, t));
      return switch (easing == null ? "linear" : easing) {
        case "linear" -> clamped;
        case "ease-in", "easeIn" -> clamped * clamped;
        case "ease-out", "easeOut" -> 1.0 - (1.0 - clamped) * (1.0 - clamped);
        case "ease-in-out", "easeInOut" ->
            clamped < 0.5 ? 2 * clamped * clamped : 1 - Math.pow(-2 * clamped + 2, 2) / 2;
        default -> throw new IllegalArgumentException("Unknown easing: " + easing);
      };
    }

    public static Map<String, Object> toLottie(
        String name, int width, int height, int fps, int frames) {
      var doc = new LinkedHashMap<String, Object>();
      doc.put("v", "5.7.4");
      doc.put("fr", fps);
      doc.put("ip", 0);
      doc.put("op", frames);
      doc.put("w", width);
      doc.put("h", height);
      doc.put("nm", name);
      doc.put("layers", List.of());
      return doc;
    }
  }

  // ---- @molecule/api-audio-render ----
  public static final class AudioRender {
    public static final String DEFAULT_AUDIO_RENDER_QUEUE = "audio-render";
    private static final Set<String> ALLOWED_FORMATS =
        Set.of("mp3", "wav", "ogg", "flac", "aac", "m4a");

    public record AudioJob(
        String id, String status, String format, String outputPath, String error) {}

    public static boolean hasTraversalSegment(String path) {
      if (path == null) return false;
      for (String seg : path.replace('\\', '/').split("/")) {
        if ("..".equals(seg)) return true;
      }
      return false;
    }

    public static void assertAllowedAudioFormat(String format) {
      if (format == null || !ALLOWED_FORMATS.contains(format.toLowerCase(Locale.ROOT))) {
        throw new IllegalArgumentException("Unsupported audio format: " + format);
      }
    }

    public static List<String> buildFfmpegArgs(
        String inputPath, String outputPath, String format, int bitrateKbps) {
      assertAllowedAudioFormat(format);
      if (hasTraversalSegment(inputPath) || hasTraversalSegment(outputPath))
        throw new IllegalArgumentException("Path traversal detected");
      return List.of("-y", "-i", inputPath, "-b:a", bitrateKbps + "k", outputPath);
    }

    public static final class JobStore {
      private final Map<String, AudioJob> jobs = new ConcurrentHashMap<>();

      public AudioJob register(String id, String format, String outputPath) {
        var job = new AudioJob(id, "queued", format, outputPath, null);
        jobs.put(id, job);
        return job;
      }

      public Optional<AudioJob> get(String id) {
        return Optional.ofNullable(jobs.get(id));
      }

      public AudioJob update(String id, String status, String error) {
        return jobs.computeIfPresent(
            id, (k, v) -> new AudioJob(v.id(), status, v.format(), v.outputPath(), error));
      }

      public List<String> listIds() {
        return List.copyOf(jobs.keySet());
      }
    }
  }

  // ---- @molecule/api-video-render ----
  public static final class VideoRender {
    private static final Set<String> ALLOWED_FORMATS = Set.of("mp4", "webm", "mov", "mkv");
    private static final Set<String> ALLOWED_CODECS =
        Set.of("libx264", "libx265", "libvpx-vp9", "libaom-av1");
    private static final Pattern TIME_RE = Pattern.compile("time=(\\d+):(\\d+):(\\d+(?:\\.\\d+)?)");

    public static void assertAllowedFormat(String format) {
      if (format == null || !ALLOWED_FORMATS.contains(format.toLowerCase(Locale.ROOT)))
        throw new IllegalArgumentException("Unsupported video format: " + format);
    }

    public static void assertAllowedCodec(String codec) {
      if (codec == null || !ALLOWED_CODECS.contains(codec))
        throw new IllegalArgumentException("Unsupported video codec: " + codec);
    }

    public static void assertEvenDimension(int value, String label) {
      if (value <= 0 || value % 2 != 0)
        throw new IllegalArgumentException(label + " must be a positive even integer");
    }

    public static Double parseFfmpegProgressSeconds(String line) {
      if (line == null) return null;
      var m = TIME_RE.matcher(line);
      if (!m.find()) return null;
      int hours = Integer.parseInt(m.group(1));
      int mins = Integer.parseInt(m.group(2));
      double secs = Double.parseDouble(m.group(3));
      return hours * 3600.0 + mins * 60.0 + secs;
    }

    public static List<String> buildFfmpegArgs(
        String inputPath, String outputPath, String format, String codec, int width, int height) {
      assertAllowedFormat(format);
      assertAllowedCodec(codec);
      assertEvenDimension(width, "width");
      assertEvenDimension(height, "height");
      if (AudioRender.hasTraversalSegment(inputPath) || AudioRender.hasTraversalSegment(outputPath))
        throw new IllegalArgumentException("Path traversal detected");
      return List.of(
          "-y", "-i", inputPath, "-c:v", codec, "-vf", "scale=" + width + ":" + height, outputPath);
    }
  }
}
