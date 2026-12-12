package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import dev.molecule.Streaks.*;
import java.time.*;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.web.context.WebServerApplicationContext;

class StreakTest {
  @TempDir java.nio.file.Path temp;
  private final ObjectMapper json = new ObjectMapper();

  @Test
  void publishedStreaks() throws Exception {
    var app = new SpringApplication(BootTest.App.class);
    try (var ctx =
        app.run(
            "--server.address=127.0.0.1",
            "--server.port=0",
            "--SQLITE_PATH=" + temp.resolve("test.db"),
            "--molecule.streak=true",
            "--molecule.database=sqlite")) {
      var api = ctx.getBean(Streaks.class);
      var port = ((WebServerApplicationContext) ctx).getWebServer().getPort();
      assertFalse(api.clearStreakConfigResolver());
      var context = new Context("weekly", "user");
      assertEquals(new Streaks.Config("weekly", null, null), api.resolveStreakConfig(context));
      api.setStreakConfigResolver(
          input -> {
            throw new IllegalStateException();
          });
      assertEquals(new Streaks.Config("weekly", null, null), api.resolveStreakConfig(context));
      assertTrue(api.clearStreakConfigResolver());
      api.setStreakConfigResolver(input -> new Streaks.Config("ignored", null, 2));
      assertTrue(api.getStreakConfigResolver().isPresent());
      assertEquals(new Streaks.Config("weekly", null, 2), api.resolveStreakConfig(context));
      var proc =
          new ProcessBuilder("node", "../reference/streak.mjs", String.valueOf(port))
              .redirectError(ProcessBuilder.Redirect.INHERIT)
              .start();
      var data = json.readTree(proc.getInputStream());
      assertEquals(0, proc.waitFor());
      assertEquals(16, data.get("total").asInt());
      assertEquals(1200, data.get("cases").size());
      for (var row : data.get("cases")) {
        var config = json.treeToValue(row.get("config"), Streaks.Config.class);
        var previous = json.treeToValue(row.get("previous"), State.class);
        var when = Instant.parse(row.get("when").asText());
        var update = Streaks.computeStreakUpdate(previous, config, when);
        assertEquals(row.get("result"), json.valueToTree(update));
        assertEquals(
            row.get("freeze"),
            json.valueToTree(Streaks.consumeFreezeUpdate(update.state(), config)));
        assertEquals(
            row.get("stale").asBoolean(),
            Streaks.isStale(update.state(), config, Instant.parse(row.get("check").asText())));
      }
      var config = json.treeToValue(data.get("config"), Streaks.Config.class);
      var user = data.get("user").asText();
      assertEquals(11, data.get("persisted").size());
      for (var row : data.get("persisted")) {
        var when = Instant.parse(row.get("when").asText());
        assertEquals(row.get("state"), json.valueToTree(api.recordActivity(user, config, when)));
        assertEquals(row.get("freeze"), json.valueToTree(api.consumeFreeze(user, config)));
        assertEquals(row.get("read"), json.valueToTree(api.getStreak(user, "study")));
        int hour =
            (int) Duration.between(Instant.parse("2024-02-29T01:00:00.001Z"), when).toHours();
        assertEquals(
            row.get("audit").asBoolean(),
            api.auditStreak(user, config, when.plus(Duration.ofHours(hour == 12 ? 3 : 1))));
        assertEquals(row.get("after"), json.valueToTree(api.getStreak(user, "study")));
      }
    }
  }
}
