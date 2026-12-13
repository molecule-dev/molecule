package dev.molecule;

import com.fasterxml.jackson.databind.JsonNode;
import java.io.IOException;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.sql.SQLException;
import java.time.Instant;
import java.util.*;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.Predicate;
import java.util.regex.Pattern;

/**
 * Platform, storage, search, compliance, permissions, multi-tenancy, reporting, workflow, and
 * paracrine bonds: uploads-encrypted, uploads-mirror, reporting-database, workflow-database,
 * multi-tenancy-schema, search-elasticsearch, compliance-gdpr, permissions-casbin, paracrine-file.
 */
public final class PlatformDataBonds {
  public static final String ENCRYPTED_ID_PREFIX = "enc1.";
  public static final String MIRROR_ID_PREFIX = "mir1.";
  public static final Pattern MIRROR_TARGET_NAME_PATTERN = Pattern.compile("^[A-Za-z0-9_-]{1,32}$");

  private PlatformDataBonds() {}

  // ---- @molecule/api-uploads-encrypted ----
  public static final class EncryptedUploads {
    public record ParsedId(String context, String innerId) {}

    public static String encodeEncryptedId(String context, String innerId) {
      if (context == null || context.isEmpty() || innerId == null || innerId.isEmpty())
        throw new IllegalArgumentException("Encrypted upload context and innerId are required");
      String encCtx =
          Base64.getUrlEncoder()
              .withoutPadding()
              .encodeToString(context.getBytes(StandardCharsets.UTF_8));
      return ENCRYPTED_ID_PREFIX + encCtx + "." + innerId;
    }

    public static ParsedId parseEncryptedId(String encoded) {
      if (encoded == null || !encoded.startsWith(ENCRYPTED_ID_PREFIX))
        throw new IllegalArgumentException("Invalid encrypted upload id");
      String rest = encoded.substring(ENCRYPTED_ID_PREFIX.length());
      int dot = rest.indexOf('.');
      if (dot <= 0 || dot == rest.length() - 1)
        throw new IllegalArgumentException("Malformed encrypted upload id");
      String ctx =
          new String(Base64.getUrlDecoder().decode(rest.substring(0, dot)), StandardCharsets.UTF_8);
      return new ParsedId(ctx, rest.substring(dot + 1));
    }
  }

  // ---- @molecule/api-uploads-mirror ----
  public static final class MirrorUploads {
    public record CopyRef(String target, String id) {}

    public static String encodeMirrorId(List<CopyRef> copies) {
      if (copies == null || copies.isEmpty())
        throw new IllegalArgumentException("At least one mirror copy is required");
      var parts = new ArrayList<String>();
      for (var c : copies) {
        if (!MIRROR_TARGET_NAME_PATTERN.matcher(c.target()).matches())
          throw new IllegalArgumentException("Invalid mirror target: " + c.target());
        String encId =
            Base64.getUrlEncoder()
                .withoutPadding()
                .encodeToString(c.id().getBytes(StandardCharsets.UTF_8));
        parts.add(c.target() + ":" + encId);
      }
      return MIRROR_ID_PREFIX + String.join(",", parts);
    }

    public static List<CopyRef> decodeMirrorId(String encoded) {
      if (encoded == null || !encoded.startsWith(MIRROR_ID_PREFIX))
        throw new IllegalArgumentException("Invalid mirror upload id");
      var out = new ArrayList<CopyRef>();
      for (String part : encoded.substring(MIRROR_ID_PREFIX.length()).split(",")) {
        int colon = part.indexOf(':');
        if (colon <= 0) throw new IllegalArgumentException("Malformed mirror entry");
        String target = part.substring(0, colon);
        String id =
            new String(
                Base64.getUrlDecoder().decode(part.substring(colon + 1)), StandardCharsets.UTF_8);
        out.add(new CopyRef(target, id));
      }
      return out;
    }
  }

  // ---- @molecule/api-workflow-database ----
  public static final class WorkflowDatabase {
    public static final class WorkflowGuardRejectedError extends IllegalStateException {
      private static final long serialVersionUID = 1L;

      public WorkflowGuardRejectedError(String msg) {
        super(msg);
      }
    }

    private static final Map<String, Predicate<Map<String, Object>>> GUARDS =
        new ConcurrentHashMap<>();
    private static final Map<String, java.util.function.Consumer<Map<String, Object>>> ACTIONS =
        new ConcurrentHashMap<>();

    public static void registerGuard(String name, Predicate<Map<String, Object>> guard) {
      GUARDS.put(name, guard);
    }

    public static void registerAction(
        String name, java.util.function.Consumer<Map<String, Object>> action) {
      ACTIONS.put(name, action);
    }

    public static void clearHandlers() {
      GUARDS.clear();
      ACTIONS.clear();
    }

    public static String transition(
        String currentState,
        String targetState,
        String guardName,
        String actionName,
        Map<String, Object> context) {
      if (guardName != null) {
        var guard = GUARDS.get(guardName);
        if (guard != null && !guard.test(context)) {
          throw new WorkflowGuardRejectedError("Guard rejected transition: " + guardName);
        }
      }
      if (actionName != null) {
        var action = ACTIONS.get(actionName);
        if (action != null) action.accept(context);
      }
      return targetState;
    }
  }

  // ---- @molecule/api-reporting-database ----
  public static final class ReportingDatabase {
    public static boolean isScheduleDue(String cron, Instant now) {
      return AsyncRealtimeSchedulingBonds.CronAndSchedulers.cronMatches(cron, now);
    }

    public static List<Map<String, Object>> runReport(
        Database.Pool pool, String sql, List<?> params) throws SQLException {
      return pool.query(sql, params).rows();
    }
  }

  // ---- @molecule/api-multi-tenancy-schema ----
  public static final class MultiTenancySchema {
    private static final ThreadLocal<String> CURRENT_TENANT = new ThreadLocal<>();
    private static final Pattern SAFE_SCHEMA = Pattern.compile("^[a-z][a-z0-9_]{0,62}$");

    public static String schemaName(String tenantId) {
      String candidate =
          "tenant_" + tenantId.toLowerCase(Locale.ROOT).replaceAll("[^a-z0-9_]", "_");
      if (!SAFE_SCHEMA.matcher(candidate).matches())
        throw new IllegalArgumentException("Invalid tenant schema: " + tenantId);
      return candidate;
    }

    public static <T> T runWithTenant(String tenantId, java.util.function.Supplier<T> fn) {
      String prev = CURRENT_TENANT.get();
      CURRENT_TENANT.set(tenantId);
      try {
        return fn.get();
      } finally {
        if (prev == null) CURRENT_TENANT.remove();
        else CURRENT_TENANT.set(prev);
      }
    }

    public static Optional<String> currentTenant() {
      return Optional.ofNullable(CURRENT_TENANT.get());
    }
  }

  // ---- @molecule/api-search-elasticsearch ----
  public static final class ElasticsearchSearch {
    private final String baseUrl;
    private final String apiKey;

    public ElasticsearchSearch(String baseUrl, String apiKey) {
      this.baseUrl = baseUrl.endsWith("/") ? baseUrl.substring(0, baseUrl.length() - 1) : baseUrl;
      this.apiKey = apiKey;
    }

    private Map<String, String> headers() {
      return apiKey != null && !apiKey.isBlank()
          ? Map.of("Authorization", "ApiKey " + apiKey)
          : Map.of();
    }

    public JsonNode indexDoc(String index, String id, Map<String, Object> doc) throws IOException {
      return AiAgentsAndEmbeddingBonds.postJson(
          URI.create(baseUrl + "/" + index + "/_doc/" + id), headers(), doc);
    }

    public JsonNode search(String index, String query, int size) throws IOException {
      var body =
          Map.of(
              "size",
              size,
              "query",
              Map.of("multi_match", Map.of("query", query, "fields", List.of("*"))));
      return AiAgentsAndEmbeddingBonds.postJson(
          URI.create(baseUrl + "/" + index + "/_search"), headers(), body);
    }
  }

  // ---- @molecule/api-compliance-gdpr ----
  public static final class GdprCompliance {
    public record ConsentRecord(
        String userId, String purpose, boolean granted, String recordedAt) {}

    public static void ensureSchema(Database.Pool pool) throws SQLException {
      pool.query(
          "CREATE TABLE IF NOT EXISTS gdpr_consents (id TEXT PRIMARY KEY, \"userId\" TEXT NOT NULL, purpose TEXT NOT NULL, granted INTEGER NOT NULL, \"recordedAt\" TEXT NOT NULL)",
          List.of());
    }

    public static ConsentRecord recordConsent(
        Database.Store store, String userId, String purpose, boolean granted) throws SQLException {
      String now = Instant.now().toString();
      store.create(
          "gdpr_consents",
          Map.of(
              "id", UUID.randomUUID().toString(),
              "userId", userId,
              "purpose", purpose,
              "granted", granted ? 1 : 0,
              "recordedAt", now));
      return new ConsentRecord(userId, purpose, granted, now);
    }

    public static Map<String, Object> exportUserData(Database.Store store, String userId)
        throws SQLException {
      var consents =
          store.findMany(
              "gdpr_consents",
              new Database.Options(
                  List.of(new Database.Where("userId", "=", userId)), null, null, null, null));
      return Map.of("userId", userId, "exportedAt", Instant.now().toString(), "consents", consents);
    }
  }

  // ---- @molecule/api-permissions-casbin ----
  public static final class CasbinPermissions {
    public record Policy(String sub, String obj, String act) {}

    private final Set<Policy> policies = new LinkedHashSet<>();
    private final Map<String, Set<String>> roles = new LinkedHashMap<>();

    public void addPolicy(String sub, String obj, String act) {
      policies.add(new Policy(sub, obj, act));
    }

    public void addRoleForUser(String user, String role) {
      roles.computeIfAbsent(user, k -> new LinkedHashSet<>()).add(role);
    }

    public boolean enforce(String sub, String obj, String act) {
      var subjects = new LinkedHashSet<String>();
      subjects.add(sub);
      subjects.add("*");
      subjects.addAll(roles.getOrDefault(sub, Set.of()));
      for (var p : policies) {
        if (subjects.contains(p.sub())
            && ("*".equals(p.obj()) || p.obj().equals(obj))
            && ("*".equals(p.act()) || p.act().equals(act))) {
          return true;
        }
      }
      return false;
    }
  }

  // ---- @molecule/api-paracrine-file ----
  public static final class ParacrineFile {
    private final Path dir;

    public ParacrineFile(Path dir) {
      this.dir = dir;
    }

    public void emit(String channel, String message) throws IOException {
      Files.createDirectories(dir);
      Files.writeString(
          dir.resolve(channel + ".jsonl"),
          message + "\n",
          StandardOpenOption.CREATE,
          StandardOpenOption.APPEND);
    }

    public List<String> read(String channel) throws IOException {
      Path file = dir.resolve(channel + ".jsonl");
      if (!Files.exists(file)) return List.of();
      return Files.readAllLines(file);
    }
  }
}
