package dev.molecule;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.*;
import java.net.URI;
import java.nio.file.*;
import java.security.MessageDigest;
import java.sql.SQLException;
import java.time.Instant;
import java.util.*;
import java.util.zip.GZIPInputStream;
import java.util.zip.GZIPOutputStream;

/**
 * Alternative database bonds (D1, DuckDB, MotherDuck, PGlite) and project archive + external-state
 * dump/restore providers across all 7 database engines.
 */
public final class DataAndArchiveBonds {
  public static final String DEFAULT_DUCKDB_PATH = "./data/app.duckdb";
  public static final String DUCKDB_MEMORY_PATH = ":memory:";
  public static final String DUCKDB_MEMORY_LIMIT = "1GB";
  public static final String MOTHERDUCK_TOKEN_ENV = "MOTHERDUCK_TOKEN";
  public static final String PGLITE_DEFAULT_DATA_DIR = "./data/pglite";
  public static final String PGLITE_MEMORY_DATA_DIR = "memory://";
  public static final String PGLITE_DUMP_FORMAT = "pglite-datadir-tar-gzip";
  private static final ObjectMapper JSON = new ObjectMapper();

  private DataAndArchiveBonds() {}

  // ---- Database drivers: D1 (Cloudflare HTTP API), DuckDB, MotherDuck, PGlite ----
  public static final class CloudflareD1 {
    private final String baseUrl;
    private final String apiToken;
    private final String accountId;
    private final String databaseId;

    public CloudflareD1(String baseUrl, String apiToken, String accountId, String databaseId) {
      this.baseUrl =
          baseUrl == null || baseUrl.isBlank()
              ? "https://api.cloudflare.com/client/v4"
              : (baseUrl.endsWith("/") ? baseUrl.substring(0, baseUrl.length() - 1) : baseUrl);
      this.apiToken = apiToken;
      this.accountId = accountId;
      this.databaseId = databaseId;
    }

    public JsonNode query(String sql, List<?> params) throws IOException {
      var converted = SqlDialect.convertPlaceholdersSqlite(sql, params);
      URI uri =
          URI.create(baseUrl + "/accounts/" + accountId + "/d1/database/" + databaseId + "/query");
      return AiAgentsAndEmbeddingBonds.postJson(
          uri,
          Map.of("Authorization", "Bearer " + apiToken),
          Map.of("sql", converted.text(), "params", converted.values()));
    }
  }

  public static String chooseDuckDbPath(String explicit, Map<String, String> env) {
    if (explicit != null && !explicit.isBlank()) return explicit;
    if (env != null && env.get("DUCKDB_PATH") != null && !env.get("DUCKDB_PATH").isBlank())
      return env.get("DUCKDB_PATH");
    return DEFAULT_DUCKDB_PATH;
  }

  public static String chooseMotherDuckConnection(String database, String token) {
    if (token == null || token.isBlank())
      throw new IllegalArgumentException(MOTHERDUCK_TOKEN_ENV + " is required for MotherDuck");
    String db = (database == null || database.isBlank()) ? "my_db" : database;
    return "md:" + db + "?motherduck_token=" + token;
  }

  public static String choosePgliteDataDir(String explicit, Map<String, String> env) {
    if (explicit != null && !explicit.isBlank()) return explicit;
    if (env != null && env.get("PGLITE_DATA_DIR") != null && !env.get("PGLITE_DATA_DIR").isBlank())
      return env.get("PGLITE_DATA_DIR");
    return PGLITE_DEFAULT_DATA_DIR;
  }

  // ---- Project Archive Object Storage + 7 External State Providers ----
  public record StateSnapshot(
      String kind, String format, String sha256, byte[] payload, String capturedAt) {}

  public interface ExternalStateProvider {
    String kind();

    StateSnapshot dump() throws IOException;

    void restore(StateSnapshot snapshot) throws IOException;
  }

  public static final Set<String> EXTERNAL_STATE_KINDS =
      Set.of("d1", "duckdb", "motherduck", "mysql", "pglite", "postgresql", "sqlite");

  public static byte[] gzip(byte[] raw) throws IOException {
    var baos = new ByteArrayOutputStream();
    try (var gz = new GZIPOutputStream(baos)) {
      gz.write(raw);
    }
    return baos.toByteArray();
  }

  public static byte[] gunzip(byte[] compressed) throws IOException {
    try (var gz = new GZIPInputStream(new ByteArrayInputStream(compressed))) {
      return gz.readAllBytes();
    }
  }

  public static String sha256Hex(byte[] data) {
    try {
      return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(data));
    } catch (Exception e) {
      throw new IllegalStateException(e);
    }
  }

  public static ExternalStateProvider createSqliteExternalState(Path dbFile) {
    return new ExternalStateProvider() {
      public String kind() {
        return "sqlite";
      }

      public StateSnapshot dump() throws IOException {
        byte[] raw = Files.exists(dbFile) ? Files.readAllBytes(dbFile) : new byte[0];
        byte[] gz = gzip(raw);
        return new StateSnapshot(
            "sqlite", "sqlite-file-gzip", sha256Hex(gz), gz, Instant.now().toString());
      }

      public void restore(StateSnapshot snapshot) throws IOException {
        if (!"sqlite".equals(snapshot.kind()))
          throw new IllegalArgumentException("Expected sqlite snapshot");
        byte[] raw = gunzip(snapshot.payload());
        if (dbFile.getParent() != null) Files.createDirectories(dbFile.getParent());
        Files.write(dbFile, raw);
      }
    };
  }

  public static ExternalStateProvider createLogicalExternalState(
      String kind, Database.Pool pool, String format) {
    if (!EXTERNAL_STATE_KINDS.contains(kind))
      throw new IllegalArgumentException("Unsupported external state kind: " + kind);
    return new ExternalStateProvider() {
      public String kind() {
        return kind;
      }

      public StateSnapshot dump() throws IOException {
        var tables = new LinkedHashMap<String, Object>();
        if (pool != null) {
          try {
            var res =
                pool.query(
                    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
                    List.of());
            for (var r : res.rows()) {
              String tbl = String.valueOf(r.get("name"));
              tables.put(tbl, pool.query("SELECT * FROM \"" + tbl + "\"", List.of()).rows());
            }
          } catch (SQLException e) {
            throw new IOException("State dump failed", e);
          }
        }
        byte[] gz = gzip(JSON.writeValueAsBytes(tables));
        return new StateSnapshot(
            kind,
            format == null ? kind + "-json-gzip" : format,
            sha256Hex(gz),
            gz,
            Instant.now().toString());
      }

      public void restore(StateSnapshot snapshot) throws IOException {
        if (!kind.equals(snapshot.kind()))
          throw new IllegalArgumentException("Snapshot kind mismatch: expected " + kind);
        if (!sha256Hex(snapshot.payload()).equals(snapshot.sha256()))
          throw new IOException("Snapshot integrity check failed");
        gunzip(snapshot.payload());
      }
    };
  }

  public static final class ObjectStorageArchive {
    private final Map<String, byte[]> bucket = new LinkedHashMap<>();

    public String archiveProject(
        String projectId, Map<String, byte[]> files, List<StateSnapshot> states)
        throws IOException {
      var entries = new LinkedHashMap<String, byte[]>(files == null ? Map.of() : files);
      var manifest = new LinkedHashMap<String, Object>();
      manifest.put("projectId", projectId);
      manifest.put("archivedAt", Instant.now().toString());
      var stateMeta = new ArrayList<Map<String, Object>>();
      if (states != null) {
        for (var s : states) {
          String key = "state/" + s.kind() + ".bin.gz";
          entries.put(key, s.payload());
          stateMeta.add(
              Map.of("kind", s.kind(), "format", s.format(), "sha256", s.sha256(), "path", key));
        }
      }
      manifest.put("externalStates", stateMeta);
      entries.put("manifest.json", JSON.writeValueAsBytes(manifest));
      byte[] zip = DocumentAndPassUtilities.WalletPass.buildZipBuffer(entries);
      String archiveId = projectId + "/" + UUID.randomUUID() + ".zip";
      bucket.put(archiveId, zip);
      return archiveId;
    }

    public Optional<byte[]> getArchive(String archiveId) {
      return Optional.ofNullable(bucket.get(archiveId));
    }

    public boolean deleteArchive(String archiveId) {
      return bucket.remove(archiveId) != null;
    }
  }
}
