package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.*;
import dev.molecule.NotificationCenter.*;
import dev.molecule.NotificationCenter.NotificationPreferences;
import java.util.*;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class DatabaseNotificationsTest {
  @TempDir java.nio.file.Path temp;
  private static final ObjectMapper JSON =
      new ObjectMapper().setSerializationInclusion(JsonInclude.Include.NON_NULL);

  private static void compare(JsonNode expected, PaginatedResult<Notification> page) {
    assertEquals(expected.get("total").asDouble(), page.total());
    assertEquals(expected.get("offset").asDouble(), page.offset());
    assertEquals(expected.get("limit").asDouble(), page.limit());
    var items = expected.get("items");
    assertEquals(items.size(), page.items().size());
    for (int i = 0; i < items.size(); i++) {
      var r = items.get(i);
      var n = page.items().get(i);
      assertEquals(r.get("id").asText(), n.id());
      assertEquals(r.get("userId").asText(), n.userId());
      assertEquals(r.get("type").asText(), n.type());
      assertEquals(r.get("title").asText(), n.title());
      assertEquals(r.get("body").asText(), n.body());
      assertEquals(r.get("read").asBoolean(), n.read());
      assertEquals(r.get("createdAt").asText(), JsonOutput.iso(n.createdAt()));
      assertEquals(r.has("data") ? r.get("data") : JSON.nullNode(), JSON.valueToTree(n.data()));
    }
  }

  @Test
  void sharedNotifications() throws Exception {
    var env = new org.springframework.core.env.StandardEnvironment();
    var db = temp.resolve("center.db").toString();
    env.getPropertySources()
        .addFirst(
            new org.springframework.core.env.MapPropertySource(
                "test", Map.of("molecule.database", "sqlite", "SQLITE_PATH", db)));
    var source = new ResourceConfiguration().database(env);
    var api = new NotificationCenter(new BondRegistry());
    api.setProvider(new ProviderConfiguration().databaseNotifications(source));
    var entry =
        new BulkNotification(
            "java",
            new CreateNotification("mention", "hi", "x", Map.of("emoji", "π"), List.of("email")));
    var patch = new NotificationPreferences(null, false, true, Map.of("mention", true));
    api.setPreferences("java", patch);
    assertTrue(api.sendBulk(List.of()).isEmpty());
    var invalid =
        new BulkNotification("java", new CreateNotification("bad", null, "x", null, null));
    assertThrows(IllegalStateException.class, () -> api.sendBulk(List.of(entry, invalid)));
    assertEquals(0d, api.getUnreadCount("java"));
    assertEquals(2, api.sendBulk(List.of(entry, entry)).size());
    var p =
        new ProcessBuilder("node", "../reference/notifications-db.mjs", db)
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var data = JSON.readTree(p.getInputStream());
    assertEquals(0, p.waitFor());
    assertEquals(data.get("initial"), JSON.valueToTree(api.getPreferences("java")));
    compare(data.get("seed"), api.getAll("java", null));
    assertEquals(120, data.get("cases").size());
    for (var test : data.get("cases")) {
      var user = test.get("user").asText();
      var id = test.get("id").asText();
      assertEquals(test.get("before"), JSON.valueToTree(api.getPreferences(user)));
      api.setPreferences(user, JSON.treeToValue(test.get("patch"), NotificationPreferences.class));
      assertEquals(test.get("after"), JSON.valueToTree(api.getPreferences(user)));
      assertEquals(test.get("marked").asBoolean(), api.markRead(user, id));
      if (test.has("deleted"))
        assertEquals(test.get("deleted").asBoolean(), api.deleteNotification(user, id));
      if (test.get("all").asBoolean()) api.markAllRead(user);
      assertEquals(test.get("unread").asDouble(), api.getUnreadCount(user));
      compare(
          test.get("page"),
          api.getAll(user, JSON.treeToValue(test.get("opts"), NotificationQuery.class)));
    }
  }
}
