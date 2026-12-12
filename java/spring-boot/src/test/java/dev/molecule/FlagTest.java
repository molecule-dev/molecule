package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.ObjectMapper;
import dev.molecule.FeatureFlags.*;
import java.util.*;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.core.env.*;
import org.springframework.jdbc.core.JdbcTemplate;

class FlagTest {
  @TempDir java.nio.file.Path dir;

  @Test
  void publishedSqlite() throws Exception {
    verify("sqlite", dir.resolve("flags.db").toString());
  }

  @Test
  @EnabledIfEnvironmentVariable(named = "MOLECULE_JAVA_POSTGRES", matches = "true")
  void publishedPostgres() throws Exception {
    verify("postgresql", "");
  }

  private void verify(String type, String path) throws Exception {
    var p =
        new ProcessBuilder("node", "../reference/flags.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var mapper = new ObjectMapper();
    var expected = mapper.readTree(p.getInputStream());
    assertEquals(0, p.waitFor());
    var env = new StandardEnvironment();
    env.getPropertySources()
        .addFirst(
            new MapPropertySource("test", Map.of("molecule.database", type, "SQLITE_PATH", path)));
    var source = new ResourceConfiguration().database(env);
    String table = "flags_" + UUID.randomUUID().toString().replace("-", "");
    var store = new DatabaseFlags(source, table);
    try {
      var api = new FeatureFlags(new BondRegistry());
      var rows = new ArrayList<Object>();
      rows.add(api.hasProvider());
      rows.add(assertThrows(IllegalStateException.class, api::getProvider).getMessage());
      api.setProvider(store);
      rows.add(api.hasProvider());
      rows.add(api.getProvider() == store);
      rows.add(api.getFlag("missing").orElse(null));
      rows.add(api.isEnabled("missing", null));
      var first = api.setFlag(new Update("roll", false, "hidden", null, null));
      rows.add(first.description());
      rows.add(api.isEnabled("roll", null));
      var next = api.setFlag(new Update("roll", true, null, null, 37.0));
      rows.add(first.createdAt().equals(next.createdAt()));
      rows.add(next.description());
      for (int i = 0; i < 150; i++) rows.add(api.isEnabled("roll", new Context("用户🍵" + i, null)));
      for (var op :
          List.of(
              Operator.eq, Operator.neq, Operator.gt, Operator.lt, Operator.in, Operator.notIn)) {
        var rules =
            List.of(
                new Rule("x", op, op == Operator.in || op == Operator.notIn ? List.of(2, 3) : 3));
        api.setFlag(new Update("access", true, null, rules, null));
        rows.add(api.getFlag("access").orElseThrow().rules());
        rows.add(api.isEnabled("access", null));
        for (var x : new Object[] {null, 2, 3, 4, "3"})
          rows.add(
              api.isEnabled("access", new Context(null, x == null ? Map.of() : Map.of("x", x))));
      }
      rows.add(api.getAllFlags().stream().map(Flag::name).toList());
      rows.add(api.evaluateForUser("u", null));
      rows.add(api.evaluateForUser("u", List.of("roll", "unknown")));
      api.deleteFlag("roll");
      rows.add(
          assertThrows(IllegalStateException.class, () -> api.deleteFlag("roll")).getMessage());
      assertEquals(expected, mapper.valueToTree(rows));
    } finally {
      new JdbcTemplate(source).execute("DROP TABLE " + table);
    }
  }
}
