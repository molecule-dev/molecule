package dev.molecule;

import com.fasterxml.jackson.databind.*;
import dev.molecule.SearchService.*;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.concurrent.*;
import java.util.regex.*;

public final class SqliteSearch implements SearchService.Provider {
  private final Database db;
  private final Analytics analytics;
  private static final ObjectMapper JSON = new ObjectMapper();
  private static final Pattern WORD =
      Pattern.compile("[\\p{L}\\p{N}\\p{Co}][\\p{L}\\p{N}\\p{M}\\p{Co}]*");

  public SqliteSearch(BondRegistry registry) {
    db = new Database(registry);
    analytics = new Analytics(registry);
  }

  private record Tables(String docs, String fts) {}

  private static Tables tables(String name) {
    var key = new StringBuilder();
    name.chars()
        .forEach(
            c ->
                key.append(HexFormat.of().toHexDigits((byte) c))
                    .append(HexFormat.of().toHexDigits((byte) (c >>> 8))));
    return new Tables("molecule_search_docs_" + key, "molecule_search_fts_" + key);
  }

  private <T> T run(String op, Callable<T> work) throws IOException {
    try {
      return work.call();
    } catch (Exception e) {
      analytics.trackBondFailure("search-sqlite", op, e, null);
      if (e instanceof RuntimeException err) throw err;
      if (e instanceof IOException err) throw err;
      throw new IOException(e.getMessage(), e);
    }
  }

  private List<Map<String, Object>> query(String sql, List<?> params) throws java.sql.SQLException {
    var tx = db.getActiveTransaction();
    return (tx.isPresent() ? tx.get().query(sql, params) : db.query(sql, params)).rows();
  }

  @Override
  public void createIndex(String name, IndexSchema schema) throws IOException {
    var t = tables(name);
    String docs = t.docs(), fts = t.fts();
    var fields = schema == null ? null : schema.searchableFields();
    String filter =
        fields == null
            ? ""
            : "AND field.key IN (SELECT value FROM json_each(CAST(X'"
                + HexFormat.of()
                    .formatHex(JSON.writeValueAsString(fields).getBytes(StandardCharsets.UTF_8))
                + "' AS TEXT)))";
    String content =
        "(SELECT coalesce(group_concat(part.value, ' '), '') FROM json_each(new.document) AS field, json_each(CASE WHEN field.type = 'array' THEN field.value ELSE json_array(field.atom) END) AS part WHERE field.type IN ('text','array') AND part.type='text' "
            + filter
            + ")";
    run(
        "createIndex",
        () ->
            db.withTransaction(
                () -> {
                  query(
                      "CREATE TABLE IF NOT EXISTS "
                          + docs
                          + " (rowid INTEGER PRIMARY KEY,id TEXT NOT NULL UNIQUE, document TEXT NOT NULL CHECK(json_type(document) = 'object'))",
                      List.of());
                  query(
                      "CREATE VIRTUAL TABLE IF NOT EXISTS " + fts + " USING fts5(content)",
                      List.of());
                  query(
                      "CREATE TRIGGER IF NOT EXISTS "
                          + docs
                          + "_insert AFTER INSERT ON "
                          + docs
                          + " BEGIN INSERT INTO "
                          + fts
                          + "(rowid,content) VALUES (new.rowid,"
                          + content
                          + "); END",
                      List.of());
                  query(
                      "CREATE TRIGGER IF NOT EXISTS "
                          + docs
                          + "_update AFTER UPDATE OF document ON "
                          + docs
                          + " BEGIN UPDATE "
                          + fts
                          + " SET content = "
                          + content
                          + " WHERE rowid = new.rowid; END",
                      List.of());
                  query(
                      "CREATE TRIGGER IF NOT EXISTS "
                          + docs
                          + "_delete AFTER DELETE ON "
                          + docs
                          + " BEGIN DELETE FROM "
                          + fts
                          + " WHERE rowid = old.rowid; END",
                      List.of());
                  return null;
                }));
  }

  @Override
  public void deleteIndex(String name) throws IOException {
    var t = tables(name);
    run(
        "deleteIndex",
        () ->
            db.withTransaction(
                () -> {
                  for (String table : List.of(t.docs(), t.fts()))
                    query("DROP TABLE IF EXISTS " + table, List.of());
                  return null;
                }));
  }

  private void write(String name, String id, Map<String, Object> doc) throws Exception {
    query(
        "INSERT INTO "
            + tables(name).docs()
            + "(id,document) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET document=excluded.document",
        Arrays.asList(id, JSON.writeValueAsString(doc)));
  }

  @Override
  public void index(String name, String id, Map<String, Object> doc) throws IOException {
    run(
        "index",
        () -> {
          write(name, id, doc);
          return null;
        });
  }

  @Override
  public BulkIndexResult bulkIndex(String name, List<IndexDocument> docs) throws IOException {
    if (docs.isEmpty()) return new BulkIndexResult(0, 0, Map.of());
    return run(
        "bulkIndex",
        () ->
            db.withTransaction(
                () -> {
                  int failed = 0;
                  var errors = new LinkedHashMap<String, String>();
                  for (var item : docs) {
                    try {
                      write(name, item.id(), item.document());
                    } catch (Exception e) {
                      analytics.trackBondFailure("search-sqlite", "bulkIndex", e, null);
                      failed++;
                      errors.put(item.id(), "SQLite rejected the document.");
                    }
                  }
                  return new BulkIndexResult(docs.size() - failed, failed, errors);
                }));
  }

  private void remove(String op, String name, List<String> ids) throws IOException {
    if (!ids.isEmpty())
      run(
          op,
          () ->
              query(
                  "DELETE FROM "
                      + tables(name).docs()
                      + " WHERE id IN (SELECT value FROM json_each(?))",
                  List.of(JSON.writeValueAsString(ids))));
  }

  public void bulkDelete(String name, List<String> ids) throws IOException {
    remove("bulkDelete", name, ids);
  }

  @Override
  public void delete(String name, String id) throws IOException {
    remove("delete", name, List.of(id));
  }

  private static Map<String, Object> document(Map<String, Object> row) throws IOException {
    return JSON.readValue(
        (String) row.get("document"),
        new com.fasterxml.jackson.core.type.TypeReference<Map<String, Object>>() {});
  }

  @Override
  public Map<String, Object> getDocument(String name, String id) throws IOException {
    return run(
        "getDocument",
        () -> {
          var rows =
              query("SELECT document FROM " + tables(name).docs() + " WHERE id=?", List.of(id));
          return rows.isEmpty() ? null : document(rows.getFirst());
        });
  }

  public static String matchExpression(String text) {
    String joined =
        WORD.matcher(text)
            .results()
            .map(m -> "\"" + m.group() + "\"*")
            .collect(java.util.stream.Collectors.joining(" "));
    return joined.isEmpty() ? "\"\"" : joined;
  }

  private static int integer(Integer input, int fallback, int min, String key) {
    int value = Objects.requireNonNullElse(input, fallback);
    if (value < min)
      throw new IllegalArgumentException(key + " must be a safe integer of at least " + min);
    return value;
  }

  private static String path(String field) throws IOException {
    return "$." + JSON.writeValueAsString(field);
  }

  private static double score(Map<String, Object> row) {
    return ((Number) row.get("score")).doubleValue();
  }

  @Override
  public List<Suggestion> suggest(String name, String text, SuggestOptions options)
      throws IOException {
    return run(
        "suggest",
        () -> {
          int limit = integer(options == null ? null : options.limit(), 10, 0, "limit");
          if (text.isBlank() || limit == 0) return List.of();
          var t = tables(name);
          var fields = options == null ? null : options.fields();
          var values = new ArrayList<Object>();
          if (fields != null) values.add(JSON.writeValueAsString(fields));
          values.add(matchExpression(text));
          values.add(limit);
          String labels =
              fields == null
                  ? "WHERE field.type='text' AND field.key <> 'id' ORDER BY field.id"
                  : "JOIN json_each(?) AS preferred ON preferred.value=field.key WHERE field.type='text' ORDER BY preferred.key";
          String sql =
              "SELECT (SELECT field.value FROM json_each(d.document) AS field "
                  + labels
                  + " LIMIT 1) AS text, -"
                  + t.fts()
                  + ".rank AS score FROM "
                  + t.fts()
                  + " JOIN "
                  + t.docs()
                  + " AS d ON d.rowid="
                  + t.fts()
                  + ".rowid WHERE "
                  + t.fts()
                  + " MATCH ? AND text IS NOT NULL ORDER BY score DESC, d.id ASC LIMIT ?";
          return query(sql, values).stream()
              .map(row -> new Suggestion((String) row.get("text"), score(row)))
              .toList();
        });
  }

  @Override
  public SearchResult search(String name, SearchQuery request) throws IOException {
    return run("search", () -> db.withTransaction(() -> find(name, request)));
  }

  private SearchResult find(String name, SearchQuery q) throws Exception {
    long start = System.nanoTime();
    var t = tables(name);
    String fts = t.fts();
    int page = integer(q.page(), 1, 1, "page"), perPage = integer(q.perPage(), 20, 0, "perPage");
    long offset = (long) (page - 1) * perPage;
    if (offset > 9007199254740991L)
      throw new IllegalArgumentException("offset must be a safe integer of at least 0");
    boolean match = !q.text().isBlank();
    var params = new ArrayList<Object>();
    var predicates = new ArrayList<String>();
    String from = " FROM " + t.docs() + " AS d";
    if (match) {
      from += " JOIN " + fts + " ON " + fts + ".rowid=d.rowid";
      predicates.add(fts + " MATCH ?");
      params.add(matchExpression(q.text()));
    }
    if (q.filters() != null)
      for (var field : q.filters().entrySet()) {
        var key = path(field.getKey());
        Object value = field.getValue();
        if (value instanceof Number n && Double.isFinite(n.doubleValue())) {
          predicates.add(
              "(json_type(d.document,?) IN ('integer','real') AND json_extract(d.document,?) = json_extract(?,'$'))");
          params.add(key);
        } else predicates.add("(d.document -> ?) = ?");
        params.add(key);
        params.add(JSON.writeValueAsString(value));
      }
    if (!predicates.isEmpty()) from += " WHERE " + String.join(" AND ", predicates);
    var sort = new ArrayList<String>();
    var values = new ArrayList<Object>();
    var marker = match && Boolean.TRUE.equals(q.highlight()) ? UUID.randomUUID().toString() : null;
    String snippet = "";
    if (marker != null) {
      snippet = ", snippet(" + fts + ",0,?,?,' ... ',24) AS snippet";
      values.add(marker + "[");
      values.add(marker + "]");
    }
    values.addAll(params);
    if (q.sort() != null)
      for (var field : q.sort()) {
        sort.add(
            "json_extract(d.document,?) " + ("desc".equals(field.direction()) ? "DESC" : "ASC"));
        values.add(path(field.field()));
      }
    if (match && sort.isEmpty()) sort.add("score DESC");
    sort.add("d.id ASC");
    values.add(perPage);
    values.add(offset);
    var rows =
        query(
            "SELECT d.id,d.document,"
                + (match ? "-" + fts + ".rank" : "0")
                + " AS score"
                + snippet
                + from
                + " ORDER BY "
                + String.join(",", sort)
                + " LIMIT ? OFFSET ?",
            values);
    var hits = new ArrayList<SearchHit>();
    for (var row : rows) {
      Map<String, List<String>> highlights = null;
      if (marker != null) {
        String html =
            MarkupTokens.escape((String) row.get("snippet"))
                .replace(marker + "[", "<em>")
                .replace(marker + "]", "</em>");
        highlights = Map.of("_content", List.of(html));
      }
      hits.add(new SearchHit((String) row.get("id"), score(row), document(row), highlights));
    }
    long total =
        ((Number) query("SELECT count(*) AS total" + from, params).getFirst().get("total"))
            .longValue();
    var facets = new LinkedHashMap<String, List<FacetCount>>();
    if (q.facets() != null)
      for (String field : new LinkedHashSet<>(q.facets())) {
        var args = new ArrayList<Object>();
        args.add(path(field));
        args.addAll(params);
        var buckets =
            query(
                "SELECT CASE json_type(bucket) WHEN 'text' THEN json_extract(bucket,'$') ELSE bucket END AS value,count(*) AS count FROM (SELECT d.document -> ? AS bucket"
                    + from
                    + ") WHERE bucket IS NOT NULL AND bucket!='null' GROUP BY value ORDER BY count DESC,value ASC LIMIT 100",
                args);
        facets.put(
            field,
            buckets.stream()
                .map(
                    row ->
                        new FacetCount(
                            row.get("value").toString(), ((Number) row.get("count")).longValue()))
                .toList());
      }
    return new SearchResult(
        hits,
        total,
        page,
        perPage,
        facets.isEmpty() ? null : facets,
        TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start));
  }
}
