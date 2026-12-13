package dev.molecule;

import dev.molecule.Database.*;
import java.sql.SQLException;
import java.util.*;
import javax.sql.DataSource;
import org.springframework.jdbc.datasource.*;
import org.springframework.transaction.*;
import org.springframework.transaction.support.DefaultTransactionDefinition;

/** Store operations use the same Spring thread-bound connection as resource transactions. */
public class JdbcDatabase implements Database.Pool, Database.Store {
  private final DataSource source;
  private final DataSourceTransactionManager transactions;
  private volatile boolean ended;
  protected final boolean mysql;

  public JdbcDatabase(DataSource source) {
    this.source = source;
    mysql = source instanceof MySqlSource;
    transactions = new DataSourceTransactionManager(source);
  }

  private void check() throws SQLException {
    if (ended) throw new SQLException("Database pool closed");
  }

  public QueryResult query(String text, List<?> values) throws SQLException {
    check();
    var connection = DataSourceUtils.getConnection(source);
    try {
      return execute(connection, text, values);
    } finally {
      DataSourceUtils.releaseConnection(connection, source);
    }
  }

  private static QueryResult execute(java.sql.Connection connection, String text, List<?> values)
      throws SQLException {
    try (var statement = connection.prepareStatement(text)) {
      if (values != null)
        for (int i = 0; i < values.size(); i++) statement.setObject(i + 1, values.get(i));
      if (!statement.execute())
        return new QueryResult(List.of(), statement.getUpdateCount(), List.of());
      try (var results = statement.getResultSet()) {
        var md = results.getMetaData();
        var fields = new ArrayList<Field>();
        for (int i = 1; i <= md.getColumnCount(); i++)
          fields.add(new Field(md.getColumnLabel(i), null));
        List<Map<String, Object>> rows = new ArrayList<>();
        while (results.next()) {
          var row = new LinkedHashMap<String, Object>();
          for (int i = 1; i <= fields.size(); i++)
            row.put(fields.get(i - 1).name(), results.getObject(i));
          rows.add(row);
        }
        return new QueryResult(rows, rows.size(), fields);
      }
    }
  }

  public record Stats(int total, int idle, int waiting) {}

  public Stats stats() {
    return new Stats(ended ? 0 : 1, ended ? 0 : 1, 0);
  }

  public void ping() throws SQLException {
    query("SELECT 1", List.of());
  }

  public void end() {
    ended = true;
  }

  public Connection connect() throws SQLException {
    check();
    var connection = source.getConnection();
    return new Connection() {
      public QueryResult query(String text, List<?> values) throws SQLException {
        return execute(connection, text, values);
      }

      public void release() throws SQLException {
        connection.close();
      }
    };
  }

  public Transaction transaction() throws SQLException {
    check();
    var status = transactions.getTransaction(new DefaultTransactionDefinition());
    var owner = Thread.currentThread();
    return new Transaction() {
      private void active() throws SQLException {
        if (owner != Thread.currentThread() || status.isCompleted())
          throw new SQLException("Transaction is no longer active on this thread");
      }

      public QueryResult query(String text, List<?> values) throws SQLException {
        active();
        return JdbcDatabase.this.query(text, values);
      }

      public void commit() throws SQLException {
        active();
        transactions.commit(status);
      }

      public void rollback() throws SQLException {
        active();
        transactions.rollback(status);
      }

      public void release() throws SQLException {
        if (!status.isCompleted()) rollback();
      }
    };
  }

  protected String physicalTable(String table) {
    return table;
  }

  private static String quote(String name) {
    if (name == null || !name.matches("[a-zA-Z_][a-zA-Z0-9_-]*"))
      throw new IllegalArgumentException("Invalid SQL identifier: " + name);
    return "\"" + name + "\"";
  }

  private static String columns(Collection<String> names) {
    return String.join(", ", names.stream().map(JdbcDatabase::quote).toList());
  }

  private static String params(int n) {
    return String.join(", ", Collections.nCopies(n, "?"));
  }

  private String filter(List<Where> where, List<Object> values) {
    if (where == null || where.isEmpty()) return "";
    var parts = new StringJoiner(" AND ", " WHERE ", "");
    for (var item : where) {
      var field = quote(item.field());
      var op = item.operator();
      var value = item.value();
      switch (op) {
        case "=", "!=", ">", "<", ">=", "<=" -> {
          if (value instanceof List<?>)
            throw new IllegalArgumentException(
                "'"
                    + op
                    + "' operator takes one value, not a list (field "
                    + field
                    + "); use 'in' for a list");
          parts.add(field + " " + op + " ?");
          values.add(value);
        }
        case "is_null", "is_not_null" ->
            parts.add(field + (op.equals("is_null") ? " IS NULL" : " IS NOT NULL"));
        case "in", "not_in" -> {
          if (!(value instanceof List<?> list))
            throw new IllegalArgumentException(
                "'" + op + "' operator requires an array value (field " + field + ")");
          boolean in = op.equals("in");
          if (list.isEmpty()) parts.add(in ? "1 = 0" : "1 = 1");
          else {
            parts.add(field + (in ? " IN (" : " NOT IN (") + params(list.size()) + ")");
            values.addAll(list);
          }
        }
        case "like", "ilike" -> {
          parts.add("LOWER(" + field + ") LIKE LOWER(?)" + (mysql ? "" : " ESCAPE '\\'"));
          values.add(
              op.equals("like")
                  ? value
                  : "%"
                      + String.valueOf(value)
                          .replace("\\", "\\\\")
                          .replace("%", "\\%")
                          .replace("_", "\\_")
                      + "%");
        }
        default ->
            throw new IllegalArgumentException(
                "Invalid SQL operator: "
                    + op
                    + ". The operators are lowercase: =, !=, >, <, >=, <=, in, not_in, like, ilike, is_null, is_not_null.");
      }
    }
    return parts.toString();
  }

  private static List<Where> byId(Object id) {
    return List.of(new Where("id", "=", id));
  }

  public Optional<Map<String, Object>> findById(String table, Object id) throws SQLException {
    return findOne(table, byId(id));
  }

  public Optional<Map<String, Object>> findOne(String table, List<Where> where)
      throws SQLException {
    Database.validate(where, "findOne(table, where)");
    return findMany(table, new Options(where, null, 1, null, null)).stream().findFirst();
  }

  public List<Map<String, Object>> findMany(String table, Options options) throws SQLException {
    Database.validate(options);
    var o = options == null ? new Options(null, null, null, null, null) : options;
    var values = new ArrayList<Object>();
    String sql =
        "SELECT "
            + (o.select() == null || o.select().isEmpty() ? "*" : columns(o.select()))
            + " FROM "
            + quote(physicalTable(table))
            + filter(o.where(), values);
    if (o.orderBy() != null && !o.orderBy().isEmpty())
      sql +=
          " ORDER BY "
              + String.join(
                  ", ",
                  o.orderBy().stream()
                      .map(
                          item ->
                              quote(item.field())
                                  + ("desc".equalsIgnoreCase(item.direction()) ? " DESC" : " ASC"))
                      .toList());
    int limit = Math.clamp(Objects.requireNonNullElse(o.limit(), 10000), 0, 10000);
    int offset = Math.max(0, Objects.requireNonNullElse(o.offset(), 0));
    return query(sql + " LIMIT " + limit + " OFFSET " + offset, values).rows();
  }

  public long count(String table, List<Where> where) throws SQLException {
    if (where != null) Database.validate(where, "count(table, where)");
    var values = new ArrayList<Object>();
    var result =
        query(
            "SELECT COUNT(*) AS n FROM " + quote(physicalTable(table)) + filter(where, values),
            values);
    return ((Number) result.rows().getFirst().get("n")).longValue();
  }

  private static Mutation mutation(QueryResult result) {
    return new Mutation(
        result.rows().isEmpty() ? null : result.rows().getFirst(), result.rowCount());
  }

  private boolean needsId(String table) throws SQLException {
    var conn = DataSourceUtils.getConnection(source);
    try (var cols = conn.getMetaData().getColumns(null, null, table, "id")) {
      while (cols.next()) {
        if (!table.equals(cols.getString("TABLE_NAME"))) continue;
        String type = cols.getString("TYPE_NAME").toLowerCase(Locale.ROOT);
        return cols.getString("COLUMN_DEF") == null
            && (type.contains("char") || type.equals("text") || type.equals("uuid"));
      }
      return false;
    } finally {
      DataSourceUtils.releaseConnection(conn, source);
    }
  }

  public Mutation create(String table, Map<String, Object> data) throws SQLException {
    String name = quote(physicalTable(table));
    var fields = new LinkedHashMap<>(data);
    if (!fields.containsKey("id") && needsId(physicalTable(table)))
      fields.put("id", UUID.randomUUID().toString());
    String insert =
        fields.isEmpty()
            ? (mysql ? " () VALUES ()" : " DEFAULT VALUES")
            : " (" + columns(fields.keySet()) + ") VALUES (" + params(fields.size()) + ")";
    if (mysql) {
      try (var tx = transaction()) {
        var count =
            query("INSERT INTO " + name + insert, new ArrayList<>(fields.values())).rowCount();
        var result =
            new Mutation(
                fields.get("id") == null ? null : findById(table, fields.get("id")).orElse(null),
                count);
        tx.commit();
        return result;
      }
    }
    return mutation(
        query("INSERT INTO " + name + insert + " RETURNING *", new ArrayList<>(fields.values())));
  }

  private Mutation update(
      String table, List<Where> where, Map<String, Object> data, boolean returning)
      throws SQLException {
    var fields = new LinkedHashMap<>(data);
    var values = new ArrayList<>(fields.values());
    String assignments =
        String.join(", ", fields.keySet().stream().map(key -> quote(key) + " = ?").toList());
    return mutation(
        query(
            "UPDATE "
                + quote(physicalTable(table))
                + " SET "
                + assignments
                + filter(where, values)
                + (returning ? " RETURNING *" : ""),
            values));
  }

  public Mutation updateById(String table, Object id, Map<String, Object> data)
      throws SQLException {
    if (data.isEmpty())
      return findById(table, id).map(row -> new Mutation(row, 1)).orElse(new Mutation(null, 0));
    if (mysql) {
      try (var tx = transaction()) {
        var count = update(table, byId(id), data, false).affected();
        var result = new Mutation(findById(table, id).orElse(null), count);
        tx.commit();
        return result;
      }
    }
    return update(table, byId(id), data, true);
  }

  public Mutation updateMany(String table, List<Where> where, Map<String, Object> data)
      throws SQLException {
    Database.validate(where, "updateMany(table, where)");
    if (where.isEmpty())
      throw new IllegalArgumentException(
          "updateMany requires at least one WHERE condition to prevent accidental full-table updates");
    return update(table, where, data, false);
  }

  public Mutation deleteById(String table, Object id) throws SQLException {
    return deleteMany(table, byId(id));
  }

  public Mutation deleteMany(String table, List<Where> where) throws SQLException {
    Database.validate(where, "deleteMany(table, where)");
    if (where.isEmpty())
      throw new IllegalArgumentException(
          "deleteMany requires at least one WHERE condition to prevent accidental full-table deletes");
    var values = new ArrayList<Object>();
    return mutation(
        query("DELETE FROM " + quote(physicalTable(table)) + filter(where, values), values));
  }
}
