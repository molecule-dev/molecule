package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import java.util.*;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.web.context.WebServerApplicationContext;

class PreferencesTest {
  @TempDir java.nio.file.Path temp;

  @Test
  @EnabledIfEnvironmentVariable(named = "MOLECULE_JAVA_POSTGRES", matches = "true")
  void publishedPreferences() throws Exception {
    var env = new org.springframework.core.env.StandardEnvironment();
    env.getPropertySources()
        .addFirst(
            new org.springframework.core.env.MapPropertySource(
                "test", Map.of("molecule.database", "postgresql")));
    var db =
        new org.springframework.jdbc.core.JdbcTemplate(new ResourceConfiguration().database(env));
    var schema = "prefs_" + UUID.randomUUID().toString().replace("-", "");
    db.execute("CREATE SCHEMA " + schema);
    try {
      var base = env.getRequiredProperty("DATABASE_URL");
      verify(
          "postgresql",
          base + (base.contains("?") ? "&" : "?") + "currentSchema=" + schema,
          schema);
      db.execute("TRUNCATE TABLE " + schema + ".notifications_preferences");
      verify("sqlite", null, schema);
    } finally {
      db.execute("DROP SCHEMA " + schema + " CASCADE");
    }
  }

  private void verify(String type, String url, String schema) throws Exception {
    var app = new SpringApplication(BootTest.App.class);
    if (url != null)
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
            "--SQLITE_PATH=" + temp.resolve("test.db"),
            "--molecule.notifications-preferences=true",
            "--molecule.database=" + type)) {
      var prefs = ctx.getBean(NotificationPreferences.class);
      var port = ((WebServerApplicationContext) ctx).getWebServer().getPort();
      var proc =
          new ProcessBuilder("node", "../reference/preferences.mjs", String.valueOf(port), schema)
              .redirectError(ProcessBuilder.Redirect.INHERIT)
              .start();
      var data = new com.fasterxml.jackson.databind.ObjectMapper().readTree(proc.getInputStream());
      assertEquals(0, proc.waitFor());
      assertEquals(31, data.get("total").asInt());
      assertEquals(32, data.get("checks").size());
      for (var check : data.get("checks")) {
        var channel =
            Arrays.stream(NotificationPreferences.Channel.values())
                .filter(c -> c.key().equals(check.get("channel").asText()))
                .findFirst()
                .orElseThrow();
        assertEquals(
            check.get("value").asBoolean(),
            prefs.isEnabled(check.get("id").asText(), check.get("type").asText(), channel));
      }
    }
  }
}
