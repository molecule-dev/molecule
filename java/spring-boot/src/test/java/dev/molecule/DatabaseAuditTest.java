package dev.molecule;

import static java.nio.charset.StandardCharsets.UTF_8;
import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import dev.molecule.Audit.*;
import java.time.Instant;
import java.util.*;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class DatabaseAuditTest {
  @TempDir java.nio.file.Path temp;

  private static Instant instant(JsonNode node, String key) {
    return node.has(key) ? Instant.parse(node.get(key).asText()) : null;
  }

  private static Integer number(JsonNode node, String key) {
    return node.has(key) ? node.get(key).asInt() : null;
  }

  @Test
  void sharedDatabase() throws Exception {
    var json = new ObjectMapper();
    var env = new org.springframework.core.env.StandardEnvironment();
    var db = temp.resolve("audit.db").toString();
    env.getPropertySources()
        .addFirst(
            new org.springframework.core.env.MapPropertySource(
                "test",
                Map.of(
                    "molecule.database",
                    "sqlite",
                    "SQLITE_PATH",
                    db,
                    "AUDIT_TABLE_NAME",
                    "audit_fixture")));
    var source = new ResourceConfiguration().database(env);
    var provider = new ProviderConfiguration().databaseAudit(source, env);
    assertThrows(
        IllegalArgumentException.class,
        () -> new DatabaseAudit(new JdbcDatabase(source), "a;DROP TABLE audit_log"));
    var audit = new Audit(new BondRegistry());
    audit.setProvider(provider);
    assertEquals(0, audit.query(Query.ALL).total());
    for (int i = 0; i < 12; i++)
      audit.log(new Entry("user1", "add", "é🍒", "3", Map.of("value", "row-" + i), null, "Java"));
    var p =
        new ProcessBuilder("node", "../reference/database-audit.mjs", db)
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var data = json.readTree(p.getInputStream());
    assertEquals(0, p.waitFor());
    var all = audit.query(new Query(null, null, null, null, null, null, 1, 100));
    assertEquals(72, all.total());
    assertEquals(data.get("all"), json.valueToTree(all.data()));
    assertEquals(96, data.get("cases").size());
    for (var row : data.get("cases")) {
      var o = row.get("opts");
      var q =
          new Query(
              o.path("actor").textValue(),
              o.path("action").textValue(),
              o.path("resource").textValue(),
              o.path("resourceId").textValue(),
              instant(o, "startDate"),
              instant(o, "endDate"),
              number(o, "page"),
              number(o, "perPage"));
      assertEquals(row.get("page"), json.valueToTree(audit.query(q)));
      for (var format : Format.values())
        assertEquals(
            row.get(format.name()).asText(), new String(audit.auditExport(q, format), UTF_8));
    }
  }
}
