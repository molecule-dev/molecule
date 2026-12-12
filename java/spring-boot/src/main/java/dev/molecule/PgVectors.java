package dev.molecule;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.*;
import java.util.*;
import javax.sql.DataSource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

public final class PgVectors implements VectorStore {
  private static final ObjectMapper JSON = new ObjectMapper();
  private final JdbcTemplate db;
  private final TransactionTemplate tx;
  private final String base, registry;
  private final Metric defaultMetric;
  private volatile boolean initialized;

  public PgVectors(DataSource source, String schema, String prefix, Metric metric) {
    if (!schema.matches("[A-Za-z0-9_]{1,63}") || !prefix.matches("[A-Za-z0-9_]{1,50}"))
      throw new IllegalArgumentException("Invalid pgvector namespace");
    db = new JdbcTemplate(source);
    tx = new TransactionTemplate(new DataSourceTransactionManager(source));
    base = "\"" + schema + "\".\"" + prefix;
    registry = base + "collections\"";
    defaultMetric = metric;
  }

  public String name() {
    return "pgvector";
  }

  public static int clampTopK(double value) {
    return !Double.isFinite(value) || value < 1 ? 10 : Math.min(10000, (int) Math.floor(value));
  }

  private String table(String name) {
    String suffix = name.replaceAll("[^a-zA-Z0-9_]", "_");
    if (suffix.equals("collections")
        || suffix.length() + base.length() - base.lastIndexOf('"') - 1 > 63)
      throw new IllegalArgumentException("Invalid pgvector collection identifier");
    return base + suffix + "\"";
  }

  private synchronized void initialize() {
    if (initialized) return;
    db.execute("CREATE EXTENSION IF NOT EXISTS vector");
    db.execute(
        "CREATE TABLE IF NOT EXISTS "
            + registry
            + " (name text primary key,dimension integer not null,metric text not null default 'cosine',created_at timestamptz not null default now())");
    initialized = true;
  }

  public void createCollection(String name, int dimension, Metric requested) {
    initialize();
    var existing =
        db.queryForList("SELECT dimension FROM " + registry + " WHERE name=?", Integer.class, name);
    if (!existing.isEmpty()) {
      if (existing.getFirst() != dimension)
        throw new IllegalArgumentException(
            "Collection \""
                + name
                + "\" already exists with dimension "
                + existing.getFirst()
                + ", not "
                + dimension);
      return;
    }
    var metric = Objects.requireNonNullElse(requested, defaultMetric);
    String op =
        switch (metric) {
          case cosine -> "vector_cosine_ops";
          case euclidean -> "vector_l2_ops";
          case inner_product -> "vector_ip_ops";
        };
    var table = table(name);
    tx.executeWithoutResult(
        status -> {
          db.update(
              "INSERT INTO " + registry + " (name,dimension,metric) VALUES (?,?,?)",
              name,
              dimension,
              metric.name());
          db.execute(
              "CREATE TABLE "
                  + table
                  + " (id text primary key,embedding vector("
                  + dimension
                  + ") not null,metadata jsonb,content text,created_at timestamptz not null default now(),updated_at timestamptz not null default now())");
          db.execute("CREATE INDEX ON " + table + " USING hnsw (embedding " + op + ")");
          db.execute("CREATE INDEX ON " + table + " USING gin (metadata jsonb_path_ops)");
        });
  }

  public void deleteCollection(String name) {
    initialize();
    tx.executeWithoutResult(
        status -> {
          if (db.update("DELETE FROM " + registry + " WHERE name=?", name) > 0)
            db.execute("DROP TABLE IF EXISTS " + table(name));
        });
  }

  public List<String> listCollections() {
    initialize();
    return db.queryForList("SELECT name FROM " + registry + " ORDER BY name", String.class);
  }

  public void upsert(String collection, List<Item> records) throws IOException {
    if (records.isEmpty()) return;
    initialize();
    var sql =
        "INSERT INTO "
            + table(collection)
            + " (id,embedding,metadata,content) VALUES (?,?::vector,?::jsonb,?) ON CONFLICT (id) DO UPDATE SET embedding=EXCLUDED.embedding,metadata=EXCLUDED.metadata,content=EXCLUDED.content,updated_at=now()";
    var rows = new ArrayList<Object[]>();
    for (var r : records)
      rows.add(
          new Object[] {
            r.id(),
            JSON.writeValueAsString(r.embedding()),
            r.metadata() == null ? null : JSON.writeValueAsString(r.metadata()),
            r.content()
          });
    tx.executeWithoutResult(status -> db.batchUpdate(sql, rows));
  }

  private static Item item(java.sql.ResultSet row) throws java.sql.SQLException {
    try {
      var metadata = row.getString(3);
      return new Item(
          row.getString(1),
          JSON.readValue(row.getString(2), new TypeReference<List<Double>>() {}),
          metadata == null
              ? null
              : JSON.readValue(metadata, new TypeReference<Map<String, Object>>() {}),
          row.getString(4));
    } catch (IOException error) {
      throw new java.sql.SQLException("Invalid pgvector data", error);
    }
  }

  private static void filter(List<String> terms, List<Object> args, Filter f) {
    String field = "(metadata->>?::text)";
    args.add(f.field().replaceAll("[^a-zA-Z0-9_]", "_"));
    switch (f.operator()) {
      case "eq", "ne" -> {
        terms.add(field + (f.operator().equals("eq") ? " = ?" : " != ?"));
        args.add(f.value().toString());
      }
      case "in" -> {
        var values = (List<?>) f.value();
        terms.add(
            field + " IN (" + String.join(",", Collections.nCopies(values.size(), "?")) + ")");
        for (var value : values) args.add(value.toString());
      }
      case "lt", "lte", "gt", "gte" -> {
        var op = Map.of("gt", ">", "lt", "<", "gte", ">=", "lte", "<=").get(f.operator());
        terms.add(field + "::numeric " + op + " ?");
        args.add(f.value());
      }
      default ->
          throw new IllegalArgumentException(
              "Unsupported filter operator: \"" + f.operator() + "\"");
    }
  }

  public List<Hit> query(Query query) throws IOException {
    initialize();
    var metrics =
        db.queryForList(
            "SELECT metric FROM " + registry + " WHERE name=?", String.class, query.collection());
    if (metrics.isEmpty())
      throw new IllegalArgumentException(
          "Collection \"" + query.collection() + "\" does not exist");
    var metric = Metric.valueOf(metrics.getFirst());
    String op =
        switch (metric) {
          case cosine -> "<=>";
          case euclidean -> "<->";
          case inner_product -> "<#>";
        };
    var args = new ArrayList<Object>();
    args.add(JSON.writeValueAsString(query.embedding()));
    var terms = new ArrayList<String>();
    if (query.filter() != null) for (var f : query.filter()) filter(terms, args, f);
    args.add(clampTopK(Objects.requireNonNullElse(query.topK(), 10)));
    String sql =
        "SELECT id,embedding::text,metadata,content,embedding "
            + op
            + " ?::vector AS distance FROM "
            + table(query.collection())
            + (terms.isEmpty() ? "" : " WHERE " + String.join(" AND ", terms))
            + " ORDER BY distance LIMIT ?";
    return db
        .query(
            sql,
            (row, i) -> {
              double distance = row.getDouble(5);
              return new Hit(
                  item(row),
                  switch (metric) {
                    case cosine -> 1 - distance;
                    case euclidean -> 1 / (1 + distance);
                    case inner_product -> 0d - distance;
                  });
            },
            args.toArray())
        .stream()
        .filter(hit -> query.minScore() == null || hit.score() >= query.minScore())
        .toList();
  }

  private static String ids(List<String> ids) {
    return " WHERE id IN (" + String.join(",", Collections.nCopies(ids.size(), "?")) + ")";
  }

  public List<Item> fetch(String collection, List<String> ids) {
    initialize();
    if (ids.isEmpty()) return List.of();
    return db.query(
        "SELECT id,embedding::text,metadata,content FROM " + table(collection) + ids(ids),
        (row, i) -> item(row),
        ids.toArray());
  }

  public void delete(String collection, List<String> ids) {
    initialize();
    if (!ids.isEmpty()) db.update("DELETE FROM " + table(collection) + ids(ids), ids.toArray());
  }
}
