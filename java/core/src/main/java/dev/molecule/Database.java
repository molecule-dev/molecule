package dev.molecule;

import java.sql.SQLException;
import java.util.*;
import java.util.concurrent.Callable;

/** Pool, portable data store and migration APIs scoped to a single application. */
public final class Database {
  public record QueryResult(List<Map<String, Object>> rows, Integer rowCount, List<Field> fields) {}

  public record Field(String name, Integer dataTypeID) {}

  public record Where(String field, String operator, Object value) {}

  public record OrderBy(String field, String direction) {}

  public record Options(
      List<Where> where,
      List<OrderBy> orderBy,
      Integer limit,
      Integer offset,
      List<String> select) {}

  public record Mutation(Map<String, Object> data, int affected) {}

  public record MigrationOptions(String namespace, List<String> legacyDirectories) {}

  @FunctionalInterface
  public interface Migration {
    void run() throws SQLException;
  }

  @FunctionalInterface
  public interface Migrator {
    Migration create(String directory, MigrationOptions options) throws SQLException;
  }

  @FunctionalInterface
  public interface Queryable {
    QueryResult query(String text, List<?> values) throws SQLException;
  }

  public interface Connection extends Queryable, AutoCloseable {
    void release() throws SQLException;

    @Override
    default void close() throws SQLException {
      release();
    }
  }

  public interface Transaction extends Connection {
    void commit() throws SQLException;

    void rollback() throws SQLException;
  }

  public interface Pool extends Queryable {
    Connection connect() throws SQLException;

    default Transaction transaction() throws SQLException {
      throw new UnsupportedOperationException(
          "withTransaction(): the bonded database has no interactive transactions (Cloudflare D1). Group the writes into one batch instead.");
    }

    void end() throws SQLException;
  }

  public interface Store {
    Optional<Map<String, Object>> findById(String table, Object id) throws SQLException;

    Optional<Map<String, Object>> findOne(String table, List<Where> where) throws SQLException;

    List<Map<String, Object>> findMany(String table, Options options) throws SQLException;

    long count(String table, List<Where> where) throws SQLException;

    Mutation create(String table, Map<String, Object> data) throws SQLException;

    Mutation updateById(String table, Object id, Map<String, Object> data) throws SQLException;

    Mutation updateMany(String table, List<Where> where, Map<String, Object> data)
        throws SQLException;

    Mutation deleteById(String table, Object id) throws SQLException;

    Mutation deleteMany(String table, List<Where> where) throws SQLException;
  }

  private final BondRegistry registry;

  private static final class Scope {
    final ThreadLocal<Transaction> current = new ThreadLocal<>();
  }

  private final Scope scope;

  public Database(BondRegistry registry) {
    this.registry = registry;
    this.scope = registry.state(Scope.class, Scope::new);
    registry.expectBond("database");
    registry.expectBond("datastore");
  }

  private <T> T require(String key, Class<T> contract, String message) {
    try {
      return registry.require(key, contract);
    } catch (IllegalStateException ex) {
      throw new IllegalStateException(message, ex);
    }
  }

  public void setPool(Pool value) {
    registry.bond("database", value);
  }

  public Pool getPool() {
    return require("database", Pool.class, "Database pool not configured. Call setPool() first.");
  }

  public boolean hasPool() {
    return registry.isBonded("database");
  }

  public void setStore(Store value) {
    registry.bond("datastore", value);
  }

  public Store getStore() {
    return require("datastore", Store.class, "DataStore not configured. Call setStore() first.");
  }

  public boolean hasStore() {
    return registry.isBonded("datastore");
  }

  public void setMigrator(Migrator value) {
    registry.bond("database-migrator", value);
  }

  public Migrator getMigrator() {
    return require(
        "database-migrator",
        Migrator.class,
        "Database migrator not configured. Call setMigrator() first.");
  }

  public boolean hasMigrator() {
    return registry.isBonded("database-migrator");
  }

  public void runMigrations(String dir, MigrationOptions options) throws SQLException {
    getMigrator().create(dir, options).run();
  }

  public QueryResult query(String text, List<?> values) throws SQLException {
    return getPool().query(text, values);
  }

  public Connection connect() throws SQLException {
    return getPool().connect();
  }

  public void end() throws SQLException {
    getPool().end();
  }

  public Optional<Transaction> getActiveTransaction() {
    return Optional.ofNullable(scope.current.get());
  }

  public <T> T withTransaction(Callable<T> work) throws Exception {
    if (scope.current.get() != null) return work.call();
    var tx = getPool().transaction();
    T result;
    try {
      scope.current.set(tx);
      try {
        result = work.call();
      } finally {
        scope.current.remove();
      }
    } catch (Exception | Error failure) {
      try {
        tx.rollback();
      } catch (Exception rollback) {
        var combined =
            new SQLException(
                "withTransaction(): the work failed and so did the rollback", rollback);
        combined.addSuppressed(failure);
        throw combined;
      }
      throw failure;
    }
    tx.commit();
    return result;
  }

  private static String shape(String value) {
    return value == null ? "null" : "a string";
  }

  public static void validate(List<Where> where, String label) {
    if (where == null)
      throw new IllegalArgumentException(
          label + " must be an ARRAY of { field, operator, value } conditions; got null.");
    int i = 0;
    for (var item : where) {
      var at = label + "[" + (i++) + "]";
      if (item == null)
        throw new IllegalArgumentException(
            at + " must be an object like { field, operator, value }; got null.");
      if (item.field == null || item.field.isEmpty())
        throw new IllegalArgumentException(
            at + ".field must be a non-empty column name string; got " + shape(item.field) + ".");
      if (item.operator == null || item.operator.isEmpty())
        throw new IllegalArgumentException(
            at
                + ".operator must be one of: =, !=, >, <, >=, <=, in, not_in, like, ilike, is_null, is_not_null; got "
                + shape(item.operator)
                + ".");
    }
  }

  public static void validate(Options options) {
    if (options == null) return;
    var label = "findMany(table, options)";
    if (options.where != null) validate(options.where, label + ".where");
    if (options.orderBy != null)
      for (int i = 0; i < options.orderBy.size(); i++) {
        var order = options.orderBy.get(i);
        if (order == null || order.field == null || order.field.isEmpty())
          throw new IllegalArgumentException(
              label
                  + ".orderBy["
                  + i
                  + "] must be an object like { field: 'createdAt', direction: 'desc' }.");
      }
    if (options.select != null)
      for (int i = 0; i < options.select.size(); i++) {
        var column = options.select.get(i);
        if (column == null || column.isEmpty())
          throw new IllegalArgumentException(
              label
                  + ".select["
                  + i
                  + "] must be a non-empty column name string; got "
                  + shape(column)
                  + ".");
      }
  }

  public Optional<Map<String, Object>> findById(String table, Object id) throws SQLException {
    return getStore().findById(table, id);
  }

  public Optional<Map<String, Object>> findOne(String table, List<Where> where)
      throws SQLException {
    validate(where, "findOne(table, where)");
    return getStore().findOne(table, where);
  }

  public List<Map<String, Object>> findMany(String table, Options options) throws SQLException {
    validate(options);
    return getStore().findMany(table, options);
  }

  public long count(String table, List<Where> where) throws SQLException {
    if (where != null) validate(where, "count(table, where)");
    return getStore().count(table, where);
  }

  public Mutation create(String table, Map<String, Object> data) throws SQLException {
    return getStore().create(table, data);
  }

  public Mutation updateById(String table, Object id, Map<String, Object> data)
      throws SQLException {
    return getStore().updateById(table, id, data);
  }

  public Mutation updateMany(String table, List<Where> where, Map<String, Object> data)
      throws SQLException {
    validate(where, "updateMany(table, where)");
    return getStore().updateMany(table, where, data);
  }

  public Mutation deleteById(String table, Object id) throws SQLException {
    return getStore().deleteById(table, id);
  }

  public Mutation deleteMany(String table, List<Where> where) throws SQLException {
    validate(where, "deleteMany(table, where)");
    return getStore().deleteMany(table, where);
  }
}
