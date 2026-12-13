package dev.molecule;

import java.nio.charset.StandardCharsets;
import java.security.*;
import java.util.*;
import java.util.function.UnaryOperator;
import java.util.regex.Pattern;

public final class StackFingerprint {
  private StackFingerprint() {}

  public record Input(String type, String message, String stack) {}

  public record Options(
      int topFrames,
      boolean includeType,
      boolean includeMessage,
      List<UnaryOperator<String>> pathNormalizers) {
    public Options() {
      this(5, true, false, List.of());
    }
  }

  public record Frame(
      String function,
      String file,
      Integer line,
      Integer column,
      boolean isEval,
      boolean isNative,
      String raw) {}

  public record Normalized(String function, String file) {}

  public record Group(String fingerprint, int count, Input sampleError) {}

  private static final Pattern V8 = Pattern.compile("^at\\s+(?:(.+?)\\s+\\()?(.*?)\\)?$");
  private static final Pattern MOZ = Pattern.compile("^(.*?)@(.+)$");
  private static final Pattern LOCATION = Pattern.compile("^(.*?):(\\d+)(?::(\\d+))?$");
  private static final Pattern ALIAS = Pattern.compile("\\s+\\[as\\s+[^\\]]+\\]\\s*$");

  public static List<Frame> parseStackFrames(String stack) {
    if (stack == null) return List.of();
    var lines = stack.lines().map(String::strip).filter(s -> !s.isEmpty()).toList();
    var frames = new ArrayList<Frame>();
    for (int i = 0; i < lines.size(); i++) {
      String raw = lines.get(i);
      if (i == 0 && !raw.contains("@") && !raw.matches("^at\\b.*")) continue;
      var v = V8.matcher(raw);
      var moz = MOZ.matcher(raw);
      boolean eval = false, nativeCode = false;
      String fn, loc;
      if (raw.startsWith("at ") && v.matches()) {
        fn = Objects.toString(v.group(1), "<anonymous>").strip();
        loc = raw.equals("at <anonymous>") ? "" : v.group(2).strip().replaceFirst("^\\(", "");
        eval = fn.equals("eval") || loc.matches(".*\\beval at\\b.*");
        if (eval) loc = loc.replaceFirst("^.*?eval at .+?, (.+)$", "$1");
        fn = ALIAS.matcher(fn).replaceFirst("");
        if (loc.isEmpty() && fn.contains(":")) {
          loc = fn;
          fn = "<anonymous>";
        }
        if (fn.endsWith(".<anonymous>")) fn = "<anonymous>";
        nativeCode = raw.contains("(native)");
      } else if (moz.matches()) {
        fn = moz.group(1).strip();
        if (fn.isEmpty()) fn = "<anonymous>";
        loc = moz.group(2).strip();
        var inner = Pattern.compile(">\\s*(?:eval|Function)(?:\\s+|:)(.+)$").matcher(loc);
        if (inner.find()) {
          eval = true;
          loc = inner.group(1);
        }
      } else {
        frames.add(new Frame("<unknown>", raw, null, null, false, false, raw));
        continue;
      }
      var match = LOCATION.matcher(loc.strip());
      Integer line = null, column = null;
      if (match.matches()) {
        loc = match.group(1);
        line = Integer.valueOf(match.group(2));
        if (match.group(3) != null) column = Integer.valueOf(match.group(3));
      }
      frames.add(
          new Frame(
              fn,
              loc,
              line,
              column,
              eval,
              nativeCode || loc.startsWith("node:") || loc.equals("native"),
              raw));
    }
    return frames;
  }

  public static Normalized normalizeFrame(Frame frame, Options options) {
    if (frame.isEval) return new Normalized("<eval>", "<eval>");
    var fn =
        ALIAS
            .matcher(frame.function.strip())
            .replaceFirst("")
            .replaceFirst("^(?:Object|Module)\\.(?=\\S)", "");
    String path =
        (fn.equals("<unknown>") ? frame.raw : frame.file)
            .replaceFirst("^file://", "")
            .replace('\\', '/')
            .replaceFirst("^[A-Za-z]:/", "/")
            .replaceFirst("^/(?:private/)?var/folders/[^/]+/[^/]+/T/", "/tmp/");
    for (String marker :
        List.of("/node_modules/", "/src/", "/dist/", "/lib/", "/build/", "/app/")) {
      int i = path.lastIndexOf(marker);
      if (i >= 0) {
        path = path.substring(i + 1);
        break;
      }
    }
    path =
        path.replaceFirst("(?i)\\.[a-f0-9]{6,32}(\\.[a-z]+)$", "$1")
            .replaceFirst("(?i)-[a-f0-9]{6,32}(\\.[a-z]+)$", "$1")
            .replaceFirst("\\?.*$", "")
            .replaceAll("(?i)(@[a-z0-9-]+/[a-z0-9-]+|[a-z0-9-]+)@[\\w.+-]+/", "$1/");
    for (var custom : options.pathNormalizers) path = custom.apply(path);
    return new Normalized(fn.isEmpty() ? "<anonymous>" : fn, path);
  }

  public static String fingerprintError(Input input, Options options) {
    var parts = new ArrayList<String>();
    String type = Objects.toString(input.type, ""), message = Objects.toString(input.message, "");
    if (options.includeType && !type.isEmpty()) parts.add("type:" + type);
    if (options.includeMessage && !message.isEmpty()) parts.add("message:" + message);
    var frames = parseStackFrames(input.stack);
    int limit =
        options.topFrames < 0
            ? Math.max(0, frames.size() + options.topFrames)
            : Math.min(options.topFrames, frames.size());
    if (limit == 0) parts.add("bare:" + type + ":" + message);
    for (var frame : frames.subList(0, limit)) {
      var n = normalizeFrame(frame, options);
      parts.add("frame:" + n.function + "|" + n.file);
    }
    try {
      return HexFormat.of()
          .formatHex(
              MessageDigest.getInstance("SHA-1")
                  .digest(String.join("\n", parts).getBytes(StandardCharsets.UTF_8)));
    } catch (NoSuchAlgorithmException e) {
      throw new IllegalStateException(e);
    }
  }

  public static List<Group> groupErrors(Iterable<Input> errors, Options options) {
    var groups = new LinkedHashMap<String, Group>();
    for (var error : errors)
      groups.compute(
          fingerprintError(error, options),
          (id, previous) ->
              previous == null
                  ? new Group(id, 1, error)
                  : new Group(id, previous.count + 1, previous.sampleError));
    return groups.values().stream()
        .sorted(Comparator.comparingInt(Group::count).reversed())
        .toList();
  }
}
