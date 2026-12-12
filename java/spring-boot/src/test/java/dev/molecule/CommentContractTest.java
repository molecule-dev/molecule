package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import java.nio.file.Path;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.web.context.WebServerApplicationContext;

class CommentContractTest {
  @TempDir Path temp;

  @Test
  void publishedCommentRouter() throws Exception {
    verify("sqlite", null);
  }

  @Test
  @EnabledIfEnvironmentVariable(named = "MOLECULE_JAVA_POSTGRES", matches = "true")
  void postgresCommentRouter() throws Exception {
    var env = new org.springframework.core.env.StandardEnvironment();
    env.getPropertySources()
        .addFirst(
            new org.springframework.core.env.MapPropertySource(
                "test", java.util.Map.of("molecule.database", "postgresql")));
    var db =
        new org.springframework.jdbc.core.JdbcTemplate(new ResourceConfiguration().database(env));
    String schema = "thread_" + java.util.UUID.randomUUID().toString().replace("-", "");
    db.execute("CREATE SCHEMA " + schema);
    try {
      var base = env.getRequiredProperty("DATABASE_URL");
      verify("postgresql", base + (base.contains("?") ? "&" : "?") + "currentSchema=" + schema);
    } finally {
      db.execute("DROP SCHEMA " + schema + " CASCADE");
    }
  }

  private void verify(String type, String url) throws Exception {
    var application = new SpringApplication(BootTest.App.class);
    if (url != null)
      application.addInitializers(
          context ->
              context
                  .getEnvironment()
                  .getPropertySources()
                  .addFirst(
                      new org.springframework.core.env.MapPropertySource(
                          "isolated", java.util.Map.of("DATABASE_URL", url))));
    try (var context =
        application.run(
            "--server.address=127.0.0.1",
            "--server.port=0",
            "--SQLITE_PATH=" + temp.resolve("test.db"),
            "--molecule.comments=true",
            "--molecule.database=" + type)) {
      var port = ((WebServerApplicationContext) context).getWebServer().getPort();
      var proc =
          new ProcessBuilder("node", "../reference/comments.mjs", String.valueOf(port))
              .redirectError(ProcessBuilder.Redirect.INHERIT)
              .start();
      var output =
          new String(proc.getInputStream().readAllBytes(), java.nio.charset.StandardCharsets.UTF_8);
      assertEquals(0, proc.waitFor());
      assertEquals("32", output.strip());
      var api = context.getBean(Comments.class);
      api.registerResourceAccessPolicy(
          "article",
          access ->
              "published".equals(access.resourceId())
                  && (!"moderate".equals(access.action())
                      || "moderator".equals(access.viewerId())));
      assertFalse(api.canAccessCommentResource("other", "published", "read", null));
      var guest = new Comments.Input("  body  ", null, "  Writer  ");
      assertThrows(Comments.Denied.class, () -> api.createComment("article", "draft", null, guest));
      var created = api.createNumberedComment("article", "published", null, guest);
      assertEquals("Writer", created.get("authorName"));
      var id = (String) created.get("id");
      var number = (Integer) created.get("number");
      assertEquals(number, api.numberComment(id));
      assertEquals(created, api.getCommentByNumber(number).orElseThrow());
      assertEquals(java.util.Map.of(id, number), api.commentNumbers(java.util.List.of(id)));
      assertFalse(api.deleteComment(id, "other"));
      assertTrue(api.deleteComment(id, "moderator"));
      assertTrue(api.getCommentByNumber(number).isEmpty());
      api.unregisterResourceAccessPolicy("article");
      assertFalse(api.hasResourceAccessPolicies());
    }
  }
}
