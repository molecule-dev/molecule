package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import java.util.*;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.web.context.WebServerApplicationContext;

class SocialTest {
  @TempDir java.nio.file.Path temp;

  @Test
  void sqliteRoutes() throws Exception {
    verify("sqlite", null);
  }

  @Test
  @EnabledIfEnvironmentVariable(named = "MOLECULE_JAVA_POSTGRES", matches = "true")
  void postgresRoutes() throws Exception {
    var env = new org.springframework.core.env.StandardEnvironment();
    env.getPropertySources()
        .addFirst(
            new org.springframework.core.env.MapPropertySource(
                "test", Map.of("molecule.database", "postgresql")));
    var db =
        new org.springframework.jdbc.core.JdbcTemplate(new ResourceConfiguration().database(env));
    var schema = "social_" + UUID.randomUUID().toString().replace("-", "");
    db.execute("CREATE SCHEMA " + schema);
    try {
      var base = env.getRequiredProperty("DATABASE_URL");
      verify("postgresql", base + (base.contains("?") ? "&" : "?") + "currentSchema=" + schema);
    } finally {
      db.execute("DROP SCHEMA " + schema + " CASCADE");
    }
  }

  private void verify(String type, String url) throws Exception {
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
            "--molecule.journal=true",
            "--molecule.encryption=aes",
            "--ENCRYPTION_KEY="
                + java.util.UUID.randomUUID().toString().replace("-", "")
                + java.util.UUID.randomUUID().toString().replace("-", ""),
            "--molecule.tasks=true",
            "--molecule.addresses=true",
            "--molecule.reactions=true",
            "--molecule.follows=true",
            "--molecule.bookmarks=true",
            "--molecule.database=" + type)) {
      var reactions = ctx.getBean(Reactions.class);
      var db = new Database(ctx.getBean(BondRegistry.class));
      reactions.registerReactionResourceAccessPolicy(
          "post",
          access -> {
            if (access.action().equals("create") && db.getActiveTransaction().isEmpty())
              throw new IllegalStateException("missing reaction transaction");
            return !access.resourceId().equals("private");
          });
      var port = ((WebServerApplicationContext) ctx).getWebServer().getPort();
      var proc =
          new ProcessBuilder("node", "../reference/social.mjs", String.valueOf(port))
              .redirectError(ProcessBuilder.Redirect.INHERIT)
              .start();
      var output =
          new String(proc.getInputStream().readAllBytes(), java.nio.charset.StandardCharsets.UTF_8);
      assertEquals(0, proc.waitFor());
      assertEquals("112", output.strip());
      compareAddresses(ctx.getBean(Addresses.class), db, port);
      var follows = ctx.getBean(Follows.class);
      assertEquals(1, follows.getFollowerCount("post", "42"));
      assertEquals(1, follows.getFollowerCount("post", "43"));
      assertFalse(follows.isFollowing(null, "post", "42"));
      follows.follow("test", "author", "42");
      follows.follow("test", "author", "43");
      assertEquals(2, follows.getFollowingCount("test"));
      assertEquals(
          Set.of("42", "43"),
          follows.getFollowedIds("test", "author", List.of("42", "42", "43", "44")));
      assertTrue(follows.getFollowedIds(null, "author", List.of("42")).isEmpty());
      assertTrue(follows.getFollowedIds("test", "author", List.of()).isEmpty());

      assertEquals(Map.of("like", 1, "star", 1), reactions.getReactionCounts("post", "42"));
      var denial =
          assertThrows(
              Reactions.Denied.class,
              () -> reactions.addReaction("other", "private", "me", "like"));
      assertEquals(404, denial.statusCode());
      assertEquals("resource.error.notFound", denial.errorKey());
      assertEquals("Resource not accessible for reactions: other/private", denial.getMessage());
      assertEquals("private", denial.resourceId());
      assertEquals("other", denial.resourceType());
      reactions.registerReactionResourceAccessPolicy("*", access -> access.viewerId() != null);
      assertTrue(reactions.canAccessReactionResource("other", "private", "read", "me"));
      assertFalse(reactions.canAccessReactionResource("other", "private", "read", null));
      reactions.unregisterReactionResourceAccessPolicy("*");
      assertFalse(reactions.canAccessReactionResource("other", "private", "read", "me"));
      reactions.clearReactionResourceAccessPolicies();
      assertTrue(reactions.canAccessReactionResource("other", "private", "read", null));
      var saved = reactions.addReaction("other", "private", "me", "like");
      assertEquals(List.of(saved), reactions.getUserReactions("other", "private", "me"));
    }
  }

  private static void compareAddresses(Addresses addresses, Database db, int port)
      throws Exception {
    var p =
        new ProcessBuilder("node", "../reference/address.mjs", String.valueOf(port))
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var receipt = new com.fasterxml.jackson.databind.ObjectMapper().readTree(p.getInputStream());
    assertEquals(0, p.waitFor());
    assertEquals(50, receipt.required("tasks").intValue());
    assertEquals(43, receipt.required("total").intValue());
    var user = receipt.required("user").textValue();
    assertEquals(37, receipt.required("journal").intValue());
    var rows =
        db.findMany(
            "journal_entries",
            new Database.Options(
                java.util.List.of(new Database.Where("user_id", "=", user)),
                null,
                null,
                null,
                null));
    assertEquals(3, rows.size());
    for (var row : rows) {
      assertNull(row.get("body"));
      assertNotNull(row.get("body_encrypted"));
    }
    assertEquals(2, addresses.countAddresses(user));
    assertEquals(
        "home", addresses.getDefaultAddress(user, Addresses.Kind.billing).orElseThrow().label());
    assertTrue(addresses.getDefaultAddress(user, Addresses.Kind.shipping).isEmpty());
  }
}
