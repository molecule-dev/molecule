package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import io.minio.*;
import java.io.*;
import java.nio.file.*;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.*;
import org.junit.jupiter.api.*;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.junit.jupiter.api.io.TempDir;

class UploadStoreTest {
  @TempDir Path temp;

  private static void exchange(String kind, String store, Uploads.Provider provider)
      throws Exception {
    byte[] bytes = new byte[5 * 1024 * 1024 + 777];
    Arrays.fill(bytes, (byte) 0xa7);
    var failure = new AtomicReference<Exception>();
    provider.ping();
    var rejected =
        provider.upload(
            "asset",
            new ByteArrayInputStream(bytes),
            new BodyParser.UploadPartInfo("Résumé.txt", "binary", "text/html"),
            failure::set);
    assertFalse(rejected.uploaded());
    assertTrue(provider.getFile(rejected.id()).isEmpty());
    var refusal = assertInstanceOf(Uploads.UploadRefusedError.class, failure.getAndSet(null));
    assertEquals(415, refusal.status);
    var written =
        provider.upload(
            "asset",
            new ByteArrayInputStream(bytes),
            new BodyParser.UploadPartInfo("Résumé.txt", "binary", "text/plain"),
            failure::set);
    written.uploadPromise().toCompletableFuture().get(30, TimeUnit.SECONDS);
    assertNull(failure.get());
    assertTrue(written.uploaded());
    assertEquals(bytes.length, written.size());
    for (var other :
        List.of(
            "../file",
            ".gitignore",
            written.id().toUpperCase(Locale.ROOT),
            written.id() + "/",
            "other/" + written.id(),
            "")) {
      assertTrue(provider.getFile(other).isEmpty());
      provider.deleteFile(other);
    }
    var proc =
        new ProcessBuilder("node", "../reference/upload-store.mjs", kind, store, written.id())
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var output = proc.getInputStream().readAllBytes();
    assertEquals(0, proc.waitFor());
    var result = new ObjectMapper().readTree(output);
    assertEquals(written.fieldname(), result.get("fieldname").asText());
    assertEquals(written.filename(), result.get("filename").asText());
    assertEquals(written.encoding(), result.get("encoding").asText());
    assertEquals(written.mimetype(), result.get("mimetype").asText());
    assertEquals(written.size(), result.get("size").asLong());
    assertEquals(written.uploaded(), result.get("uploaded").asBoolean());
    assertEquals(refusal.errorKey, result.get("refused").asText());
    assertTrue(provider.getFile(written.id()).isEmpty());
    var id = result.get("id").asText();
    try (var input = provider.getFile(id).orElseThrow()) {
      assertArrayEquals(bytes, input.readAllBytes());
    }
    provider.deleteFile(id);
    assertTrue(provider.getFile(id).isEmpty());
  }

  @Test
  void filesystem() throws Exception {
    Path path = temp.resolve("uploads");
    var storage = new FileUploads(path);
    exchange("filesystem", path.toString(), storage);
    assertEquals("*\n", Files.readString(path.resolve(".gitignore")));
    var link =
        Files.createSymbolicLink(
            path.resolve(UUID.randomUUID().toString()), path.resolve(".gitignore"));
    var id = link.getFileName().toString();
    assertTrue(storage.getFile(id).isEmpty());
    storage.deleteFile(id);
    assertTrue(Files.isSymbolicLink(link));
    try (var writer = new PipedOutputStream();
        var input = new PipedInputStream(writer)) {
      var file =
          storage.upload(
              "f",
              input,
              new BodyParser.UploadPartInfo("file", "binary", "text/plain"),
              e -> fail(e));
      storage.abortUpload(file);
      assertInstanceOf(
          Uploads.UploadAbortedError.class,
          assertThrows(
                  ExecutionException.class,
                  () -> file.uploadPromise().toCompletableFuture().get(5, TimeUnit.SECONDS))
              .getCause());
      assertFalse(file.uploaded());
    }
  }

  @Test
  @EnabledIfEnvironmentVariable(named = "MOLECULE_JAVA_SERVICES", matches = "true")
  void minio() throws Exception {
    String bucket = "java-" + UUID.randomUUID();
    var client =
        MinioClient.builder()
            .endpoint(System.getenv("DEPLOY_TARGET_S3_ENDPOINT"))
            .credentials(
                System.getenv("DEPLOY_TARGET_S3_ACCESS_KEY_ID"),
                System.getenv("DEPLOY_TARGET_S3_SECRET_ACCESS_KEY"))
            .build();
    client.makeBucket(MakeBucketArgs.builder().bucket(bucket).build());
    try {
      exchange("s3", bucket, new S3Uploads(client, bucket, "assets/"));
    } finally {
      for (var item :
          client.listObjects(ListObjectsArgs.builder().bucket(bucket).recursive(true).build()))
        client.removeObject(
            RemoveObjectArgs.builder().bucket(bucket).object(item.get().objectName()).build());
      client.removeBucket(RemoveBucketArgs.builder().bucket(bucket).build());
    }
  }
}
