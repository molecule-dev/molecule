package dev.molecule;

import com.fasterxml.jackson.databind.*;
import dev.molecule.SearchService.*;
import java.io.*;
import java.sql.SQLException;
import java.util.*;
import java.util.stream.Collectors;

public final class PostgresSearch implements SearchService.Provider {
  private final Database db;
  private final String config, prefix, metadata;
  private final boolean gin;
  private static final ObjectMapper JSON = new ObjectMapper();

  public PostgresSearch(BondRegistry registry, String config, String prefix, boolean gin) {
    db = new Database(registry);
    this.config = Objects.requireNonNullElse(config, "english");
    this.prefix = Objects.requireNonNullElse(prefix, "search_");
    this.gin = gin;
    metadata = table("schema_meta");
  }

  private String table(String name) {
    StringBuilder b = new StringBuilder();
    (prefix + name)
        .chars()
        .forEach(
            c ->
                b.append(
                    c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '_'
                        ? (char) c
                        : '_'));
    return b.toString();
  }

  private static String quote(String safe) {
    return "\"" + safe + "\"";
  }

  private List<Map<String, Object>> rows(String sql, List<?> params) throws IOException {
    try {
      var tx = db.getActiveTransaction();
      return (tx.isPresent() ? tx.get().query(sql, params) : db.query(sql, params)).rows();
    } catch (SQLException e) {
      throw new IOException(e.getMessage(), e);
    }
  }

  @FunctionalInterface
  private interface Change {
    void apply() throws IOException;
  }

  private void change(Change schema) throws IOException {
    try {
      db.withTransaction(
          () -> {
            rows(
                "SELECT pg_advisory_xact_lock(hashtext(current_schema()),hashtext(?))",
                List.of(metadata));
            schema.apply();
            return null;
          });
    } catch (IOException e) {
      throw e;
    } catch (Exception e) {
      throw new IOException(e);
    }
  }

  @Override
  public void createIndex(String name, IndexSchema schema) throws IOException {
    String table = table(name), target = quote(table);
    change(
        () -> {
          rows(
              "CREATE TABLE IF NOT EXISTS "
                  + target
                  + " (id TEXT PRIMARY KEY,document JSONB NOT NULL,search_vector TSVECTOR,content TEXT NOT NULL DEFAULT '')",
              List.of());
          rows(
              "ALTER TABLE "
                  + target
                  + " ADD COLUMN IF NOT EXISTS content TEXT NOT NULL DEFAULT ''",
              List.of());
          if (gin) {
            rows(
                "CREATE INDEX IF NOT EXISTS "
                    + quote("idx_" + table + "_search")
                    + " ON "
                    + target
                    + " USING GIN(search_vector)",
                List.of());
            rows(
                "CREATE INDEX IF NOT EXISTS "
                    + quote("idx_" + table + "_document")
                    + " ON "
                    + target
                    + " USING GIN(document)",
                List.of());
          }
          if (schema != null && schema.fields() != null && !schema.fields().isEmpty()) {
            rows(
                "CREATE TABLE IF NOT EXISTS "
                    + quote(metadata)
                    + " (table_name TEXT PRIMARY KEY,fields JSONB NOT NULL)",
                List.of());
            rows(
                "INSERT INTO "
                    + quote(metadata)
                    + " (table_name,fields) VALUES(?,?::jsonb) ON CONFLICT(table_name) DO UPDATE SET fields=excluded.fields",
                List.of(table, JSON.writeValueAsString(schema.fields())));
          }
        });
  }

  private boolean hasMeta() throws IOException {
    return Boolean.TRUE.equals(
        rows("SELECT to_regclass(?) IS NOT NULL AS present", List.of(quote(metadata)))
            .getFirst()
            .get("present"));
  }

  @Override
  public void deleteIndex(String name) throws IOException {
    change(
        () -> {
          rows("DROP TABLE IF EXISTS " + quote(table(name)) + " CASCADE", List.of());
          if (hasMeta())
            rows("DELETE FROM " + quote(metadata) + " WHERE table_name=?", List.of(table(name)));
        });
  }

  private static String content(Map<String, Object> doc) {
    var parts = new StringJoiner(" ");
    for (var value : doc.values()) {
      if (value instanceof String s) parts.add(s);
      else if (value instanceof Collection<?> list)
        parts.add(
            list.stream()
                .filter(String.class::isInstance)
                .map(Object::toString)
                .collect(Collectors.joining(" ")));
    }
    return parts.toString();
  }

  private void write(String name, List<IndexDocument> docs) throws IOException {
    var values = new ArrayList<Object>();
    var groups = new StringJoiner(",");
    for (var item : docs) {
      var text = content(item.document());
      groups.add("(?,?::jsonb,to_tsvector(?::regconfig,?),?)");
      Collections.addAll(
          values, item.id(), JSON.writeValueAsString(item.document()), config, text, text);
    }
    rows(
        "INSERT INTO "
            + quote(table(name))
            + " (id,document,search_vector,content) VALUES "
            + groups
            + " ON CONFLICT(id) DO UPDATE SET document=excluded.document,search_vector=excluded.search_vector,content=excluded.content",
        values);
  }

  @Override
  public void index(String name, String id, Map<String, Object> doc) throws IOException {
    write(name, List.of(new IndexDocument(id, doc)));
  }

  @Override
  public BulkIndexResult bulkIndex(String name, List<IndexDocument> docs) throws IOException {
    if (docs.isEmpty()) return new BulkIndexResult(0, 0, Map.of());
    try {
      write(name, docs);
      return new BulkIndexResult(docs.size(), 0, Map.of());
    } catch (IOException batch) {
      int failed = 0;
      var errors = new LinkedHashMap<String, String>();
      for (var item : docs)
        try {
          index(name, item.id(), item.document());
        } catch (IOException ex) {
          failed++;
          errors.put(item.id(), ex.getMessage());
        }
      return new BulkIndexResult(docs.size() - failed, failed, errors);
    }
  }

  @Override
  public void delete(String name, String id) throws IOException {
    rows("DELETE FROM " + quote(table(name)) + " WHERE id=?", List.of(id));
  }

  private static Map<String, Object> document(Map<String, Object> row) throws IOException {
    return JSON.readValue(
        row.get("document").toString(),
        new com.fasterxml.jackson.core.type.TypeReference<Map<String, Object>>() {});
  }

  @Override
  public Map<String, Object> getDocument(String name, String id) throws IOException {
    var result = rows("SELECT document FROM " + quote(table(name)) + " WHERE id=?", List.of(id));
    return result.isEmpty() ? null : document(result.getFirst());
  }

  private static String tsQuery(String text) {
    return Arrays.stream(text.strip().split("(?U)\\s+"))
        .filter(s -> !s.isEmpty())
        .map(s -> "'" + s.replace("\\", "\\\\").replace("'", "''") + "':*")
        .collect(Collectors.joining(" & "));
  }

  private static final String QUERY = "to_tsquery(?::regconfig,?)";
  private static final String RANK = "ts_rank(search_vector," + QUERY + ")";

  @Override
  public List<Suggestion> suggest(String name, String text, SuggestOptions options)
      throws IOException {
    String ts = tsQuery(text);
    if (ts.isEmpty()) return List.of();
    var result =
        rows(
            "SELECT id,document,"
                + RANK
                + "::text AS score FROM "
                + quote(table(name))
                + " WHERE search_vector @@ "
                + QUERY
                + " ORDER BY "
                + RANK
                + " DESC,id ASC LIMIT ?",
            List.of(
                config,
                ts,
                config,
                ts,
                config,
                ts,
                options == null || options.limit() == null ? 10 : options.limit()));
    var out = new ArrayList<Suggestion>();
    for (var row : result) {
      var label =
          document(row).entrySet().stream()
              .filter(e -> !e.getKey().equals("id") && e.getValue() instanceof String)
              .map(e -> e.getValue().toString())
              .findFirst()
              .orElse("");
      out.add(new Suggestion(label, Double.parseDouble(row.get("score").toString())));
    }
    return out;
  }

  private JsonNode fields(String table) throws IOException {
    if (hasMeta()) {
      var result =
          rows("SELECT fields FROM " + quote(metadata) + " WHERE table_name=?", List.of(table));
      if (!result.isEmpty()) return JSON.readTree(result.getFirst().get("fields").toString());
    }
    return JSON.createObjectNode();
  }

  @Override
  public SearchResult search(String name, SearchQuery q) throws IOException {
    int page = Objects.requireNonNullElse(q.page(), 1),
        perPage = Objects.requireNonNullElse(q.perPage(), 20);
    if (page < 1 || perPage < 0)
      throw new IllegalArgumentException("Invalid search page or perPage");
    long start = System.nanoTime();
    String table = table(name), ts = tsQuery(q.text());
    boolean match = !ts.isEmpty();
    String from =
        " FROM " + quote(table) + " WHERE " + (match ? "search_vector @@ " + QUERY : "1=1");
    var where = new ArrayList<Object>();
    if (match) Collections.addAll(where, config, ts);
    if (q.filters() != null)
      for (var field : q.filters().entrySet()) {
        from += " AND document->>?::text=?";
        where.add(field.getKey());
        var value = field.getValue();
        where.add(
            value == null
                ? null
                : value instanceof Number n
                    ? MarketHttp.number(n.doubleValue())
                    : value.toString());
      }
    var values = new ArrayList<Object>();
    String select = "SELECT id,document," + (match ? RANK + "::text" : "'0'") + " AS score";
    if (match) Collections.addAll(values, config, ts);
    String marker =
        match && Boolean.TRUE.equals(q.highlight())
            ? UUID.randomUUID().toString().replace("-", "")
            : null;
    if (marker != null) {
      select += ", ts_headline(?::regconfig, content, " + QUERY + ", ?) AS headline";
      Collections.addAll(
          values, config, config, ts, "StartSel=" + marker + "[, StopSel=" + marker + "]");
    }
    values.addAll(where);
    var sort = new StringJoiner(", ");
    if (q.sort() != null && !q.sort().isEmpty()) {
      var types = fields(table);
      for (var field : q.sort()) {
        String cast =
            switch (types.path(field.field()).asText("")) {
              case "number" -> "::double precision";
              case "date" -> "::timestamptz";
              case "boolean" -> "::boolean";
              default -> "";
            };
        sort.add(
            "(document->>?::text)" + cast + ("asc".equals(field.direction()) ? " ASC" : " DESC"));
        values.add(field.field());
      }
    } else if (match) {
      sort.add(RANK + " DESC");
      Collections.addAll(values, config, ts);
    }
    sort.add("id ASC");
    values.add(perPage);
    values.add((long) (page - 1) * perPage);
    var hits = new ArrayList<SearchHit>();
    for (var row : rows(select + from + " ORDER BY " + sort + " LIMIT ? OFFSET ?", values)) {
      Map<String, List<String>> highlights = null;
      if (marker != null && row.get("headline") instanceof String snippet && !snippet.isEmpty()) {
        String html =
            MarkupTokens.escape(snippet)
                .replace(marker + "[", "<em>")
                .replace(marker + "]", "</em>");
        highlights = Map.of("_content", List.of(html));
      }
      hits.add(
          new SearchHit(
              (String) row.get("id"),
              Double.parseDouble(row.get("score").toString()),
              document(row),
              highlights));
    }
    long total =
        ((Number) rows("SELECT count(*) AS total" + from, where).getFirst().get("total"))
            .longValue();
    long elapsed = (System.nanoTime() - start) / 1000000;
    var facets = new LinkedHashMap<String, List<FacetCount>>();
    if (q.facets() != null)
      for (var key : q.facets()) {
        var args = new ArrayList<Object>();
        args.add(key);
        args.addAll(where);
        var buckets =
            rows(
                "SELECT document->>?::text AS value, count(*) AS count"
                    + from
                    + " GROUP BY 1 ORDER BY 2 DESC,1 ASC LIMIT 100",
                args);
        facets.put(
            key,
            buckets.stream()
                .filter(r -> r.get("value") != null)
                .map(
                    r ->
                        new FacetCount(
                            r.get("value").toString(), ((Number) r.get("count")).longValue()))
                .toList());
      }
    return new SearchResult(hits, total, page, perPage, facets.isEmpty() ? null : facets, elapsed);
  }
}
