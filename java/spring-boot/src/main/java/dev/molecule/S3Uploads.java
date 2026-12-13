package dev.molecule;

import io.minio.*;
import io.minio.errors.ErrorResponseException;
import io.minio.messages.RetentionMode;
import io.minio.messages.VersioningConfiguration;
import java.io.*;
import java.time.Instant;
import java.util.*;
import java.util.function.Function;

public final class S3Uploads extends StreamingUploads implements AutoCloseable {
  public record FileHead(long bytes, String etag, Instant lastModified) {}

  public record ObjectLockInfo(boolean enabled, String mode, Integer days, Integer years) {}

  public record BucketProtection(String versioning, ObjectLockInfo objectLock, String checkedAt) {}

  public record ProtectionCheck(boolean ok, List<String> reasons) {}

  public record Config(
      String bucket,
      String region,
      String endpoint,
      boolean forcePathStyle,
      long connectionTimeoutMs,
      long socketTimeoutMs,
      int maxAttempts,
      String keyPrefix) {}

  private final MinioClient client;
  private final String bucket, prefix;

  public S3Uploads(MinioClient client, String bucket, String prefix) {
    this.client = client;
    this.bucket = bucket;
    this.prefix = prefix == null ? "" : prefix;
    if (this.prefix.getBytes(java.nio.charset.StandardCharsets.UTF_8).length > 988)
      throw new IllegalArgumentException("Invalid S3 key prefix");
  }

  public static Config configFromEnv(Function<String, String> env) {
    String bucket = firstNonEmpty(env.apply("AWS_S3_BUCKET"), env.apply("BUCKET_NAME"), "");
    String endpoint =
        firstNonEmpty(env.apply("AWS_S3_ENDPOINT"), env.apply("AWS_ENDPOINT_URL_S3"), null);
    String region = firstNonEmpty(env.apply("AWS_S3_REGION"), env.apply("AWS_REGION"), "us-east-1");
    boolean forcePathStyle = "true".equals(env.apply("AWS_S3_FORCE_PATH_STYLE"));
    long connMs = parsePositiveMs(env.apply("AWS_S3_CONNECTION_TIMEOUT_MS"), 10_000L);
    long sockMs = parsePositiveMs(env.apply("AWS_S3_SOCKET_TIMEOUT_MS"), 60_000L);
    String keyPrefix = firstNonEmpty(env.apply("AWS_S3_KEY_PREFIX"), "", "");
    return new Config(bucket, region, endpoint, forcePathStyle, connMs, sockMs, 3, keyPrefix);
  }

  private static String firstNonEmpty(String a, String b, String fallback) {
    if (a != null && !a.isEmpty()) return a;
    if (b != null && !b.isEmpty()) return b;
    return fallback;
  }

  private static long parsePositiveMs(String raw, long fallback) {
    if (raw == null || raw.isBlank()) return fallback;
    try {
      long v = Long.parseLong(raw.trim());
      return v > 0 ? v : fallback;
    } catch (NumberFormatException ignored) {
      return fallback;
    }
  }

  public static ProtectionCheck bucketProtectionMeets(
      BucketProtection protection, String wantMode, int minDays) {
    var reasons = new ArrayList<String>();
    if (!"Enabled".equals(protection.versioning())) {
      reasons.add("versioning is " + protection.versioning() + ", not Enabled");
    }
    var lock = protection.objectLock();
    if (lock == null || !lock.enabled()) {
      reasons.add("object lock is not enabled on the bucket");
    } else {
      if (lock.mode() == null || lock.mode().isEmpty()) {
        reasons.add("the bucket has no default retention rule");
      } else if ("COMPLIANCE".equals(wantMode) && !"COMPLIANCE".equals(lock.mode())) {
        reasons.add("default retention mode is " + lock.mode() + ", COMPLIANCE is required");
      }
      int days =
          (lock.days() == null ? 0 : lock.days()) + (lock.years() == null ? 0 : lock.years()) * 365;
      if (lock.mode() != null && !lock.mode().isEmpty() && days < minDays) {
        reasons.add(
            "default retention is " + days + " days, at least " + minDays + " are required");
      }
    }
    return new ProtectionCheck(reasons.isEmpty(), List.copyOf(reasons));
  }

  public MinioClient client() {
    return client;
  }

  public String bucket() {
    return bucket;
  }

  @Override
  protected String newId() {
    return prefix + super.newId();
  }

  public boolean valid(String id) {
    return id != null
        && id.startsWith(prefix)
        && id.substring(prefix.length())
            .matches("[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}");
  }

  @Override
  public void ping() throws IOException {
    try {
      if (!client.bucketExists(BucketExistsArgs.builder().bucket(bucket).build()))
        throw new IOException("Bucket unavailable");
    } catch (Exception e) {
      throw new IOException("S3 health check failed", e);
    }
  }

  @Override
  protected void write(String id, InputStream source, String mime) throws IOException {
    try {
      client.putObject(
          PutObjectArgs.builder()
              .bucket(bucket)
              .object(id)
              .contentType(mime)
              .headers(Map.of("Content-Disposition", "attachment"))
              .stream(source, -1, 5L * 1024 * 1024)
              .build());
    } catch (Exception e) {
      throw new IOException("S3 write failed", e);
    }
  }

  @Override
  public Optional<InputStream> getFile(String id) throws IOException {
    if (!valid(id)) return Optional.empty();
    try {
      return Optional.of(
          client.getObject(GetObjectArgs.builder().bucket(bucket).object(id).build()));
    } catch (Exception e) {
      if (e instanceof ErrorResponseException ex && "NoSuchKey".equals(ex.errorResponse().code()))
        return Optional.empty();
      throw new IOException("S3 read failed", e);
    }
  }

  public Optional<FileHead> headFile(String id) throws IOException {
    if (!valid(id)) return Optional.empty();
    try {
      var stat = client.statObject(StatObjectArgs.builder().bucket(bucket).object(id).build());
      return Optional.of(
          new FileHead(
              stat.size(),
              stat.etag(),
              stat.lastModified() == null ? null : stat.lastModified().toInstant()));
    } catch (Exception e) {
      if (e instanceof ErrorResponseException ex
          && ("NoSuchKey".equals(ex.errorResponse().code()) || ex.response().code() == 404))
        return Optional.empty();
      throw new IOException("S3 head failed", e);
    }
  }

  public BucketProtection describeBucketProtection() throws IOException {
    try {
      var ver =
          client.getBucketVersioning(GetBucketVersioningArgs.builder().bucket(bucket).build());
      String versioning =
          ver == null || ver.status() == null || ver.status() == VersioningConfiguration.Status.OFF
              ? "off"
              : ver.status() == VersioningConfiguration.Status.ENABLED ? "Enabled" : "Suspended";
      ObjectLockInfo lockInfo;
      try {
        var lock =
            client.getObjectLockConfiguration(
                GetObjectLockConfigurationArgs.builder().bucket(bucket).build());
        if (lock == null) {
          lockInfo = new ObjectLockInfo(false, null, null, null);
        } else {
          RetentionMode mode = lock.mode();
          var dur = lock.duration();
          Integer days =
              dur instanceof io.minio.messages.RetentionDurationDays ? dur.duration() : null;
          Integer years =
              dur instanceof io.minio.messages.RetentionDurationYears ? dur.duration() : null;
          lockInfo = new ObjectLockInfo(true, mode == null ? null : mode.name(), days, years);
        }
      } catch (ErrorResponseException ex) {
        String code = ex.errorResponse() == null ? "" : ex.errorResponse().code();
        if ("ObjectLockConfigurationNotFoundError".equals(code) || ex.response().code() == 404) {
          lockInfo = new ObjectLockInfo(false, null, null, null);
        } else {
          throw ex;
        }
      }
      return new BucketProtection(versioning, lockInfo, Instant.now().toString());
    } catch (Exception e) {
      throw new IOException("S3 bucket protection check failed", e);
    }
  }

  @Override
  public void deleteFile(String id) {
    if (!valid(id)) return;
    try {
      client.removeObject(RemoveObjectArgs.builder().bucket(bucket).object(id).build());
    } catch (Exception e) {
      throw new IllegalStateException("S3 delete failed", e);
    }
  }

  @Override
  public void close() {
    // MinioClient uses OkHttp pools managed by the JVM; explicit close marker for lifecycle hooks.
  }
}
