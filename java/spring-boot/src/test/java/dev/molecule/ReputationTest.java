package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import java.net.*;
import java.net.http.*;
import java.util.*;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.web.context.WebServerApplicationContext;

class ReputationTest {
  private final ObjectMapper json = new ObjectMapper();

  private JsonNode read(String url) throws Exception {
    try (var client = HttpClient.newHttpClient()) {
      var response =
          client.send(
              HttpRequest.newBuilder(URI.create(url)).GET().build(),
              HttpResponse.BodyHandlers.ofString());
      assertEquals(200, response.statusCode());
      return json.readTree(response.body());
    }
  }

  private void compare(JsonNode expected, JsonNode actual, String time, boolean id) {
    assertEquals(expected.size(), actual.size());
    for (var entry : expected.properties()) {
      var name = entry.getKey();
      if (name.equals(time)) {
        java.time.Instant.parse(entry.getValue().asText());
        java.time.Instant.parse(actual.get(name).asText());
      } else if (id && name.equals("id")) {
        UUID.fromString(entry.getValue().asText());
        UUID.fromString(actual.get(name).asText());
      } else assertEquals(entry.getValue(), actual.get(name), name);
    }
  }

  @org.junit.jupiter.api.io.TempDir java.nio.file.Path temp;

  @Test
  void sqliteReputation() throws Exception {
    try (var ctx =
        SpringApplication.run(
            BootTest.App.class,
            "--server.address=127.0.0.1",
            "--server.port=0",
            "--molecule.reputation=true",
            "--molecule.database=sqlite",
            "--SQLITE_PATH=" + temp.resolve("rep.db"))) {
      var api = ctx.getBean(Reputation.class);
      var port = ((WebServerApplicationContext) ctx).getWebServer().getPort();
      assertEquals(0, Reputation.computeLevel(0));
      assertEquals(1, Reputation.computeLevel(100));
      assertEquals(2, Reputation.computeLevel(500));
      String id = "u-" + UUID.randomUUID();
      String path = "http://127.0.0.1:" + port + "/api/users/" + id;
      assertEquals(0, read(path + "/reputation").get("score").asInt());
      assertEquals(0, read(path + "/badges").size());
      var recorded =
          api.recordEvent(
              id,
              "helpful",
              514,
              new Reputation.Source("post", json.getNodeFactory().textNode("p1")));
      assertEquals(514, recorded.score());
      assertEquals(2, recorded.level());
      assertEquals(514, read(path + "/reputation").get("score").asInt());
      var badge = api.awardBadge(id, "first");
      assertEquals(badge, api.awardBadge(id, "first"));
      api.awardBadge(id, "writer");
      assertEquals(2, read(path + "/badges").size());
      assertTrue(api.revokeBadge(id, "writer"));
      assertFalse(api.revokeBadge(id, "writer"));
      assertEquals(List.of(badge), api.listBadges(id));
      var updated = api.recordEvent(id, "correction", -20, null);
      assertEquals(494, updated.score());
      assertEquals(1, updated.level());
      assertEquals(updated, api.getScore(id));
      assertEquals(1, api.getEvents(id, 1).size());
    }
  }

  @Test
  @EnabledIfEnvironmentVariable(named = "MOLECULE_JAVA_POSTGRES", matches = "true")
  void publishedReputation() throws Exception {
    var env = new org.springframework.core.env.StandardEnvironment();
    env.getPropertySources()
        .addFirst(
            new org.springframework.core.env.MapPropertySource(
                "test", Map.of("molecule.database", "postgresql")));
    var db =
        new org.springframework.jdbc.core.JdbcTemplate(new ResourceConfiguration().database(env));
    var schema = "rep_" + UUID.randomUUID().toString().replace("-", "");
    db.execute("CREATE SCHEMA " + schema);
    try {
      var base = env.getRequiredProperty("DATABASE_URL");
      var url = base + (base.contains("?") ? "&" : "?") + "currentSchema=" + schema;
      var app = new SpringApplication(BootTest.App.class);
      app.addInitializers(
          context ->
              context
                  .getEnvironment()
                  .getPropertySources()
                  .addFirst(
                      new org.springframework.core.env.MapPropertySource(
                          "isolated", Map.of("DATABASE_URL", url))));
      try (var ctx =
          app.run(
              "--server.address=127.0.0.1",
              "--server.port=0",
              "--molecule.reputation=true",
              "--molecule.database=postgresql")) {
        var api = ctx.getBean(Reputation.class);
        var port = ((WebServerApplicationContext) ctx).getWebServer().getPort();
        var proc =
            new ProcessBuilder("node", "../reference/reputation.mjs", schema)
                .redirectError(ProcessBuilder.Redirect.INHERIT)
                .start();
        var data = json.readTree(proc.getInputStream());
        assertEquals(0, proc.waitFor());
        assertEquals(6868, data.get("levels").size());
        for (var row : data.get("levels")) {
          double score = row.get("score").asDouble();
          assertEquals(
              row.get("value").asInt(),
              row.has("thresholds")
                  ? Reputation.computeLevel(
                      score,
                      Arrays.asList(json.treeToValue(row.get("thresholds"), Integer[].class)))
                  : Reputation.computeLevel(score));
        }
        String id = data.get("user").asText();
        String path = "http://127.0.0.1:" + port + "/api/users/" + id;
        assertEquals(data.get("initial"), read(path + "/reputation"));
        assertEquals(data.get("empty"), read(path + "/badges"));
        var recorded =
            api.recordEvent(
                id, "helpful", 514, json.treeToValue(data.get("source"), Reputation.Source.class));
        compare(data.get("recorded"), json.valueToTree(recorded), "updatedAt", false);
        compare(data.get("score"), read(path + "/reputation"), "updatedAt", false);
        var events = api.getEvents(id, null);
        assertEquals(1, events.size());
        compare(data.get("events").get(0), json.valueToTree(events.getFirst()), "createdAt", true);
        var badge = api.awardBadge(id, "first");
        assertEquals(badge, api.awardBadge(id, "first"));
        api.awardBadge(id, "writer");
        var badges = read(path + "/badges");
        assertEquals(2, badges.size());
        assertEquals(data.get("badges").size(), badges.size());
        for (int i = 0; i < 2; i++)
          compare(data.get("badges").get(i), badges.get(i), "awardedAt", true);
        assertEquals(
            data.get("revoked"),
            json.valueToTree(
                List.of(api.revokeBadge(id, "writer"), api.revokeBadge(id, "writer"))));
        assertEquals(List.of(badge), api.listBadges(id));
        var updated = api.recordEvent(id, "correction", -20, null);
        assertEquals(494, updated.score());
        assertEquals(1, updated.level());
        assertEquals(updated, api.getScore(id));
        assertEquals(1, api.getEvents(id, 1).size());
      }
    } finally {
      db.execute("DROP SCHEMA " + schema + " CASCADE");
    }
  }
}
