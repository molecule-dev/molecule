package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import dev.molecule.ResourceStore.*;
import java.nio.file.Path;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.core.env.MapPropertySource;
import org.springframework.core.env.StandardEnvironment;

class ResourceStoreTest {
  @TempDir Path temp;

  @Test
  void sqliteTransactions() {
    verify("sqlite", temp.resolve("test.sqlite").toString());
  }

  @Test
  @EnabledIfEnvironmentVariable(named = "MOLECULE_JAVA_POSTGRES", matches = "true")
  void postgresTransactions() {
    verify("postgresql", "");
  }

  private void verify(String bond, String path) {
    var env = new StandardEnvironment();
    env.getPropertySources()
        .addFirst(
            new MapPropertySource(
                "test", java.util.Map.of("molecule.database", bond, "SQLITE_PATH", path)));
    var source = new ResourceConfiguration().database(env);
    if (bond.equals("postgresql")) {
      var db = new org.springframework.jdbc.core.JdbcTemplate(source);
      db.execute("CREATE EXTENSION IF NOT EXISTS vector");
      assertEquals(
          5.0, db.queryForObject("SELECT '[0,0]'::vector <-> '[3,4]'::vector", Double.class));
    }
    var store = new JdbcResourceStore(source);
    var id = UUID.randomUUID().toString();
    var p = new Profile(id, id + "@example.test", id, "N");
    var other = UUID.randomUUID().toString();
    var comment = new Comment(id, id, "project", id, "first");
    try {
      store.create(new Account(p, "first"));
      store.issue(id, id, id, 100);
      store.issue(other, other, id, 100);
      assertTrue(store.session(id, 100).isEmpty());
      assertEquals(p, store.session(id, 99).orElseThrow().profile());
      assertFalse(store.changePassword(id, "wrong", "changed", id));
      assertTrue(store.session(other, 99).isPresent());
      assertTrue(store.changePassword(id, "first", "changed", id));
      assertTrue(store.session(other, 99).isEmpty());
      assertEquals("changed", store.session(id, 99).orElseThrow().hash());
      store.updateName(id, "changed");
      assertEquals("changed", store.login(p.email()).orElseThrow().profile().name());
      store.insert(comment);
      assertFalse(store.edit(id, other, "unauthorized"));
      assertFalse(store.delete(id, other));
      assertEquals(comment, store.comment(id).orElseThrow());
      assertTrue(store.edit(id, id, "edited"));
      assertEquals("edited", store.comment(id).orElseThrow().body());
      assertEquals(1, store.count("project", id));
      assertTrue(store.delete(id, id));
      assertEquals(0, store.count("project", id));
      store.revoke(id);
      assertTrue(store.session(id, 99).isEmpty());
    } finally {
      var db = new org.springframework.jdbc.core.JdbcTemplate(source);
      db.update("DELETE FROM molecule_comments WHERE owner=?", id);
      db.update("DELETE FROM molecule_sessions WHERE user_id=?", id);
      db.update("DELETE FROM molecule_users WHERE id=?", id);
    }
  }
}
