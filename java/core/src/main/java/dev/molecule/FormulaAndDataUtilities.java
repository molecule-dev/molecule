package dev.molecule;

import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.nio.file.attribute.BasicFileAttributes;
import java.util.*;
import java.util.regex.Pattern;

/** Formula engine, OpenAPI, proxy agent, remote database, git workspace, and IMAP utilities. */
public final class FormulaAndDataUtilities {
  private static final ObjectMapper JSON = new ObjectMapper();

  private FormulaAndDataUtilities() {}

  // ---- @molecule/api-formula-engine ----
  public static final class FormulaEngine {
    public record CellRef(int col, int row) {}

    private static final Pattern CELL_REF_RE = Pattern.compile("^\\$?([A-Za-z]+)\\$?(\\d+)$");

    public static int columnLettersToIndex(String letters) {
      int idx = 0;
      for (int i = 0; i < letters.length(); i++) {
        char c = Character.toUpperCase(letters.charAt(i));
        if (c < 'A' || c > 'Z') throw new IllegalArgumentException("Invalid column: " + letters);
        idx = idx * 26 + (c - 'A' + 1);
      }
      return idx - 1;
    }

    public static String columnIndexToLetters(int index) {
      if (index < 0) throw new IllegalArgumentException("Negative column index");
      var sb = new StringBuilder();
      int n = index + 1;
      while (n > 0) {
        int rem = (n - 1) % 26;
        sb.append((char) ('A' + rem));
        n = (n - 1) / 26;
      }
      return sb.reverse().toString();
    }

    public static CellRef parseCellReference(String ref) {
      var m = CELL_REF_RE.matcher(ref.trim());
      if (!m.matches()) throw new IllegalArgumentException("Invalid cell ref: " + ref);
      return new CellRef(columnLettersToIndex(m.group(1)), Integer.parseInt(m.group(2)) - 1);
    }

    public static String formatCellReference(int col, int row) {
      return columnIndexToLetters(col) + (row + 1);
    }

    public static final class Sheet {
      private final Map<String, Object> values = new LinkedHashMap<>();
      private final Map<String, String> formulas = new LinkedHashMap<>();

      public void setValue(String ref, Object value) {
        String key = ref.trim().toUpperCase(Locale.ROOT);
        formulas.remove(key);
        values.put(key, value);
        recomputeAll();
      }

      public void setFormula(String ref, String formula) {
        String key = ref.trim().toUpperCase(Locale.ROOT);
        formulas.put(key, formula);
        recomputeAll();
      }

      public Object getValue(String ref) {
        return values.get(ref.trim().toUpperCase(Locale.ROOT));
      }

      public String getFormula(String ref) {
        return formulas.get(ref.trim().toUpperCase(Locale.ROOT));
      }

      public void clear(String ref) {
        String key = ref.trim().toUpperCase(Locale.ROOT);
        values.remove(key);
        formulas.remove(key);
        recomputeAll();
      }

      public void recomputeAll() {
        for (var e : formulas.entrySet()) {
          values.put(e.getKey(), evaluate(e.getValue(), new HashSet<>(Set.of(e.getKey()))));
        }
      }

      private Object evaluate(String expr, Set<String> visiting) {
        String s = expr.trim();
        if (s.startsWith("=")) s = s.substring(1).trim();
        return new Parser(s, visiting).parseExpr();
      }

      private double toNum(Object v) {
        if (v instanceof Number n) return n.doubleValue();
        if (v instanceof Boolean b) return b ? 1.0 : 0.0;
        if (v instanceof String s && !s.isBlank()) return Double.parseDouble(s.trim());
        return 0.0;
      }

      private List<Object> expandRange(String rangeSpec, Set<String> visiting) {
        String[] parts = rangeSpec.split(":", 2);
        if (parts.length == 1) return List.of(resolveCell(parts[0], visiting));
        CellRef a = parseCellReference(parts[0]);
        CellRef b = parseCellReference(parts[1]);
        var out = new ArrayList<Object>();
        for (int r = Math.min(a.row(), b.row()); r <= Math.max(a.row(), b.row()); r++) {
          for (int c = Math.min(a.col(), b.col()); c <= Math.max(a.col(), b.col()); c++) {
            out.add(resolveCell(formatCellReference(c, r), visiting));
          }
        }
        return out;
      }

      private Object resolveCell(String ref, Set<String> visiting) {
        String key = ref.trim().toUpperCase(Locale.ROOT);
        if (formulas.containsKey(key)) {
          if (!visiting.add(key)) return "#REF!";
          Object res = evaluate(formulas.get(key), visiting);
          visiting.remove(key);
          values.put(key, res);
          return res;
        }
        return values.getOrDefault(key, 0.0);
      }

      private final class Parser {
        private final String src;
        private final Set<String> visiting;
        private int pos;

        Parser(String src, Set<String> visiting) {
          this.src = src;
          this.visiting = visiting;
        }

        private void skipWs() {
          while (pos < src.length() && Character.isWhitespace(src.charAt(pos))) pos++;
        }

        Object parseExpr() {
          Object left = parseAdd();
          skipWs();
          if (pos < src.length()) {
            char c = src.charAt(pos);
            if (c == '=' || c == '<' || c == '>') {
              String op = String.valueOf(c);
              pos++;
              if (pos < src.length()
                  && (src.charAt(pos) == '=' || (c == '<' && src.charAt(pos) == '>'))) {
                op += src.charAt(pos++);
              }
              Object right = parseAdd();
              double a = toNum(left);
              double b = toNum(right);
              return switch (op) {
                case "=" -> a == b;
                case "<>", "!=" -> a != b;
                case "<" -> a < b;
                case "<=" -> a <= b;
                case ">" -> a > b;
                case ">=" -> a >= b;
                default -> false;
              };
            }
          }
          return left;
        }

        private Object parseAdd() {
          Object left = parseMul();
          while (true) {
            skipWs();
            if (pos >= src.length()) break;
            char c = src.charAt(pos);
            if (c == '+' || c == '-') {
              pos++;
              Object right = parseMul();
              double a = toNum(left);
              double b = toNum(right);
              left = c == '+' ? a + b : a - b;
            } else break;
          }
          return left;
        }

        private Object parseMul() {
          Object left = parsePrimary();
          while (true) {
            skipWs();
            if (pos >= src.length()) break;
            char c = src.charAt(pos);
            if (c == '*' || c == '/') {
              pos++;
              Object right = parsePrimary();
              double a = toNum(left);
              double b = toNum(right);
              if (c == '/' && b == 0.0) return "#DIV/0!";
              left = c == '*' ? a * b : a / b;
            } else break;
          }
          return left;
        }

        private Object parsePrimary() {
          skipWs();
          if (pos >= src.length()) return 0.0;
          char c = src.charAt(pos);
          if (c == '(') {
            pos++;
            Object val = parseExpr();
            skipWs();
            if (pos < src.length() && src.charAt(pos) == ')') pos++;
            return val;
          }
          if (c == '"') {
            pos++;
            var sb = new StringBuilder();
            while (pos < src.length() && src.charAt(pos) != '"') sb.append(src.charAt(pos++));
            if (pos < src.length()) pos++;
            return sb.toString();
          }
          if (Character.isDigit(c) || c == '.' || c == '-') {
            int start = pos;
            if (c == '-') pos++;
            while (pos < src.length()
                && (Character.isDigit(src.charAt(pos)) || src.charAt(pos) == '.')) pos++;
            return Double.parseDouble(src.substring(start, pos));
          }
          if (Character.isLetter(c) || c == '$') {
            int start = pos;
            while (pos < src.length()
                && (Character.isLetterOrDigit(src.charAt(pos))
                    || src.charAt(pos) == '_'
                    || src.charAt(pos) == '$')) pos++;
            String ident = src.substring(start, pos);
            skipWs();
            if (pos < src.length() && src.charAt(pos) == '(') {
              pos++;
              var args = new ArrayList<Object>();
              skipWs();
              while (pos < src.length() && src.charAt(pos) != ')') {
                skipWs();
                int argStart = pos;
                int depth = 0;
                while (pos < src.length()) {
                  char ch = src.charAt(pos);
                  if (ch == '(') depth++;
                  else if (ch == ')') {
                    if (depth == 0) break;
                    depth--;
                  } else if (ch == ',' && depth == 0) break;
                  pos++;
                }
                String rawArg = src.substring(argStart, pos).trim();
                if (rawArg.contains(":") && !rawArg.contains("(")) {
                  args.addAll(expandRange(rawArg, visiting));
                } else {
                  args.add(evaluate(rawArg, visiting));
                }
                skipWs();
                if (pos < src.length() && src.charAt(pos) == ',') pos++;
              }
              if (pos < src.length() && src.charAt(pos) == ')') pos++;
              return evalFunction(ident.toUpperCase(Locale.ROOT), args);
            }
            if (ident.equalsIgnoreCase("TRUE")) return true;
            if (ident.equalsIgnoreCase("FALSE")) return false;
            return resolveCell(ident, visiting);
          }
          return 0.0;
        }

        private Object evalFunction(String fn, List<Object> args) {
          return switch (fn) {
            case "SUM" -> args.stream().mapToDouble(Sheet.this::toNum).sum();
            case "AVERAGE", "AVG" ->
                args.isEmpty()
                    ? 0.0
                    : args.stream().mapToDouble(Sheet.this::toNum).average().orElse(0.0);
            case "MIN" -> args.stream().mapToDouble(Sheet.this::toNum).min().orElse(0.0);
            case "MAX" -> args.stream().mapToDouble(Sheet.this::toNum).max().orElse(0.0);
            case "COUNT" -> (double) args.stream().filter(a -> a instanceof Number).count();
            case "ABS" -> args.isEmpty() ? 0.0 : Math.abs(toNum(args.getFirst()));
            case "ROUND" -> {
              double val = args.isEmpty() ? 0.0 : toNum(args.getFirst());
              int digits = args.size() > 1 ? (int) toNum(args.get(1)) : 0;
              double factor = Math.pow(10, digits);
              yield Math.round(val * factor) / factor;
            }
            case "IF" -> {
              boolean cond =
                  !args.isEmpty()
                      && (args.getFirst() instanceof Boolean b ? b : toNum(args.getFirst()) != 0);
              yield cond
                  ? (args.size() > 1 ? args.get(1) : true)
                  : (args.size() > 2 ? args.get(2) : false);
            }
            case "UPPER" ->
                args.isEmpty() ? "" : String.valueOf(args.getFirst()).toUpperCase(Locale.ROOT);
            case "LOWER" ->
                args.isEmpty() ? "" : String.valueOf(args.getFirst()).toLowerCase(Locale.ROOT);
            case "LEN" -> args.isEmpty() ? 0.0 : (double) String.valueOf(args.getFirst()).length();
            default -> "#NAME?";
          };
        }
      }
    }
  }

  // ---- @molecule/api-openapi ----
  public static final class OpenApi {
    private static final Pattern EXPRESS_PARAM = Pattern.compile(":([A-Za-z_][A-Za-z0-9_]*)");

    public static String normalizePath(String path) {
      if (path == null || path.isEmpty()) return "/";
      String normalized = path.startsWith("/") ? path : "/" + path;
      return EXPRESS_PARAM.matcher(normalized).replaceAll("{$1}");
    }

    public static Map<String, Object> defineOpenApi(String title, String version) {
      var doc = new LinkedHashMap<String, Object>();
      doc.put("openapi", "3.1.0");
      doc.put("info", Map.of("title", title, "version", version));
      doc.put("paths", new LinkedHashMap<String, Object>());
      return doc;
    }

    @SuppressWarnings("unchecked")
    public static void addRouteToDoc(
        Map<String, Object> doc, String method, String path, String summary) {
      var paths = (Map<String, Object>) doc.computeIfAbsent("paths", k -> new LinkedHashMap<>());
      String key = normalizePath(path);
      var item = (Map<String, Object>) paths.computeIfAbsent(key, k -> new LinkedHashMap<>());
      item.put(
          method.toLowerCase(Locale.ROOT),
          Map.of(
              "summary",
              summary == null ? "" : summary,
              "responses",
              Map.of("200", Map.of("description", "OK"))));
    }
  }

  // ---- @molecule/api-proxy-agent ----
  public static final class ProxyAgent {
    public static String getProxyUrl(String targetUrl, Map<String, String> env) {
      if (targetUrl == null || env == null) return null;
      URI uri = URI.create(targetUrl);
      String host = uri.getHost();
      if (host == null) return null;
      String noProxy = firstNonEmpty(env.get("NO_PROXY"), env.get("no_proxy"));
      if (matchesNoProxy(host, noProxy)) return null;
      String scheme = uri.getScheme() == null ? "http" : uri.getScheme().toLowerCase(Locale.ROOT);
      String proxy =
          "https".equals(scheme)
              ? firstNonEmpty(env.get("HTTPS_PROXY"), env.get("https_proxy"), env.get("ALL_PROXY"))
              : firstNonEmpty(env.get("HTTP_PROXY"), env.get("http_proxy"), env.get("ALL_PROXY"));
      return proxy;
    }

    public static boolean shouldProxy(String targetUrl, Map<String, String> env) {
      return getProxyUrl(targetUrl, env) != null;
    }

    private static boolean matchesNoProxy(String host, String noProxy) {
      if (noProxy == null || noProxy.isBlank()) return false;
      String h = host.toLowerCase(Locale.ROOT);
      for (String raw : noProxy.split(",")) {
        String entry = raw.trim().toLowerCase(Locale.ROOT);
        if (entry.isEmpty()) continue;
        if (entry.equals("*")) return true;
        int colon = entry.indexOf(':');
        if (colon > 0) entry = entry.substring(0, colon);
        if (entry.startsWith(".")) {
          if (h.equals(entry.substring(1)) || h.endsWith(entry)) return true;
        } else if (h.equals(entry) || h.endsWith("." + entry)) {
          return true;
        }
      }
      return false;
    }

    private static String firstNonEmpty(String... values) {
      for (String v : values) if (v != null && !v.isBlank()) return v.trim();
      return null;
    }
  }

  // ---- @molecule/api-database-remote ----
  public static final class RemoteDatabase {
    public static final int DEFAULT_MAX_ROWS = 1000;
    public static final int DEFAULT_POOL_SIZE = 5;
    public static final int DEFAULT_TIMEOUT_MS = 30_000;
    private static final Pattern MUTATING_RE =
        Pattern.compile(
            "^\\s*(?:INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE|REPLACE|MERGE|GRANT|REVOKE|COPY|VACUUM|ATTACH|DETACH|PRAGMA\\s+\\w+\\s*=)\\b",
            Pattern.CASE_INSENSITIVE);

    public static boolean isMutating(String sql) {
      if (sql == null) return false;
      String masked = SqlDialect.maskSql(sql, true).trim();
      return MUTATING_RE.matcher(masked).find();
    }

    public static String quoteIdentifier(String identifier, String dialect) {
      if (identifier == null || identifier.isEmpty())
        throw new IllegalArgumentException("Empty identifier");
      if ("mysql".equalsIgnoreCase(dialect)) {
        return "`" + identifier.replace("`", "``") + "`";
      }
      return "\"" + identifier.replace("\"", "\"\"") + "\"";
    }

    public static String parseMysqlDatabase(String url) {
      String path = URI.create(url).getPath();
      if (path == null || path.length() <= 1) return "";
      return path.substring(1);
    }

    public static boolean sqliteFileWithin(Path allowedRoot, Path candidate) {
      return !AiTools.isOutsideRoot(allowedRoot, candidate);
    }
  }

  // ---- @molecule/api-git-workspace ----
  public static final class GitWorkspace {
    public static final Set<String> DEFAULT_SKIP_DIRS =
        Set.of("node_modules", ".git", ".pnpm-store", ".yarn", "bower_components", "__pycache__");
    public static final Map<String, String> RECONSTRUCTION_MISMATCH_KINDS =
        Map.of(
            "unarchivedRepo", "unarchived-repo",
            "unverifiableRepo", "unverifiable-repo",
            "bundleUnrestorable", "bundle-unrestorable",
            "headMismatch", "head-mismatch",
            "refMismatch", "ref-mismatch",
            "contentMismatch", "content-mismatch",
            "unattestableContent", "unattestable-content",
            "uncommittedWork", "uncommitted-work",
            "enumerationIncomplete", "enumeration-incomplete");

    public static List<Path> discoverRepos(Path root) throws IOException {
      var repos = new ArrayList<Path>();
      Files.walkFileTree(
          root,
          new SimpleFileVisitor<>() {
            @Override
            public FileVisitResult preVisitDirectory(Path dir, BasicFileAttributes attrs) {
              if (Files.exists(dir.resolve(".git"))) {
                repos.add(dir);
                return FileVisitResult.SKIP_SUBTREE;
              }
              if (!dir.equals(root) && DEFAULT_SKIP_DIRS.contains(dir.getFileName().toString())) {
                return FileVisitResult.SKIP_SUBTREE;
              }
              return FileVisitResult.CONTINUE;
            }
          });
      Collections.sort(repos);
      return repos;
    }

    public static void bundleRepo(Path repoDir, Path outBundle)
        throws IOException, InterruptedException {
      var proc =
          new ProcessBuilder(
                  "git",
                  "-C",
                  repoDir.toString(),
                  "bundle",
                  "create",
                  outBundle.toString(),
                  "--all")
              .redirectErrorStream(true)
              .start();
      String out = new String(proc.getInputStream().readAllBytes(), StandardCharsets.UTF_8);
      if (proc.waitFor() != 0) throw new IOException("git bundle create failed: " + out);
    }

    public static boolean verifyBundle(Path bundlePath) throws IOException, InterruptedException {
      var proc =
          new ProcessBuilder("git", "bundle", "verify", bundlePath.toString())
              .redirectErrorStream(true)
              .start();
      proc.getInputStream().readAllBytes();
      return proc.waitFor() == 0;
    }
  }

  // ---- @molecule/api-imap ----
  public static final class ImapClient {
    public static String normalizeSubject(String subject) {
      return subject == null ? "" : subject.trim().replaceAll("\\s+", " ");
    }

    public static List<String> normalizeFlags(Collection<String> flags) {
      if (flags == null) return List.of();
      return flags.stream().filter(Objects::nonNull).distinct().toList();
    }

    public static Map<String, String> parseHeaders(String rawHeaders) {
      var out = new LinkedHashMap<String, String>();
      if (rawHeaders == null) return out;
      String currentKey = null;
      for (String line : rawHeaders.split("\\r?\\n")) {
        if (line.isEmpty()) break;
        if ((line.startsWith(" ") || line.startsWith("\t")) && currentKey != null) {
          out.put(currentKey, out.get(currentKey) + " " + line.trim());
        } else {
          int colon = line.indexOf(':');
          if (colon > 0) {
            currentKey = line.substring(0, colon).trim().toLowerCase(Locale.ROOT);
            out.put(currentKey, line.substring(colon + 1).trim());
          }
        }
      }
      return out;
    }

    public static String classifyTextPart(String contentType) {
      if (contentType == null) return null;
      String lower = contentType.toLowerCase(Locale.ROOT);
      if (lower.startsWith("text/plain")) return "text";
      if (lower.startsWith("text/html")) return "html";
      return null;
    }

    public static boolean isAttachmentPart(String disposition, String filename) {
      if (disposition != null && disposition.toLowerCase(Locale.ROOT).startsWith("attachment"))
        return true;
      return filename != null && !filename.isBlank();
    }
  }
}
