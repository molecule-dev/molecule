package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import io.minio.*;
import java.io.ByteArrayInputStream;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.sql.DriverManager;
import java.util.*;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.springframework.mail.SimpleMailMessage;
import org.springframework.mail.javamail.JavaMailSenderImpl;

@EnabledIfEnvironmentVariable(named = "MOLECULE_JAVA_SERVICES", matches = "true")
class BackingServicesTest {
  private static String env(String name) {
    return Objects.requireNonNull(System.getenv(name), name);
  }

  private static String fixture() {
    return "java-" + UUID.randomUUID();
  }

  @Test
  void mysql() throws Exception {
    var url = URI.create(env("MYSQL_URL"));
    var credentials = url.getUserInfo().split(":", 2);
    try (var db =
            DriverManager.getConnection(
                "jdbc:mysql://"
                    + url.getHost()
                    + ":"
                    + url.getPort()
                    + url.getPath()
                    + "?allowPublicKeyRetrieval=true",
                credentials[0],
                credentials[1]);
        var statement = db.createStatement()) {
      assertTrue(db.getMetaData().getDatabaseProductVersion().startsWith("8.4."));
      statement.execute(
          "CREATE TEMPORARY TABLE java_contract (id INT PRIMARY KEY, title VARCHAR(255))");
      var value = fixture();
      try (var insert = db.prepareStatement("INSERT INTO java_contract VALUES (?,?)")) {
        insert.setInt(1, 1);
        insert.setString(2, value);
        assertEquals(1, insert.executeUpdate());
      }
      try (var results = statement.executeQuery("SELECT title FROM java_contract WHERE id=1")) {
        assertTrue(results.next());
        assertEquals(value, results.getString(1));
      }
    }
  }

  @Test
  void typesense() throws Exception {
    search(
        SearchBonds.typesense(
            URI.create(
                env("TYPESENSE_PROTOCOL")
                    + "://"
                    + env("TYPESENSE_HOST")
                    + ":"
                    + env("TYPESENSE_PORT")),
            env("TYPESENSE_API_KEY")));
  }

  @Test
  void meili() throws Exception {
    search(SearchBonds.meili(URI.create(env("MEILISEARCH_URL")), env("MEILISEARCH_API_KEY")));
  }

  private void search(Search index) throws Exception {
    var name = fixture();
    var fields = List.of("title");
    index.createIndex(name, fields);
    try {
      index.index(name, "one", Map.of("title", "Molecule backend"));
      index.index(name, "two", Map.of("title", "Garden design"));
      var matches = index.search(name, "Molecule", fields);
      assertEquals(1, matches.size());
      assertEquals("one", matches.getFirst().required("id").asText());
      assertEquals(2, index.search(name, "  ", fields).size());
      index.delete(name, "one");
      assertTrue(index.search(name, "Molecule", fields).isEmpty());
    } finally {
      index.deleteIndex(name);
    }
  }

  @Test
  void vectorSearch() throws Exception {
    var store = new Chroma(URI.create(env("CHROMA_URL")), "default_tenant", "default_database");
    var name = fixture();
    var id = store.create(name);
    try {
      store.upsert(id, "first", List.of(1.0, 0.0));
      store.upsert(id, "second", List.of(0.0, 1.0));
      assertEquals(List.of("second", "first"), store.nearest(id, List.of(0.1, 0.9), 2));
    } finally {
      store.deleteCollection(name);
    }
  }

  @Test
  void objectRoundTrip() throws Exception {
    var bucket = fixture();
    var object = "asset";
    var bytes = "round trip 東京".getBytes(StandardCharsets.UTF_8);
    var client =
        MinioClient.builder()
            .endpoint(env("DEPLOY_TARGET_S3_ENDPOINT"))
            .credentials(
                env("DEPLOY_TARGET_S3_ACCESS_KEY_ID"), env("DEPLOY_TARGET_S3_SECRET_ACCESS_KEY"))
            .build();
    try {
      client.makeBucket(MakeBucketArgs.builder().bucket(bucket).build());
      try {
        client.putObject(
            PutObjectArgs.builder().bucket(bucket).object(object).stream(
                    new ByteArrayInputStream(bytes), bytes.length, -1)
                .build());
        try (var input =
            client.getObject(GetObjectArgs.builder().bucket(bucket).object(object).build())) {
          assertArrayEquals(bytes, input.readAllBytes());
        }
      } finally {
        client.removeObject(RemoveObjectArgs.builder().bucket(bucket).object(object).build());
        client.removeBucket(RemoveBucketArgs.builder().bucket(bucket).build());
      }
    } finally {
      client.close();
    }
  }

  @Test
  void mailpit() throws Exception {
    var sender = new JavaMailSenderImpl();
    sender.setHost("127.0.0.1");
    sender.setPort(Integer.parseInt(System.getenv().getOrDefault("MAILPIT_SMTP_PORT", "1025")));
    var message = new SimpleMailMessage();
    var subject = fixture();
    message.setSubject(subject);
    message.setFrom("sender@example.test");
    message.setTo("receiver@example.test");
    message.setText(subject);
    sender.send(message);
    var inbox =
        new JsonService(
            URI.create(
                "http://127.0.0.1:" + System.getenv().getOrDefault("MAILPIT_HTTP_PORT", "8025")),
            Map.of());
    var messages = inbox.request("GET", "api/v1/messages", null).required("messages");
    var item =
        messages
            .valueStream()
            .filter(m -> subject.equals(m.path("Subject").asText()))
            .findFirst()
            .orElseThrow();
    var path = "api/v1/message/" + JsonService.segment(item.required("ID").asText());
    assertEquals(subject, inbox.request("GET", path, null).required("Text").asText().strip());
  }
}
