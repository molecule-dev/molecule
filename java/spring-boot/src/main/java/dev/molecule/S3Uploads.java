package dev.molecule;

import io.minio.*;
import io.minio.errors.ErrorResponseException;
import java.io.*;
import java.util.*;

public final class S3Uploads extends StreamingUploads {
  private final MinioClient client;
  private final String bucket, prefix;

  public S3Uploads(MinioClient client, String bucket, String prefix) {
    this.client = client;
    this.bucket = bucket;
    this.prefix = prefix;
    if (prefix.getBytes(java.nio.charset.StandardCharsets.UTF_8).length > 988)
      throw new IllegalArgumentException("Invalid S3 key prefix");
  }

  @Override
  protected String newId() {
    return prefix + super.newId();
  }

  private boolean valid(String id) {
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
          PutObjectArgs.builder().bucket(bucket).object(id).contentType(mime).stream(
                  source, -1, 5L * 1024 * 1024)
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

  @Override
  public void deleteFile(String id) {
    if (!valid(id)) return;
    try {
      client.removeObject(RemoveObjectArgs.builder().bucket(bucket).object(id).build());
    } catch (Exception e) {
      throw new IllegalStateException("S3 delete failed", e);
    }
  }
}
