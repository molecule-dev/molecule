package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import dev.molecule.Database.*;
import java.sql.SQLException;
import java.util.*;
import java.util.concurrent.Callable;
import org.junit.jupiter.api.Test;

class TransactionTest {
  final List<Object> rows = new ArrayList<>();
  final BondRegistry registry = new BondRegistry();
  final Database db = new Database(registry);

  void attempt(Callable<?> fn) {
    try {
      rows.add(fn.call());
    } catch (Exception e) {
      List<String> errors = new ArrayList<>();
      for (var item : e.getSuppressed()) errors.add(item.getMessage());
      if (!errors.isEmpty()) errors.add(e.getCause().getMessage());
      rows.add(
          List.of(e.getMessage(), e.getCause() == null ? "" : e.getCause().getMessage(), errors));
    }
  }

  void snapshot() {
    rows.add(
        List.of(
            db.hasMigrator(), db.hasPool(), db.hasStore(), db.getActiveTransaction().isPresent()));
  }

  static class Base implements Database.Pool {
    public Connection connect() {
      throw new AssertionError();
    }

    public void end() {
      throw new AssertionError();
    }

    public QueryResult query(String text, List<?> args) {
      throw new AssertionError();
    }
  }

  @Test
  void transactionContext() throws Exception {
    var mapper = new ObjectMapper();
    var proc =
        new ProcessBuilder("node", "../reference/transactions.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var expected = mapper.readTree(proc.getInputStream());
    assertEquals(0, proc.waitFor());
    snapshot();
    attempt(db::getMigrator);
    attempt(db::getPool);
    attempt(db::getStore);
    db.setMigrator(
        (dir, opts) -> {
          rows.add(List.of(dir, opts));
          return () -> rows.add("migrate");
        });
    db.runMigrations("migrations", new MigrationOptions("demo", List.of("legacy")));
    db.setPool(new Base());
    attempt(() -> db.withTransaction(() -> 1));
    for (String mode : List.of("pass", "work", "rollback", "commit")) {
      db.setPool(
          new Base() {
            @Override
            public Transaction transaction() {
              rows.add("start");
              return new Transaction() {
                public void commit() throws SQLException {
                  snapshot();
                  if (mode.equals("commit")) throw new SQLException("commit");
                  rows.add("commit");
                }

                public void rollback() throws SQLException {
                  snapshot();
                  if (mode.equals("rollback")) throw new SQLException("rollback");
                  rows.add("rollback");
                }

                public void release() {
                  throw new AssertionError();
                }

                public QueryResult query(String text, List<?> args) {
                  throw new AssertionError();
                }
              };
            }
          });
      attempt(
          () ->
              db.withTransaction(
                  () -> {
                    snapshot();
                    var tx = db.getActiveTransaction().orElseThrow();
                    return new Database(registry)
                        .withTransaction(
                            () -> {
                              rows.add(tx == db.getActiveTransaction().orElseThrow());
                              if (Set.of("work", "rollback").contains(mode))
                                throw new SQLException("work");
                              return "done";
                            });
                  }));
      snapshot();
    }
    assertEquals(expected, mapper.<JsonNode>valueToTree(rows));
  }
}
