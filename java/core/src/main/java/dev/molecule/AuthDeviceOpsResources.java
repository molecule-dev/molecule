package dev.molecule;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.sql.SQLException;
import java.time.Instant;
import java.util.*;

/**
 * Auth, device, IoT, operations, and tenancy resources: api-key, device-auth-token, device,
 * feature-flag, firmware, readings, status-page, subscriber, project, workspace.
 */
public final class AuthDeviceOpsResources {
  private static final SecureRandom RNG = new SecureRandom();

  private AuthDeviceOpsResources() {}

  // ---- Shared token utilities for @molecule/api-resource-api-key &
  // @molecule/api-resource-device-auth-token ----
  public static final class TokenResources {
    public static final String API_KEY_PREFIX = "sk_";
    public static final String DEVICE_TOKEN_PREFIX = "dvt_";
    public static final int MASKED_TAIL_LENGTH = 4;
    public static final int PLAINTEXT_BYTES = 32;

    public static String generatePlaintextToken(String prefix) {
      byte[] bytes = new byte[PLAINTEXT_BYTES];
      RNG.nextBytes(bytes);
      return (prefix == null ? API_KEY_PREFIX : prefix)
          + Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
    }

    public static String hashPlaintextToken(String plaintext) {
      try {
        byte[] digest =
            MessageDigest.getInstance("SHA-256").digest(plaintext.getBytes(StandardCharsets.UTF_8));
        return HexFormat.of().formatHex(digest);
      } catch (Exception e) {
        throw new IllegalStateException(e);
      }
    }

    public static String maskPlaintextToken(String plaintext) {
      if (plaintext == null || plaintext.length() <= MASKED_TAIL_LENGTH) return "\u2026";
      int underscore = plaintext.indexOf('_');
      String head = underscore >= 0 ? plaintext.substring(0, underscore + 1) : "";
      String tail = plaintext.substring(plaintext.length() - MASKED_TAIL_LENGTH);
      return head + "\u2026" + tail;
    }

    public static boolean constantTimeEqual(String a, String b) {
      if (a == null || b == null) return false;
      return MessageDigest.isEqual(
          a.getBytes(StandardCharsets.UTF_8), b.getBytes(StandardCharsets.UTF_8));
    }

    public static void ensureSchema(Database.Pool pool) throws SQLException {
      pool.query(
          "CREATE TABLE IF NOT EXISTS api_keys (id TEXT PRIMARY KEY, \"userId\" TEXT NOT NULL, name TEXT NOT NULL, \"tokenHash\" TEXT UNIQUE NOT NULL, masked TEXT NOT NULL, \"revokedAt\" TEXT, \"lastUsedAt\" TEXT, \"createdAt\" TEXT NOT NULL)",
          List.of());
      pool.query(
          "CREATE TABLE IF NOT EXISTS device_auth_tokens (id TEXT PRIMARY KEY, \"deviceId\" TEXT NOT NULL, \"tokenHash\" TEXT UNIQUE NOT NULL, masked TEXT NOT NULL, \"revokedAt\" TEXT, \"lastUsedAt\" TEXT, \"createdAt\" TEXT NOT NULL)",
          List.of());
    }

    public static Map<String, Object> createApiKey(Database.Store store, String userId, String name)
        throws SQLException {
      String plaintext = generatePlaintextToken(API_KEY_PREFIX);
      var row = new LinkedHashMap<String, Object>();
      row.put("id", UUID.randomUUID().toString());
      row.put("userId", userId);
      row.put("name", name);
      row.put("tokenHash", hashPlaintextToken(plaintext));
      row.put("masked", maskPlaintextToken(plaintext));
      row.put("createdAt", Instant.now().toString());
      store.create("api_keys", row);
      row.put("plaintext", plaintext);
      return row;
    }

    public static Map<String, Object> issueDeviceToken(Database.Store store, String deviceId)
        throws SQLException {
      String plaintext = generatePlaintextToken(DEVICE_TOKEN_PREFIX);
      var row = new LinkedHashMap<String, Object>();
      row.put("id", UUID.randomUUID().toString());
      row.put("deviceId", deviceId);
      row.put("tokenHash", hashPlaintextToken(plaintext));
      row.put("masked", maskPlaintextToken(plaintext));
      row.put("createdAt", Instant.now().toString());
      store.create("device_auth_tokens", row);
      row.put("plaintext", plaintext);
      return row;
    }
  }

  // ---- @molecule/api-resource-device ----
  public static final class Devices {
    public static void ensureSchema(Database.Pool pool) throws SQLException {
      pool.query(
          "CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, \"userId\" TEXT NOT NULL, name TEXT NOT NULL, \"pushPlatform\" TEXT, \"pushToken\" TEXT, \"createdAt\" TEXT NOT NULL, \"updatedAt\" TEXT NOT NULL)",
          List.of());
    }

    public static String createOrUpdate(Database.Store store, String userId, String name)
        throws SQLException {
      var existing =
          store.findOne(
              "devices",
              List.of(
                  new Database.Where("userId", "=", userId),
                  new Database.Where("name", "=", name)));
      String now = Instant.now().toString();
      if (existing.isPresent()) {
        String id = String.valueOf(existing.get().get("id"));
        store.updateById("devices", id, Map.of("updatedAt", now));
        return id;
      }
      String id = UUID.randomUUID().toString();
      store.create(
          "devices",
          Map.of(
              "id", id,
              "userId", userId,
              "name", name,
              "createdAt", now,
              "updatedAt", now));
      return id;
    }
  }

  // ---- @molecule/api-resource-feature-flag ----
  public static final class FeatureFlagResource {
    public static final List<String> FLAG_STATES = List.of("on", "off", "killed", "scheduled");
    public static final List<String> FLAG_TYPES =
        List.of("boolean", "multivariate", "string", "number");

    public static void ensureSchema(Database.Pool pool) throws SQLException {
      pool.query(
          "CREATE TABLE IF NOT EXISTS resource_feature_flags (id TEXT PRIMARY KEY, \"userId\" TEXT NOT NULL, key TEXT UNIQUE NOT NULL, state TEXT NOT NULL, type TEXT NOT NULL, \"createdAt\" TEXT NOT NULL)",
          List.of());
    }

    public static Map<String, Object> createFlag(
        Database.Store store, String userId, String key, String state, String type)
        throws SQLException {
      if (!FLAG_STATES.contains(state))
        throw new IllegalArgumentException("Invalid flag state: " + state);
      if (!FLAG_TYPES.contains(type))
        throw new IllegalArgumentException("Invalid flag type: " + type);
      var row = new LinkedHashMap<String, Object>();
      row.put("id", UUID.randomUUID().toString());
      row.put("userId", userId);
      row.put("key", key);
      row.put("state", state);
      row.put("type", type);
      row.put("createdAt", Instant.now().toString());
      store.create("resource_feature_flags", row);
      return row;
    }
  }

  // ---- @molecule/api-resource-firmware & @molecule/api-resource-readings ----
  public static final class IotResources {
    public static final List<String> GRANULARITIES = List.of("raw", "5min", "hour", "day");

    public record AggregateBucket(String bucket, double min, double max, double avg, long count) {}

    public static void ensureSchema(Database.Pool pool) throws SQLException {
      pool.query(
          "CREATE TABLE IF NOT EXISTS firmwares (id TEXT PRIMARY KEY, \"ownerId\" TEXT NOT NULL, version TEXT NOT NULL, status TEXT NOT NULL, checksum TEXT, \"createdAt\" TEXT NOT NULL)",
          List.of());
      pool.query(
          "CREATE TABLE IF NOT EXISTS firmware_rollouts (id TEXT PRIMARY KEY, \"firmwareId\" TEXT NOT NULL, percentage INTEGER NOT NULL, status TEXT NOT NULL, \"createdAt\" TEXT NOT NULL)",
          List.of());
      pool.query(
          "CREATE TABLE IF NOT EXISTS sensor_readings (id TEXT PRIMARY KEY, \"deviceId\" TEXT NOT NULL, metric TEXT NOT NULL, value REAL NOT NULL, \"recordedAt\" TEXT NOT NULL)",
          List.of());
    }

    public static Map<String, Object> createFirmware(
        Database.Store store, String ownerId, String version, String status) throws SQLException {
      var row = new LinkedHashMap<String, Object>();
      row.put("id", UUID.randomUUID().toString());
      row.put("ownerId", ownerId);
      row.put("version", version);
      row.put("status", status);
      row.put("createdAt", Instant.now().toString());
      store.create("firmwares", row);
      return row;
    }

    public static Map<String, Object> ingestReading(
        Database.Store store, String deviceId, String metric, double value, String recordedAt)
        throws SQLException {
      var row = new LinkedHashMap<String, Object>();
      row.put("id", UUID.randomUUID().toString());
      row.put("deviceId", deviceId);
      row.put("metric", metric);
      row.put("value", value);
      row.put("recordedAt", recordedAt == null ? Instant.now().toString() : recordedAt);
      store.create("sensor_readings", row);
      return row;
    }

    public static AggregateBucket summarizeValues(String bucket, List<Double> values) {
      double min = Double.POSITIVE_INFINITY;
      double max = Double.NEGATIVE_INFINITY;
      double sum = 0;
      for (double v : values) {
        if (v < min) min = v;
        if (v > max) max = v;
        sum += v;
      }
      return new AggregateBucket(
          bucket,
          values.isEmpty() ? 0 : min,
          values.isEmpty() ? 0 : max,
          values.isEmpty() ? 0 : sum / values.size(),
          values.size());
    }
  }

  // ---- @molecule/api-resource-status-page & @molecule/api-resource-subscriber ----
  public static final class StatusAndSubscribers {
    public static final List<String> SUBSCRIBER_CHANNELS = List.of("email", "sms", "webhook");
    public static final List<String> SUBSCRIBER_STATUSES =
        List.of("pending", "confirmed", "unsubscribed");

    public static String generateToken() {
      byte[] buf = new byte[24];
      RNG.nextBytes(buf);
      return HexFormat.of().formatHex(buf);
    }

    public static void ensureSchema(Database.Pool pool) throws SQLException {
      pool.query(
          "CREATE TABLE IF NOT EXISTS services (id TEXT PRIMARY KEY, name TEXT NOT NULL, status TEXT NOT NULL, \"createdAt\" TEXT NOT NULL)",
          List.of());
      pool.query(
          "CREATE TABLE IF NOT EXISTS incidents (id TEXT PRIMARY KEY, \"serviceId\" TEXT NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL, \"createdAt\" TEXT NOT NULL)",
          List.of());
      pool.query(
          "CREATE TABLE IF NOT EXISTS subscribers (id TEXT PRIMARY KEY, channel TEXT NOT NULL, endpoint TEXT NOT NULL, status TEXT NOT NULL, token TEXT NOT NULL, \"createdAt\" TEXT NOT NULL)",
          List.of());
    }

    public static Map<String, Object> subscribe(
        Database.Store store, String channel, String endpoint) throws SQLException {
      if (!SUBSCRIBER_CHANNELS.contains(channel))
        throw new IllegalArgumentException("Unsupported channel: " + channel);
      var row = new LinkedHashMap<String, Object>();
      row.put("id", UUID.randomUUID().toString());
      row.put("channel", channel);
      row.put("endpoint", endpoint);
      row.put("status", "pending");
      row.put("token", generateToken());
      row.put("createdAt", Instant.now().toString());
      store.create("subscribers", row);
      return row;
    }

    public static boolean confirmSubscriber(Database.Store store, String token)
        throws SQLException {
      var found = store.findOne("subscribers", List.of(new Database.Where("token", "=", token)));
      if (found.isEmpty()) return false;
      store.updateById(
          "subscribers", String.valueOf(found.get().get("id")), Map.of("status", "confirmed"));
      return true;
    }
  }

  // ---- @molecule/api-resource-project & @molecule/api-resource-workspace ----
  public static final class ProjectsAndWorkspaces {
    public static final List<String> PROJECT_TYPES =
        List.of("api", "app", "full-stack", "static", "status-page", "status-page-edge");
    public static final List<String> WORKSPACE_ROLES = List.of("member", "admin", "owner");

    public static boolean isProjectType(String type) {
      return type != null && PROJECT_TYPES.contains(type);
    }

    public static void assertCanGrantRole(String actorRole, String targetRole) {
      int actorIdx = WORKSPACE_ROLES.indexOf(actorRole);
      int targetIdx = WORKSPACE_ROLES.indexOf(targetRole);
      if (actorIdx < 0 || targetIdx < 0 || actorIdx < targetIdx || actorIdx < 1) {
        throw new SecurityException("Insufficient role to grant " + targetRole);
      }
    }

    public static void ensureSchema(Database.Pool pool) throws SQLException {
      pool.query(
          "CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, \"userId\" TEXT NOT NULL, name TEXT NOT NULL, type TEXT NOT NULL, \"createdAt\" TEXT NOT NULL)",
          List.of());
      pool.query(
          "CREATE TABLE IF NOT EXISTS workspaces (id TEXT PRIMARY KEY, \"ownerId\" TEXT NOT NULL, name TEXT NOT NULL, slug TEXT UNIQUE NOT NULL, \"createdAt\" TEXT NOT NULL)",
          List.of());
      pool.query(
          "CREATE TABLE IF NOT EXISTS workspace_members (id TEXT PRIMARY KEY, \"workspaceId\" TEXT NOT NULL, \"userId\" TEXT NOT NULL, role TEXT NOT NULL, \"createdAt\" TEXT NOT NULL)",
          List.of());
    }

    public static Map<String, Object> createProject(
        Database.Store store, String userId, String name, String type) throws SQLException {
      if (!isProjectType(type)) throw new IllegalArgumentException("Invalid project type: " + type);
      var row = new LinkedHashMap<String, Object>();
      row.put("id", UUID.randomUUID().toString());
      row.put("userId", userId);
      row.put("name", name);
      row.put("type", type);
      row.put("createdAt", Instant.now().toString());
      store.create("projects", row);
      return row;
    }

    public static Map<String, Object> createWorkspace(
        Database.Store store, String ownerId, String name, String slug) throws SQLException {
      String id = UUID.randomUUID().toString();
      String now = Instant.now().toString();
      var ws = new LinkedHashMap<String, Object>();
      ws.put("id", id);
      ws.put("ownerId", ownerId);
      ws.put("name", name);
      ws.put("slug", slug);
      ws.put("createdAt", now);
      store.create("workspaces", ws);
      store.create(
          "workspace_members",
          Map.of(
              "id", UUID.randomUUID().toString(),
              "workspaceId", id,
              "userId", ownerId,
              "role", "owner",
              "createdAt", now));
      return ws;
    }
  }
}
