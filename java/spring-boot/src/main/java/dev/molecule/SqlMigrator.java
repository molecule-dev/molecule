package dev.molecule;

import java.io.IOException;
import java.nio.file.*;
import java.sql.*;
import java.time.Instant;
import java.util.*;
import java.util.regex.Pattern;
import javax.sql.DataSource;

/** SQL migration runner with _molecule_migrations ledger for SQLite, PostgreSQL, and MySQL. */
public final class SqlMigrator {
  public static final String MIGRATION_LEDGER = "_molecule_migrations";

  private static final Set<String> IDEMPOTENT_PG_CODES =
      Set.of("42P07", "42701", "42710", "42P06", "42P04", "42723");
  private static final Pattern ADD_COL_IF_NOT_EXISTS =
      Pattern.compile(
          "ALTER\\s+TABLE\\s+[\"`]?([A-Za-z_][A-Za-z0-9_]*)[\"`]?\\s+ADD\\s+COLUMN\\s+IF\\s+NOT\\s+EXISTS\\s+[\"`]?([A-Za-z_][A-Za-z0-9_]*)[\"`]?",
          Pattern.CASE_INSENSITIVE);
  private static final Pattern DROP_COL_IF_EXISTS =
      Pattern.compile(
          "ALTER\\s+TABLE\\s+[\"`]?([A-Za-z_][A-Za-z0-9_]*)[\"`]?\\s+DROP\\s+COLUMN\\s+IF\\s+EXISTS\\s+[\"`]?([A-Za-z_][A-Za-z0-9_]*)[\"`]?",
          Pattern.CASE_INSENSITIVE);

  public enum Engine {
    SQLITE,
    POSTGRESQL,
    MYSQL
  }

  public record MigrationReport(List<String> applied, List<String> skipped, boolean adopted) {}

  private SqlMigrator() {}

  public static MigrationReport runMigrations(DataSource source, Engine engine, Path migrationsDir)
      throws IOException, SQLException {
    if (!Files.isDirectory(migrationsDir)) return new MigrationReport(List.of(), List.of(), false);
    List<Path> files;
    try (var stream = Files.list(migrationsDir)) {
      files =
          stream
              .filter(p -> Files.isRegularFile(p) && p.getFileName().toString().endsWith(".sql"))
              .sorted(Comparator.comparing(p -> p.getFileName().toString()))
              .toList();
    }
    try (var conn = source.getConnection()) {
      var ledger = openLedger(conn, engine);
      var appliedNow = new ArrayList<String>();
      var skipped = new ArrayList<String>();
      for (Path file : files) {
        String name = file.getFileName().toString();
        if (ledger.applied().contains(name)) {
          skipped.add(name);
          continue;
        }
        String raw = Files.readString(file);
        applyFile(conn, engine, name, raw, ledger.adopting());
        record(conn, engine, name);
        appliedNow.add(name);
      }
      return new MigrationReport(appliedNow, skipped, ledger.adopting());
    }
  }

  private record LedgerState(Set<String> applied, boolean adopting) {}

  private static LedgerState openLedger(Connection conn, Engine engine) throws SQLException {
    boolean hadLedger = false;
    int existingTables = 0;
    switch (engine) {
      case SQLITE -> {
        try (var st = conn.createStatement();
            var rs =
                st.executeQuery(
                    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")) {
          while (rs.next()) {
            existingTables++;
            if (MIGRATION_LEDGER.equals(rs.getString(1))) hadLedger = true;
          }
        }
        try (var st = conn.createStatement()) {
          st.execute(
              "CREATE TABLE IF NOT EXISTS \""
                  + MIGRATION_LEDGER
                  + "\" (\"file\" TEXT PRIMARY KEY, \"applied_at\" TEXT NOT NULL)");
        }
      }
      case POSTGRESQL -> {
        try (var st = conn.createStatement();
            var rs =
                st.executeQuery(
                    "SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'")) {
          while (rs.next()) {
            existingTables++;
            if (MIGRATION_LEDGER.equals(rs.getString(1))) hadLedger = true;
          }
        }
        try (var st = conn.createStatement()) {
          st.execute(
              "CREATE TABLE IF NOT EXISTS \""
                  + MIGRATION_LEDGER
                  + "\" (\"file\" TEXT PRIMARY KEY, \"applied_at\" TIMESTAMPTZ NOT NULL DEFAULT now())");
        }
      }
      case MYSQL -> {
        try (var st = conn.createStatement();
            var rs =
                st.executeQuery(
                    "SELECT table_name FROM information_schema.tables WHERE table_schema = DATABASE()")) {
          while (rs.next()) {
            existingTables++;
            if (MIGRATION_LEDGER.equals(rs.getString(1))) hadLedger = true;
          }
        }
        try (var st = conn.createStatement()) {
          st.execute(
              "CREATE TABLE IF NOT EXISTS \""
                  + MIGRATION_LEDGER
                  + "\" (\"file\" VARCHAR(255) PRIMARY KEY, \"applied_at\" VARCHAR(40) NOT NULL)");
        }
      }
    }
    var applied = new HashSet<String>();
    try (var st = conn.createStatement();
        var rs = st.executeQuery("SELECT \"file\" FROM \"" + MIGRATION_LEDGER + "\"")) {
      while (rs.next()) applied.add(rs.getString(1));
    }
    return new LedgerState(applied, !hadLedger && existingTables > 0);
  }

  private static void record(Connection conn, Engine engine, String file) throws SQLException {
    String sql =
        switch (engine) {
          case SQLITE ->
              "INSERT OR IGNORE INTO \""
                  + MIGRATION_LEDGER
                  + "\" (\"file\", \"applied_at\") VALUES (?, ?)";
          case POSTGRESQL ->
              "INSERT INTO \""
                  + MIGRATION_LEDGER
                  + "\" (\"file\", \"applied_at\") VALUES (?, now()) ON CONFLICT DO NOTHING";
          case MYSQL ->
              "INSERT IGNORE INTO \""
                  + MIGRATION_LEDGER
                  + "\" (\"file\", \"applied_at\") VALUES (?, ?)";
        };
    try (var ps = conn.prepareStatement(sql)) {
      ps.setString(1, file);
      if (engine != Engine.POSTGRESQL) ps.setString(2, Instant.now().toString());
      ps.executeUpdate();
    }
  }

  private static void applyFile(
      Connection conn, Engine engine, String fileName, String raw, boolean adopting)
      throws SQLException {
    String sql =
        switch (engine) {
          case SQLITE -> raw;
          case MYSQL -> SqlDialect.translateDdlToMysql(raw, fileName);
          case POSTGRESQL -> raw;
        };
    List<String> statements = splitStatements(sql);
    for (String stmt : statements) {
      if (stmt.isBlank()) continue;
      if (engine == Engine.SQLITE) {
        String mask = SqlDialect.maskSql(stmt, true);
        var addMatch = ADD_COL_IF_NOT_EXISTS.matcher(mask);
        if (addMatch.find() && sqliteHasColumn(conn, addMatch.group(1), addMatch.group(2))) {
          continue;
        }
        var dropMatch = DROP_COL_IF_EXISTS.matcher(mask);
        if (dropMatch.find()
            && sqliteTableExists(conn, dropMatch.group(1))
            && !sqliteHasColumn(conn, dropMatch.group(1), dropMatch.group(2))) {
          continue;
        }
        stmt = SqlDialect.translateDdlToSqlite(stmt);
      }
      try (var st = conn.createStatement()) {
        st.execute(stmt);
      } catch (SQLException ex) {
        if (adopting && isIdempotencyError(engine, ex)) continue;
        throw ex;
      }
    }
  }

  private static boolean sqliteTableExists(Connection conn, String table) throws SQLException {
    try (var ps =
        conn.prepareStatement(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND lower(name)=lower(?)")) {
      ps.setString(1, table);
      try (var rs = ps.executeQuery()) {
        return rs.next();
      }
    }
  }

  private static boolean sqliteHasColumn(Connection conn, String table, String column)
      throws SQLException {
    try (var ps = conn.prepareStatement("SELECT name FROM pragma_table_info(?)")) {
      ps.setString(1, table);
      try (var rs = ps.executeQuery()) {
        while (rs.next()) {
          if (column.equalsIgnoreCase(rs.getString(1))) return true;
        }
      }
    }
    return false;
  }

  public static boolean isIdempotencyError(Engine engine, SQLException ex) {
    String state = ex.getSQLState();
    String msg = ex.getMessage() == null ? "" : ex.getMessage();
    return switch (engine) {
      case SQLITE ->
          msg.matches("(?i).*(?:table|index|trigger|view) .+ already exists.*")
              || msg.matches("(?i).*duplicate column name: .*");
      case POSTGRESQL -> {
        if ("42P16".equals(state)) yield msg.matches("(?i).*multiple primary keys for table.*");
        if (state != null && IDEMPOTENT_PG_CODES.contains(state)) yield true;
        yield msg.matches("(?i).*already exists.*")
            || msg.matches("(?i).*duplicate (?:column|key|object) name.*");
      }
      case MYSQL -> {
        int code = ex.getErrorCode();
        if (code == 1050 || code == 1060 || code == 1061 || code == 1007) yield true;
        yield msg.matches("(?i).*already exists.*")
            || msg.matches("(?i).*duplicate (?:column|key) name.*");
      }
    };
  }

  static List<String> splitStatements(String sql) {
    String mask = SqlDialect.maskSql(sql, true);
    var out = new ArrayList<String>();
    int start = 0;
    for (int i = 0; i < mask.length(); i++) {
      if (mask.charAt(i) == ';') {
        String stmt = sql.substring(start, i).trim();
        if (!stmt.isEmpty()) out.add(stmt);
        start = i + 1;
      }
    }
    String tail = sql.substring(start).trim();
    if (!tail.isEmpty()) out.add(tail);
    return out;
  }
}
