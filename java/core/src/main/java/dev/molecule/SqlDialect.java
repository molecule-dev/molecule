package dev.molecule;

import com.fasterxml.jackson.databind.ObjectMapper;
import java.net.URI;
import java.nio.file.Path;
import java.time.Instant;
import java.util.*;
import java.util.function.Function;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * SQL placeholder conversion, DDL translation, and dialect utilities for SQLite, MySQL, and
 * Postgres.
 */
public final class SqlDialect {
  private static final ObjectMapper JSON = new ObjectMapper();
  public static final String SQLITE_ISO_NOW = "(strftime('%Y-%m-%dT%H:%M:%fZ','now'))";
  private static final int IDX_PREFIX = 191;

  private SqlDialect() {}

  public record ConvertedSql(String text, List<Object> values) {}

  public record ColumnMeta(String name, String type) {}

  public record UniquePartialIndex(String detail, String statement) {}

  public record SqlCompatibilityIssue(
      String kind,
      String feature,
      String detail,
      String statement,
      String source,
      String message) {}

  public static final class UnsupportedSqlFeatureError extends RuntimeException {
    private static final long serialVersionUID = 1L;
    private final String feature;
    private final String detail;
    private final String source;

    public UnsupportedSqlFeatureError(SqlCompatibilityIssue issue) {
      super(issue.message());
      this.feature = issue.feature();
      this.detail = issue.detail();
      this.source = issue.source();
    }

    public String feature() {
      return feature;
    }

    public String detail() {
      return detail;
    }

    public String source() {
      return source;
    }
  }

  public record SqlCapability(String support, String note) {}

  public static Map<String, SqlCapability> mysqlCapabilities() {
    return Map.of(
        "unique-partial-index",
        new SqlCapability(
            "unsupported",
            "MySQL does not support partial indexes; dropping WHERE would widen uniqueness to every row."));
  }

  public static Map<String, SqlCapability> sqliteCapabilities() {
    return Map.of("unique-partial-index", new SqlCapability("supported", null));
  }

  public static Map<String, SqlCapability> postgresCapabilities() {
    return Map.of("unique-partial-index", new SqlCapability("supported", null));
  }

  /** Mask string literals, quoted identifiers, and SQL comments so regexes only see SQL code. */
  public static String maskSql(String sql, boolean stripComments) {
    var out = new StringBuilder(sql.length());
    int n = sql.length();
    int i = 0;
    while (i < n) {
      char c = sql.charAt(i);
      // Line comment --
      if (c == '-' && i + 1 < n && sql.charAt(i + 1) == '-') {
        int end = sql.indexOf('\n', i + 2);
        if (end < 0) end = n;
        if (stripComments) out.append(" ".repeat(end - i));
        else out.append(sql, i, end);
        i = end;
        continue;
      }
      // Block comment /* ... */
      if (c == '/' && i + 1 < n && sql.charAt(i + 1) == '*') {
        int end = sql.indexOf("*/", i + 2);
        end = end < 0 ? n : end + 2;
        if (stripComments) out.append(" ".repeat(end - i));
        else out.append(sql, i, end);
        i = end;
        continue;
      }
      // Single-quoted string
      if (c == '\'') {
        int j = i + 1;
        while (j < n) {
          if (sql.charAt(j) == '\'' && j + 1 < n && sql.charAt(j + 1) == '\'') j += 2;
          else if (sql.charAt(j) == '\'') {
            j++;
            break;
          } else j++;
        }
        out.append(" ".repeat(j - i));
        i = j;
        continue;
      }
      // Double-quoted or backtick identifier
      if (c == '"' || c == '`') {
        int j = i + 1;
        while (j < n) {
          if (sql.charAt(j) == c && j + 1 < n && sql.charAt(j + 1) == c) j += 2;
          else if (sql.charAt(j) == c) {
            j++;
            break;
          } else j++;
        }
        out.append(sql, i, j);
        i = j;
        continue;
      }
      // Dollar-quoted literal $tag$...$tag$
      if (c == '$') {
        int j = i + 1;
        while (j < n && (Character.isLetterOrDigit(sql.charAt(j)) || sql.charAt(j) == '_')) j++;
        if (j < n && sql.charAt(j) == '$' && !(j > i + 1 && Character.isDigit(sql.charAt(i + 1)))) {
          String tag = sql.substring(i, j + 1);
          int close = sql.indexOf(tag, j + 1);
          int end = close < 0 ? n : close + tag.length();
          out.append(" ".repeat(end - i));
          i = end;
          continue;
        }
      }
      out.append(c);
      i++;
    }
    return out.toString();
  }

  /** Rewrite only active SQL code spans while leaving string literals and comments intact. */
  public static String rewriteSqlCode(String sql, Function<String, String> transform) {
    var out = new StringBuilder(sql.length());
    var code = new StringBuilder();
    int n = sql.length();
    int i = 0;
    while (i < n) {
      char c = sql.charAt(i);
      if (c == '-' && i + 1 < n && sql.charAt(i + 1) == '-') {
        if (!code.isEmpty()) {
          out.append(transform.apply(code.toString()));
          code.setLength(0);
        }
        int end = sql.indexOf('\n', i + 2);
        if (end < 0) end = n;
        out.append(sql, i, end);
        i = end;
      } else if (c == '/' && i + 1 < n && sql.charAt(i + 1) == '*') {
        if (!code.isEmpty()) {
          out.append(transform.apply(code.toString()));
          code.setLength(0);
        }
        int end = sql.indexOf("*/", i + 2);
        end = end < 0 ? n : end + 2;
        out.append(sql, i, end);
        i = end;
      } else if (c == '\'') {
        if (!code.isEmpty()) {
          out.append(transform.apply(code.toString()));
          code.setLength(0);
        }
        int j = i + 1;
        while (j < n) {
          if (sql.charAt(j) == '\'' && j + 1 < n && sql.charAt(j + 1) == '\'') j += 2;
          else if (sql.charAt(j) == '\'') {
            j++;
            break;
          } else j++;
        }
        out.append(sql, i, j);
        i = j;
      } else if (c == '$') {
        int j = i + 1;
        while (j < n && (Character.isLetterOrDigit(sql.charAt(j)) || sql.charAt(j) == '_')) j++;
        if (j < n && sql.charAt(j) == '$' && !(j > i + 1 && Character.isDigit(sql.charAt(i + 1)))) {
          if (!code.isEmpty()) {
            out.append(transform.apply(code.toString()));
            code.setLength(0);
          }
          String tag = sql.substring(i, j + 1);
          int close = sql.indexOf(tag, j + 1);
          int end = close < 0 ? n : close + tag.length();
          out.append(sql, i, end);
          i = end;
        } else {
          code.append(c);
          i++;
        }
      } else {
        code.append(c);
        i++;
      }
    }
    if (!code.isEmpty()) out.append(transform.apply(code.toString()));
    return out.toString();
  }

  private static final Pattern NAMED_PARAM = Pattern.compile("(?<![\\w$\\u0080-\\uFFFF])\\$(\\d+)");

  public static ConvertedSql convertPlaceholdersSqlite(String text, List<?> values) {
    return convertPlaceholders(text, values, "Use either $N or ? placeholders in one statement.");
  }

  public static ConvertedSql convertPlaceholdersMysql(String text, List<?> values) {
    return convertPlaceholders(
        text, values, "Use either $N or ? placeholders in one SQL statement");
  }

  private static ConvertedSql convertPlaceholders(
      String text, List<?> values, String mixedMessage) {
    var named = new ArrayList<Integer>();
    var hasQ = new boolean[] {false};
    String converted =
        rewriteSqlCode(
            text,
            code -> {
              if (code.contains("?")) hasQ[0] = true;
              var m = NAMED_PARAM.matcher(code);
              var sb = new StringBuilder();
              while (m.find()) {
                named.add(Integer.parseInt(m.group(1)));
                m.appendReplacement(sb, "?");
              }
              m.appendTail(sb);
              return sb.toString();
            });
    if (!named.isEmpty() && hasQ[0]) throw new IllegalArgumentException(mixedMessage);
    List<Object> vals = values == null ? List.of() : new ArrayList<>(values);
    if (vals.isEmpty()) {
      if (!named.isEmpty()) {
        var unbound = named.stream().distinct().sorted().toList();
        String because =
            unbound.getFirst() < 1
                ? "placeholders are $1-based"
                : "every $N placeholder needs a matching value";
        String list = String.join(", ", unbound.stream().map(i -> "$" + i).toList());
        throw new IllegalArgumentException(
            "bind message supplies 0 parameters, but the SQL names "
                + list
                + " with no value — "
                + because
                + ". SQL: "
                + text);
      }
      return new ConvertedSql(converted, List.of());
    }
    if (named.isEmpty()) {
      return new ConvertedSql(text, hasQ[0] ? vals : List.of());
    }
    var unbound = named.stream().filter(i -> i < 1 || i > vals.size()).distinct().sorted().toList();
    if (!unbound.isEmpty()) {
      String because =
          unbound.getFirst() < 1
              ? "placeholders are $1-based"
              : "every $N placeholder needs a matching value";
      String list = String.join(", ", unbound.stream().map(i -> "$" + i).toList());
      throw new IllegalArgumentException(
          "bind message supplies "
              + vals.size()
              + " parameters, but the SQL names "
              + list
              + " with no value — "
              + because
              + ". SQL: "
              + text);
    }
    int maxIndex = named.stream().mapToInt(Integer::intValue).max().orElse(0);
    if (vals.size() > maxIndex) {
      var unused = new ArrayList<String>();
      for (int p = maxIndex + 1; p <= vals.size(); p++) unused.add("value " + p);
      throw new IllegalArgumentException(
          "bind message supplies "
              + vals.size()
              + " parameters, but the statement requires only "
              + maxIndex
              + " — "
              + String.join(", ", unused)
              + (unused.size() == 1 ? " has" : " have")
              + " no $N placeholder. SQL: "
              + text);
    }
    var reordered = new ArrayList<Object>(named.size());
    for (int idx : named) reordered.add(vals.get(idx - 1));
    return new ConvertedSql(converted, reordered);
  }

  private static final Pattern PG_CAST =
      Pattern.compile(
          "::\\s*(?:[a-zA-Z_][\\w$]*\\.)*[a-zA-Z_][\\w$]*(?:\\s+(?:precision|varying)\\b)?(?:\\s*\\(\\s*\\d+(?:\\s*,\\s*\\d+)?\\s*\\))?(?:\\s+(?:with|without)\\s+time\\s+zone\\b)?(?:\\s*\\[\\])*",
          Pattern.CASE_INSENSITIVE);
  private static final Pattern USING_METHOD =
      Pattern.compile("\\s+USING\\s+(?:gin|btree|hash|gist)\\b", Pattern.CASE_INSENSITIVE);

  public static String translateDdlToSqlite(String sql) {
    return rewriteSqlCode(
        sql,
        code -> {
          String r =
              code.replaceAll(
                  "(?i)DEFAULT\\s+gen_random_uuid\\(\\)", "DEFAULT (lower(hex(randomblob(16))))");
          r = r.replaceAll("(?i)\\bnow\\(\\)", Matcher.quoteReplacement(SQLITE_ISO_NOW));
          r =
              r.replaceAll(
                  "(?i)DEFAULT\\s+current_timestamp\\b",
                  Matcher.quoteReplacement("DEFAULT " + SQLITE_ISO_NOW));
          r = PG_CAST.matcher(r).replaceAll("");
          r = USING_METHOD.matcher(r).replaceAll("");
          r = r.replaceAll("(?i)\\bADD\\s+COLUMN\\s+IF\\s+NOT\\s+EXISTS\\b", "ADD COLUMN");
          r = r.replaceAll("(?i)\\bDROP\\s+COLUMN\\s+IF\\s+EXISTS\\b", "DROP COLUMN");
          return r;
        });
  }

  private static final Pattern UNIQUE_PARTIAL_INDEX =
      Pattern.compile(
          "CREATE\\s+UNIQUE\\s+INDEX\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?([^\\s(]+)\\s+ON\\s+[^;]+?\\bWHERE\\b[^;]*",
          Pattern.CASE_INSENSITIVE | Pattern.DOTALL);

  public static Optional<UniquePartialIndex> findUniquePartialIndex(String sql) {
    String mask = maskSql(sql, true);
    var m = UNIQUE_PARTIAL_INDEX.matcher(mask);
    if (!m.find()) return Optional.empty();
    String idxName = m.group(1).replaceAll("[\"`]", "");
    String stmt = sql.substring(m.start(), m.end()).trim();
    return Optional.of(new UniquePartialIndex("UNIQUE partial index \"" + idxName + "\"", stmt));
  }

  public static String translateDdlToMysql(String sql, String source) {
    var refused = findUniquePartialIndex(sql);
    if (refused.isPresent()) {
      var cap = mysqlCapabilities().get("unique-partial-index");
      String msg =
          "MySQL cannot apply "
              + refused.get().detail()
              + (source != null && !source.isEmpty() ? " in " + source : "")
              + (cap != null && cap.note() != null ? " — " + cap.note() : ".");
      throw new UnsupportedSqlFeatureError(
          new SqlCompatibilityIssue(
              "unsupported",
              "unique-partial-index",
              refused.get().detail(),
              refused.get().statement(),
              source,
              msg));
    }
    return rewriteSqlCode(
        sql,
        code -> {
          String r = PG_CAST.matcher(code).replaceAll("");
          r = r.replaceAll("(?i)\\bADD\\s+COLUMN\\s+IF\\s+NOT\\s+EXISTS\\b", "ADD COLUMN");
          r =
              r.replaceAll(
                  "(?i)\\bCREATE\\s+(UNIQUE\\s+)?INDEX\\s+IF\\s+NOT\\s+EXISTS\\b",
                  "CREATE $1INDEX");
          r = USING_METHOD.matcher(r).replaceAll("");
          r = r.replaceAll("(?i)\\bUUID\\b", "CHAR(36)");
          r = r.replaceAll("(?i)DEFAULT\\s+gen_random_uuid\\(\\)", "DEFAULT (UUID())");
          r = r.replaceAll("(?i)\\bTIMESTAMPTZ\\b", "TIMESTAMP");
          r = r.replaceAll("(?i)\\bTIMESTAMP\\s+WITH\\s+TIME\\s+ZONE\\b", "TIMESTAMP");
          r = r.replaceAll("(?i)\\bJSONB\\b", "JSON");
          r = r.replaceAll("(?i)\\bSERIAL\\b", "INT AUTO_INCREMENT");
          r = r.replaceAll("(?i)\\bBIGSERIAL\\b", "BIGINT AUTO_INCREMENT");
          // Drop WHERE clause on non-unique partial indexes
          r = r.replaceAll("(?is)(CREATE\\s+INDEX\\s+[^;]+?\\([^)]+\\))\\s+WHERE\\s+[^;]+", "$1");
          return r;
        });
  }

  public static Object coerceSqliteParam(Object value) {
    if (value == null) return null;
    if (value instanceof Boolean b) return b ? 1 : 0;
    if (value instanceof Number || value instanceof String || value instanceof byte[]) return value;
    if (value instanceof Instant inst) return inst.toString();
    if (value instanceof Date d) return d.toInstant().toString();
    try {
      return JSON.writeValueAsString(value);
    } catch (Exception e) {
      return value.toString();
    }
  }

  public static List<Map<String, Object>> normalizeSqliteRows(
      List<Map<String, Object>> rows, List<ColumnMeta> columns) {
    var boolCols = new ArrayList<String>();
    var jsonCols = new ArrayList<String>();
    for (var c : columns) {
      String t = c.type() == null ? "" : c.type().toUpperCase(Locale.ROOT);
      if (t.equals("BOOLEAN") || t.equals("BOOL")) boolCols.add(c.name());
      else if (t.equals("JSON") || t.equals("JSONB")) jsonCols.add(c.name());
    }
    if (boolCols.isEmpty() && jsonCols.isEmpty()) return rows;
    for (var row : rows) {
      for (var name : boolCols) {
        if (row.get(name) instanceof Number n) row.put(name, n.intValue() != 0);
      }
      for (var name : jsonCols) {
        if (row.get(name) instanceof String s) {
          try {
            row.put(name, JSON.readValue(s, Object.class));
          } catch (Exception ignored) {
            // keep raw string
          }
        }
      }
    }
    return rows;
  }

  public static boolean isLocalUrl(String databaseUrl) {
    if (databaseUrl == null || databaseUrl.isBlank()) return true;
    try {
      String host = URI.create(databaseUrl).getHost();
      if (host == null) return true;
      String h = host.toLowerCase(Locale.ROOT);
      return h.equals("localhost")
          || h.equals("127.0.0.1")
          || h.equals("::1")
          || h.equals("postgres")
          || h.equals("db")
          || h.endsWith(".internal");
    } catch (Exception ignored) {
      return true;
    }
  }

  public static Map<String, Object> derivePostgresSsl(String databaseUrl, Map<String, String> env) {
    String mode = env.getOrDefault("PGSSLMODE", "").toLowerCase(Locale.ROOT);
    if (mode.equals("disable")) return null;
    if (databaseUrl != null && databaseUrl.toLowerCase(Locale.ROOT).contains("sslmode=disable"))
      return null;
    if (mode.equals("require")
        || mode.equals("verify-ca")
        || mode.equals("verify-full")
        || (databaseUrl != null && databaseUrl.toLowerCase(Locale.ROOT).contains("sslmode=require"))
        || !isLocalUrl(databaseUrl)) {
      boolean strict = mode.equals("verify-ca") || mode.equals("verify-full");
      return Map.of("rejectUnauthorized", strict);
    }
    return null;
  }

  public static String configuredSqlitePath(Map<String, String> env) {
    String path = env.get("SQLITE_PATH");
    if (path == null || path.isBlank()) path = env.get("DATABASE_PATH");
    if (path == null || path.isBlank()) path = env.get("DATABASE_URL");
    if (path != null && path.startsWith("sqlite:")) path = path.substring("sqlite:".length());
    if (path != null && path.startsWith("file:")) path = path.substring("file:".length());
    return (path == null || path.isBlank()) ? "./data.sqlite" : path;
  }

  public static boolean isPrivateDatabasePath(Path path) {
    if (path == null) return false;
    String s = path.normalize().toString();
    return s.equals(":memory:")
        || (!s.contains("..") && !s.startsWith("/etc/") && !s.startsWith("/proc/"));
  }

  public static String resolvePostgresUrl(Map<String, String> env) {
    String url = env.get("DATABASE_URL");
    if (url != null && !url.isBlank()) return url;
    String host = env.getOrDefault("PGHOST", "localhost");
    String port = env.getOrDefault("PGPORT", "5432");
    String db = env.getOrDefault("PGDATABASE", "myapp");
    String user = env.getOrDefault("PGUSER", "postgres");
    String pass = env.get("PGPASSWORD");
    String auth = pass != null && !pass.isEmpty() ? user + ":" + pass + "@" : user + "@";
    return "postgresql://" + auth + host + ":" + port + "/" + db;
  }

  public static String resolveMysqlUrl(Map<String, String> env) {
    String url = env.get("MYSQL_URL");
    if (url != null && !url.isBlank()) return url;
    String host = env.getOrDefault("MYSQL_HOST", "localhost");
    String port = env.getOrDefault("MYSQL_PORT", "3306");
    String db = env.getOrDefault("MYSQL_DATABASE", "myapp");
    String user = env.getOrDefault("MYSQL_USER", "root");
    String pass = env.get("MYSQL_PASSWORD");
    String auth = pass != null && !pass.isEmpty() ? user + ":" + pass + "@" : user + "@";
    return "mysql://" + auth + host + ":" + port + "/" + db;
  }

  public static int indexPrefixLength() {
    return IDX_PREFIX;
  }
}
