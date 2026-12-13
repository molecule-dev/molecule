package dev.molecule;

import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.nio.file.attribute.BasicFileAttributes;
import java.util.*;
import java.util.concurrent.TimeUnit;
import java.util.function.Function;
import java.util.regex.Pattern;

/**
 * Shared AI agent tool set (@molecule/api-ai-tools): filesystem, search, shell, guards, redaction.
 */
public final class AiTools {
  public static final int MAX_READ_SIZE = 1024 * 1024;
  public static final int MAX_WRITE_SIZE = 5 * 1024 * 1024;
  public static final int MAX_OUTPUT_SIZE = 256 * 1024;
  public static final int MAX_BATCH_READ_FILES = 25;
  public static final int MAX_READ_CALL_CHARS = 120_000;
  public static final int MAX_SEARCH_RESULTS = 200;
  public static final int MAX_FIND_RESULTS = 500;
  public static final int MAX_BRACE_GLOB_ALTERNATIVES = 32;
  public static final int SMALL_FILE_WHOLE_CHARS = 4000;
  public static final List<String> DEFAULT_SEARCH_EXCLUDED_DIRS =
      List.of(
          "node_modules",
          ".git",
          "dist",
          "build",
          ".next",
          "coverage",
          ".turbo",
          ".cache",
          "target");

  private static final ObjectMapper JSON = new ObjectMapper();
  private static final Pattern SECRET_KV =
      Pattern.compile(
          "(?i)\\b((?:api[_-]?key|secret|token|password|passwd|private[_-]?key|access[_-]?key)\\s*[:=]\\s*['\"]?)([^\\s'\",;]{6,})(['\"]?)");
  private static final Pattern SECRET_PREFIX =
      Pattern.compile(
          "\\b(sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})");
  private static final Pattern ENV_FILE =
      Pattern.compile("(?i)(?:^|[/\\\\])\\.env(?:\\.[^/\\\\]+)?$");
  private static final Pattern DANGEROUS_CMD =
      Pattern.compile(
          "(?i)(?:\\brm\\s+-rf\\s+/(?:\\s|$)|\\bmkfs\\.|\\bdd\\s+if=.*\\bof=/dev/|:\\(\\)\\s*\\{)");

  public AiTools() {}

  public record ExecResult(int exitCode, String stdout, String stderr, boolean timedOut) {}

  public interface Backend {
    Path projectRoot();

    List<String> listFiles(String dirPath) throws IOException;

    String readFile(String filePath) throws IOException;

    void writeFile(String filePath, String content) throws IOException;

    void deleteFile(String filePath) throws IOException;

    void createDirectory(String dirPath) throws IOException;

    void renameFile(String fromPath, String toPath) throws IOException;

    ExecResult exec(String command, String cwd, long timeoutMs) throws IOException;
  }

  public record ToolOptions(
      boolean pathGuards,
      boolean redactSecrets,
      boolean blockDangerousCommands,
      Function<String, String> blockCommand,
      Set<String> include,
      Set<String> exclude,
      List<String> searchExcludedDirs) {
    public static ToolOptions defaults() {
      return new ToolOptions(true, true, false, null, null, null, DEFAULT_SEARCH_EXCLUDED_DIRS);
    }
  }

  public static boolean isOutsideRoot(Path root, Path target) {
    Path normRoot = root.toAbsolutePath().normalize();
    Path normTarget = target.toAbsolutePath().normalize();
    return !normTarget.startsWith(normRoot);
  }

  public static Path resolvePath(Path root, String relativeOrAbs, boolean guard) {
    if (relativeOrAbs == null || relativeOrAbs.isBlank()) {
      return root.toAbsolutePath().normalize();
    }
    Path candidate = Path.of(relativeOrAbs);
    Path resolved =
        candidate.isAbsolute()
            ? candidate.normalize()
            : root.toAbsolutePath().normalize().resolve(candidate).normalize();
    if (guard && isOutsideRoot(root, resolved)) {
      throw new IllegalArgumentException("Path escapes project root: " + relativeOrAbs);
    }
    return resolved;
  }

  public static boolean isEnvFilePath(String path) {
    return path != null && ENV_FILE.matcher(path).find();
  }

  public static String redactSecrets(String text) {
    if (text == null || text.isEmpty()) return text;
    String masked = SECRET_KV.matcher(text).replaceAll("$1[REDACTED]$3");
    return SECRET_PREFIX.matcher(masked).replaceAll("[REDACTED]");
  }

  public static String stripControlChars(String text) {
    if (text == null) return "";
    return text.replaceAll("[\\x00-\\x08\\x0B\\x0C\\x0E-\\x1F\\x7F]", "");
  }

  public static String truncate(String text, int maxChars) {
    if (text == null || text.length() <= maxChars) return text;
    if (maxChars <= 3) return text.substring(0, Math.max(0, maxChars));
    return text.substring(0, maxChars - 3) + "...";
  }

  public static String truncateMiddle(String text, int maxChars) {
    if (text == null || text.length() <= maxChars) return text;
    int half = Math.max(1, (maxChars - 20) / 2);
    return text.substring(0, half)
        + "\n... [truncated] ...\n"
        + text.substring(text.length() - half);
  }

  public static String shellQuote(String arg) {
    if (arg == null) return "''";
    return "'" + arg.replace("'", "'\\''") + "'";
  }

  public static List<String> expandBraceGlob(String pattern) {
    if (pattern == null) return List.of();
    int open = pattern.indexOf('{');
    if (open < 0) return List.of(pattern);
    int depth = 0;
    int close = -1;
    var parts = new ArrayList<String>();
    int partStart = open + 1;
    for (int i = open; i < pattern.length(); i++) {
      char c = pattern.charAt(i);
      if (c == '{') depth++;
      else if (c == '}') {
        depth--;
        if (depth == 0) {
          parts.add(pattern.substring(partStart, i));
          close = i;
          break;
        }
      } else if (c == ',' && depth == 1) {
        parts.add(pattern.substring(partStart, i));
        partStart = i + 1;
      }
    }
    if (close < 0 || parts.size() <= 1) return List.of(pattern);
    String prefix = pattern.substring(0, open);
    String suffix = pattern.substring(close + 1);
    var results = new ArrayList<String>();
    for (String part : parts) {
      for (String expanded : expandBraceGlob(prefix + part + suffix)) {
        results.add(expanded);
        if (results.size() >= MAX_BRACE_GLOB_ALTERNATIVES) return results;
      }
    }
    return results;
  }

  public static boolean isValidGlob(String pattern) {
    if (pattern == null || pattern.isBlank()) return false;
    return !pattern.contains("{") && !pattern.contains("}") && !pattern.contains("\0");
  }

  public static String sliceLines(String content, int offset, int limit) {
    String[] lines = content.split("\n", -1);
    int start = Math.max(0, offset - 1);
    int end = Math.min(lines.length, start + Math.max(1, limit));
    var out = new StringBuilder();
    for (int i = start; i < end; i++) {
      if (i > start) out.append('\n');
      out.append(i + 1).append(": ").append(lines[i]);
    }
    return out.toString();
  }

  public static String whitespaceTolerantReplace(
      String content, String oldString, String newString) {
    if (oldString == null || oldString.isEmpty()) return null;
    int exact = content.indexOf(oldString);
    if (exact >= 0) {
      return content.substring(0, exact)
          + newString
          + content.substring(exact + oldString.length());
    }
    String[] contentLines = content.split("\n", -1);
    String[] oldLines = oldString.split("\n", -1);
    for (int i = 0; i <= contentLines.length - oldLines.length; i++) {
      boolean match = true;
      for (int j = 0; j < oldLines.length; j++) {
        if (!contentLines[i + j].trim().equals(oldLines[j].trim())) {
          match = false;
          break;
        }
      }
      if (match) {
        var sb = new StringBuilder();
        for (int k = 0; k < i; k++) sb.append(contentLines[k]).append('\n');
        sb.append(newString);
        if (i + oldLines.length < contentLines.length) sb.append('\n');
        for (int k = i + oldLines.length; k < contentLines.length; k++) {
          sb.append(contentLines[k]);
          if (k + 1 < contentLines.length) sb.append('\n');
        }
        return sb.toString();
      }
    }
    return null;
  }

  public static String checkBlockedCommand(
      String command, boolean blockDangerous, Function<String, String> customRule) {
    if (command == null || command.isBlank()) return "Command must not be empty.";
    if (customRule != null) {
      String reason = customRule.apply(command);
      if (reason != null && !reason.isBlank()) return reason;
    }
    if (blockDangerous && DANGEROUS_CMD.matcher(command).find()) {
      return "Command blocked by safety policy: " + command;
    }
    return null;
  }

  public static Map<String, Object> normalizeToolInput(Map<String, Object> input) {
    if (input == null) return new LinkedHashMap<>();
    var out = new LinkedHashMap<String, Object>();
    for (var entry : input.entrySet()) {
      String key = entry.getKey();
      String normalized =
          switch (key) {
            case "cmd" -> "command";
            case "file", "file_path", "filePath" -> "path";
            case "oldString" -> "old_string";
            case "newString" -> "new_string";
            default -> key;
          };
      out.putIfAbsent(normalized, entry.getValue());
    }
    return out;
  }

  public static Ai.Tool guardAITool(Ai.Tool tool, Function<String, String> redactError) {
    return new Ai.Tool(
        tool.name(),
        tool.description(),
        tool.parameters(),
        rawInput -> {
          @SuppressWarnings("unchecked")
          Map<String, Object> map =
              rawInput instanceof Map<?, ?> m
                  ? normalizeToolInput((Map<String, Object>) m)
                  : new LinkedHashMap<>();
          try {
            return tool.execute().execute(map);
          } catch (Exception ex) {
            String msg = ex.getMessage() == null ? ex.getClass().getSimpleName() : ex.getMessage();
            if (redactError != null) msg = redactError.apply(msg);
            return Map.of("error", msg);
          }
        });
  }

  public static Backend createLocalBackend(Path projectRoot) {
    Path root = projectRoot.toAbsolutePath().normalize();
    return new Backend() {
      @Override
      public Path projectRoot() {
        return root;
      }

      @Override
      public List<String> listFiles(String dirPath) throws IOException {
        Path dir = resolvePath(root, dirPath, true);
        if (!Files.isDirectory(dir)) throw new IOException("Not a directory: " + dirPath);
        try (var stream = Files.list(dir)) {
          return stream
              .map(
                  p -> {
                    String name = p.getFileName().toString();
                    return Files.isDirectory(p) ? name + "/" : name;
                  })
              .sorted()
              .toList();
        }
      }

      @Override
      public String readFile(String filePath) throws IOException {
        Path p = resolvePath(root, filePath, true);
        byte[] bytes = Files.readAllBytes(p);
        if (bytes.length > MAX_READ_SIZE) {
          return new String(bytes, 0, MAX_READ_SIZE, StandardCharsets.UTF_8);
        }
        return new String(bytes, StandardCharsets.UTF_8);
      }

      @Override
      public void writeFile(String filePath, String content) throws IOException {
        byte[] bytes = content.getBytes(StandardCharsets.UTF_8);
        if (bytes.length > MAX_WRITE_SIZE) throw new IOException("Write exceeds MAX_WRITE_SIZE");
        Path p = resolvePath(root, filePath, true);
        if (p.getParent() != null) Files.createDirectories(p.getParent());
        Files.write(p, bytes);
      }

      @Override
      public void deleteFile(String filePath) throws IOException {
        Path p = resolvePath(root, filePath, true);
        Files.deleteIfExists(p);
      }

      @Override
      public void createDirectory(String dirPath) throws IOException {
        Files.createDirectories(resolvePath(root, dirPath, true));
      }

      @Override
      public void renameFile(String fromPath, String toPath) throws IOException {
        Path from = resolvePath(root, fromPath, true);
        Path to = resolvePath(root, toPath, true);
        if (to.getParent() != null) Files.createDirectories(to.getParent());
        Files.move(from, to, StandardCopyOption.REPLACE_EXISTING);
      }

      @Override
      public ExecResult exec(String command, String cwd, long timeoutMs) throws IOException {
        Path workDir = cwd == null || cwd.isBlank() ? root : resolvePath(root, cwd, true);
        var proc = new ProcessBuilder("/bin/sh", "-c", command).directory(workDir.toFile()).start();
        try {
          boolean finished = proc.waitFor(Math.max(1000L, timeoutMs), TimeUnit.MILLISECONDS);
          if (!finished) {
            proc.destroyForcibly();
            return new ExecResult(124, "", "Command timed out", true);
          }
          String out = new String(proc.getInputStream().readAllBytes(), StandardCharsets.UTF_8);
          String err = new String(proc.getErrorStream().readAllBytes(), StandardCharsets.UTF_8);
          return new ExecResult(
              proc.exitValue(),
              truncateMiddle(out, MAX_OUTPUT_SIZE),
              truncateMiddle(err, MAX_OUTPUT_SIZE),
              false);
        } catch (InterruptedException e) {
          Thread.currentThread().interrupt();
          proc.destroyForcibly();
          throw new IOException("Interrupted", e);
        }
      }
    };
  }

  public static List<Ai.Tool> buildTools(Backend backend, ToolOptions options) {
    var opts = options == null ? ToolOptions.defaults() : options;
    var all = new LinkedHashMap<String, Ai.Tool>();

    all.put(
        "list_files",
        new Ai.Tool(
            "list_files",
            "List files in a directory.",
            Map.of("type", "object", "properties", Map.of("path", Map.of("type", "string"))),
            in -> {
              @SuppressWarnings("unchecked")
              var map = (Map<String, Object>) in;
              String path = map.get("path") instanceof String s ? s : ".";
              return Map.of("entries", backend.listFiles(path));
            }));

    all.put(
        "read_file",
        new Ai.Tool(
            "read_file",
            "Read a file or batch of files.",
            Map.of(
                "type",
                "object",
                "properties",
                Map.of(
                    "path",
                    Map.of("type", "string"),
                    "paths",
                    Map.of("type", "array", "items", Map.of("type", "string")))),
            in -> {
              @SuppressWarnings("unchecked")
              var map = (Map<String, Object>) in;
              if (map.get("paths") instanceof List<?> paths) {
                var results = new ArrayList<Map<String, Object>>();
                int totalChars = 0;
                int count = 0;
                for (Object item : paths) {
                  String p = String.valueOf(item);
                  if (++count > MAX_BATCH_READ_FILES || totalChars >= MAX_READ_CALL_CHARS) {
                    results.add(Map.of("path", p, "notReturned", true));
                    continue;
                  }
                  try {
                    String content = backend.readFile(p);
                    if (opts.redactSecrets()) content = redactSecrets(content);
                    totalChars += content.length();
                    results.add(Map.of("path", p, "content", content));
                  } catch (Exception ex) {
                    results.add(Map.of("path", p, "error", ex.getMessage()));
                  }
                }
                return Map.of("files", results);
              }
              String p = String.valueOf(map.getOrDefault("path", ""));
              if (p.isBlank())
                throw new IllegalArgumentException("Missing required parameter: path");
              String content = backend.readFile(p);
              if (opts.redactSecrets()) content = redactSecrets(content);
              return Map.of(
                  "path", p, "content", content, "totalLines", content.split("\n", -1).length);
            }));

    all.put(
        "write_file",
        new Ai.Tool(
            "write_file",
            "Write a file.",
            Map.of(
                "type",
                "object",
                "required",
                List.of("path", "content"),
                "properties",
                Map.of("path", Map.of("type", "string"), "content", Map.of("type", "string"))),
            in -> {
              @SuppressWarnings("unchecked")
              var map = (Map<String, Object>) in;
              String p = String.valueOf(map.getOrDefault("path", ""));
              String c = String.valueOf(map.getOrDefault("content", ""));
              if (p.isBlank())
                throw new IllegalArgumentException("Missing required parameter: path");
              backend.writeFile(p, c);
              int lines = c.split("\n", -1).length;
              var res = new LinkedHashMap<String, Object>();
              res.put("ok", true);
              res.put("path", p);
              res.put("totalLines", lines);
              if (lines <= 40)
                res.put("excerpt", sliceLines(opts.redactSecrets() ? redactSecrets(c) : c, 1, 40));
              return res;
            }));

    all.put(
        "edit_file",
        new Ai.Tool(
            "edit_file",
            "Replace text in a file.",
            Map.of(
                "type",
                "object",
                "required",
                List.of("path", "old_string", "new_string"),
                "properties",
                Map.of(
                    "path",
                    Map.of("type", "string"),
                    "old_string",
                    Map.of("type", "string"),
                    "new_string",
                    Map.of("type", "string"))),
            in -> {
              @SuppressWarnings("unchecked")
              var map = (Map<String, Object>) in;
              String p = String.valueOf(map.getOrDefault("path", ""));
              String oldStr = String.valueOf(map.getOrDefault("old_string", ""));
              String newStr = String.valueOf(map.getOrDefault("new_string", ""));
              String current = backend.readFile(p);
              if (oldStr.equals(newStr)) {
                return Map.of("ok", true, "alreadyApplied", true, "replacementsApplied", 0);
              }
              String next = whitespaceTolerantReplace(current, oldStr, newStr);
              if (next == null) {
                throw new IllegalArgumentException("old_string not found in " + p);
              }
              backend.writeFile(p, next);
              return Map.of(
                  "ok", true, "replacementsApplied", 1, "totalLines", next.split("\n", -1).length);
            }));

    all.put(
        "search_files",
        new Ai.Tool(
            "search_files",
            "Search for a pattern across files.",
            Map.of("type", "object", "properties", Map.of("pattern", Map.of("type", "string"))),
            in -> {
              @SuppressWarnings("unchecked")
              var map = (Map<String, Object>) in;
              String pat = String.valueOf(map.getOrDefault("pattern", ""));
              if (pat.isBlank())
                throw new IllegalArgumentException("Missing required parameter: pattern");
              var regex = Pattern.compile(pat);
              var excluded = Set.copyOf(opts.searchExcludedDirs());
              var matches = new ArrayList<Map<String, Object>>();
              Files.walkFileTree(
                  backend.projectRoot(),
                  new SimpleFileVisitor<>() {
                    @Override
                    public FileVisitResult preVisitDirectory(Path dir, BasicFileAttributes attrs) {
                      if (!dir.equals(backend.projectRoot())
                          && excluded.contains(dir.getFileName().toString()))
                        return FileVisitResult.SKIP_SUBTREE;
                      return FileVisitResult.CONTINUE;
                    }

                    @Override
                    public FileVisitResult visitFile(Path file, BasicFileAttributes attrs) {
                      if (matches.size() >= MAX_SEARCH_RESULTS || attrs.size() > MAX_READ_SIZE)
                        return FileVisitResult.CONTINUE;
                      try {
                        String text = Files.readString(file);
                        String[] lines = text.split("\n", -1);
                        String rel = backend.projectRoot().relativize(file).toString();
                        for (int i = 0;
                            i < lines.length && matches.size() < MAX_SEARCH_RESULTS;
                            i++) {
                          if (regex.matcher(lines[i]).find()) {
                            String line = opts.redactSecrets() ? redactSecrets(lines[i]) : lines[i];
                            matches.add(Map.of("path", rel, "line", i + 1, "text", line));
                          }
                        }
                      } catch (Exception ignored) {
                        // Skip binary or unreadable files
                      }
                      return FileVisitResult.CONTINUE;
                    }
                  });
              return Map.of("matches", matches);
            }));

    all.put(
        "find_files",
        new Ai.Tool(
            "find_files",
            "Find files matching a glob pattern.",
            Map.of("type", "object", "properties", Map.of("pattern", Map.of("type", "string"))),
            in -> {
              @SuppressWarnings("unchecked")
              var map = (Map<String, Object>) in;
              String pat = String.valueOf(map.getOrDefault("pattern", "**/*"));
              var matchers =
                  expandBraceGlob(pat).stream()
                      .map(g -> FileSystems.getDefault().getPathMatcher("glob:" + g))
                      .toList();
              var excluded = Set.copyOf(opts.searchExcludedDirs());
              var found = new ArrayList<String>();
              Files.walkFileTree(
                  backend.projectRoot(),
                  new SimpleFileVisitor<>() {
                    @Override
                    public FileVisitResult preVisitDirectory(Path dir, BasicFileAttributes attrs) {
                      if (!dir.equals(backend.projectRoot())
                          && excluded.contains(dir.getFileName().toString()))
                        return FileVisitResult.SKIP_SUBTREE;
                      return FileVisitResult.CONTINUE;
                    }

                    @Override
                    public FileVisitResult visitFile(Path file, BasicFileAttributes attrs) {
                      if (found.size() >= MAX_FIND_RESULTS) return FileVisitResult.TERMINATE;
                      Path rel = backend.projectRoot().relativize(file);
                      if (matchers.stream()
                          .anyMatch(m -> m.matches(rel) || m.matches(rel.getFileName()))) {
                        found.add(rel.toString());
                      }
                      return FileVisitResult.CONTINUE;
                    }
                  });
              Collections.sort(found);
              return Map.of("files", found);
            }));

    all.put(
        "create_directory",
        new Ai.Tool(
            "create_directory",
            "Create a directory.",
            Map.of("type", "object", "properties", Map.of("path", Map.of("type", "string"))),
            in -> {
              @SuppressWarnings("unchecked")
              var map = (Map<String, Object>) in;
              backend.createDirectory(String.valueOf(map.get("path")));
              return Map.of("ok", true);
            }));

    all.put(
        "rename_file",
        new Ai.Tool(
            "rename_file",
            "Rename or move a file.",
            Map.of(
                "type",
                "object",
                "properties",
                Map.of("from", Map.of("type", "string"), "to", Map.of("type", "string"))),
            in -> {
              @SuppressWarnings("unchecked")
              var map = (Map<String, Object>) in;
              backend.renameFile(String.valueOf(map.get("from")), String.valueOf(map.get("to")));
              return Map.of("ok", true);
            }));

    all.put(
        "delete_file",
        new Ai.Tool(
            "delete_file",
            "Delete a file.",
            Map.of("type", "object", "properties", Map.of("path", Map.of("type", "string"))),
            in -> {
              @SuppressWarnings("unchecked")
              var map = (Map<String, Object>) in;
              backend.deleteFile(String.valueOf(map.get("path")));
              return Map.of("ok", true);
            }));

    all.put(
        "exec_command",
        new Ai.Tool(
            "exec_command",
            "Execute a shell command.",
            Map.of("type", "object", "properties", Map.of("command", Map.of("type", "string"))),
            in -> {
              @SuppressWarnings("unchecked")
              var map = (Map<String, Object>) in;
              String cmd = String.valueOf(map.getOrDefault("command", ""));
              String blocked =
                  checkBlockedCommand(cmd, opts.blockDangerousCommands(), opts.blockCommand());
              if (blocked != null) return Map.of("error", blocked, "blocked", true);
              long timeout = map.get("timeoutMs") instanceof Number n ? n.longValue() : 60_000L;
              var res = backend.exec(cmd, map.get("cwd") instanceof String s ? s : null, timeout);
              String stdout = opts.redactSecrets() ? redactSecrets(res.stdout()) : res.stdout();
              String stderr = opts.redactSecrets() ? redactSecrets(res.stderr()) : res.stderr();
              return Map.of(
                  "exitCode",
                  res.exitCode(),
                  "stdout",
                  stdout,
                  "stderr",
                  stderr,
                  "timedOut",
                  res.timedOut());
            }));

    var out = new ArrayList<Ai.Tool>();
    for (var entry : all.entrySet()) {
      String name = entry.getKey();
      if (opts.include() != null && !opts.include().contains(name)) continue;
      if (opts.exclude() != null && opts.exclude().contains(name)) continue;
      out.add(guardAITool(entry.getValue(), opts.redactSecrets() ? AiTools::redactSecrets : null));
    }
    return out;
  }

  public static String buildAgentPrompt(
      String identity, List<Ai.Tool> tools, String projectDocs, List<String> skills) {
    var sb = new StringBuilder();
    if (identity != null && !identity.isBlank()) sb.append(identity.trim()).append("\n\n");
    if (tools != null && !tools.isEmpty()) {
      sb.append("## Available Tools\n");
      for (var t : tools)
        sb.append("- ").append(t.name()).append(": ").append(t.description()).append('\n');
      sb.append('\n');
    }
    if (projectDocs != null && !projectDocs.isBlank()) {
      sb.append("## Project Documentation\n").append(projectDocs.trim()).append("\n\n");
    }
    if (skills != null && !skills.isEmpty()) {
      sb.append("## Skills\n");
      for (var s : skills) sb.append("- ").append(s).append('\n');
    }
    return sb.toString().trim();
  }

  public static final class DeferredToolCatalog {
    private final Map<String, Ai.Tool> byName = new LinkedHashMap<>();
    private final Set<String> loaded = new LinkedHashSet<>();

    public DeferredToolCatalog(List<Ai.Tool> tools, Collection<String> initial) {
      for (var t : tools) byName.put(t.name(), t);
      if (initial != null) {
        for (var n : initial) if (byName.containsKey(n)) loaded.add(n);
      }
    }

    public List<Ai.Tool> select() {
      var out = new ArrayList<Ai.Tool>();
      for (String n : loaded) out.add(byName.get(n));
      out.add(loader());
      return out;
    }

    public Ai.Tool loader() {
      return new Ai.Tool(
          "load_tools",
          "Load deferred tools by name.",
          Map.of(
              "type",
              "object",
              "properties",
              Map.of("names", Map.of("type", "array", "items", Map.of("type", "string")))),
          in -> {
            @SuppressWarnings("unchecked")
            var map = (Map<String, Object>) in;
            var newlyLoaded = new ArrayList<String>();
            if (map.get("names") instanceof List<?> names) {
              for (Object o : names) {
                String n = String.valueOf(o);
                if (byName.containsKey(n) && loaded.add(n)) newlyLoaded.add(n);
              }
            }
            return Map.of("loaded", newlyLoaded, "active", List.copyOf(loaded));
          });
    }
  }

  public static DeferredToolCatalog createDeferredToolCatalog(
      List<Ai.Tool> tools, Collection<String> initial) {
    return new DeferredToolCatalog(tools, initial);
  }
}
