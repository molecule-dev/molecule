package dev.molecule;

import static dev.molecule.JsonService.segment;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.*;
import dev.molecule.SearchService.*;
import java.io.IOException;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.stream.Collectors;

abstract class SearchEngine implements Search {
  private static final ObjectMapper JSON = new ObjectMapper();
  final JsonService service;
  final boolean meili;
  final long taskTimeoutMs;

  SearchEngine(JsonService service, boolean meili) {
    this(service, meili, 30000L);
  }

  SearchEngine(JsonService service, boolean meili, long taskTimeoutMs) {
    if (taskTimeoutMs < 0) throw new IllegalArgumentException("taskTimeoutMs must be non-negative");
    this.service = service;
    this.meili = meili;
    this.taskTimeoutMs = taskTimeoutMs;
  }

  private String base(String name) {
    return (meili ? "indexes/" : "collections/") + segment(name);
  }

  void submit(String method, String path, Object body) throws IOException {
    var task = service.request(method, path, body).required("taskUid").asLong();
    long deadline = System.nanoTime() + taskTimeoutMs * 1_000_000L;
    while (true) {
      var response = service.request("GET", "tasks/" + task, null);
      var status = response.required("status").asText();
      if (status.equals("succeeded")) return;
      if (status.equals("failed")
          && path.equals("indexes")
          && response.at("/error/code").asText().equals("index_already_exists")) return;
      if (status.equals("failed") || status.equals("canceled"))
        throw new IOException("Meilisearch did not complete its task.");
      if (System.nanoTime() >= deadline) break;
      try {
        Thread.sleep(100);
      } catch (InterruptedException e) {
        Thread.currentThread().interrupt();
        throw new IOException(e);
      }
    }
    throw new IOException("Meilisearch task request failed.");
  }

  private static boolean present(List<?> values) {
    return values != null && !values.isEmpty();
  }

  public void createIndex(String name, IndexSchema schema) throws IOException {
    if (meili) {
      submit("POST", "indexes", Map.of("uid", name, "primaryKey", "id"));
      if (schema == null) return;
      var path = base(name) + "/settings/";
      if (present(schema.searchableFields()))
        submit("PUT", path + "searchable-attributes", schema.searchableFields());
      if (present(schema.filterableFields()))
        submit("PUT", path + "filterable-attributes", schema.filterableFields());
      if (present(schema.sortableFields()))
        submit("PUT", path + "sortable-attributes", schema.sortableFields());
    } else {
      var fields = new ArrayList<Map<String, Object>>();
      if (schema == null) fields.add(Map.of("name", ".*", "type", "auto"));
      else
        schema
            .fields()
            .forEach(
                (key, kind) -> {
                  var field = new LinkedHashMap<String, Object>();
                  field.put("name", key);
                  field.put(
                      "type",
                      switch (kind) {
                        case "text" -> "string*";
                        case "number" -> "float";
                        case "boolean" -> "bool";
                        case "date" -> "int64";
                        case "geo" -> "geopoint";
                        default -> "string";
                      });
                  field.put(
                      "facet",
                      schema.filterableFields() != null && schema.filterableFields().contains(key));
                  field.put(
                      "sort",
                      schema.sortableFields() != null && schema.sortableFields().contains(key));
                  if (kind.equals("text")) field.put("optional", true);
                  fields.add(field);
                });
      try {
        service.request(
            "POST",
            "collections",
            Map.of("name", name, "fields", fields, "enable_nested_fields", true));
      } catch (JsonService.Status error) {
        if (error.code != 409) throw error;
      }
    }
  }

  public Map<String, Object> getDocument(String name, String id) throws IOException {
    try {
      var doc = document(service.request("GET", base(name) + "/documents/" + segment(id), null));
      doc.remove("id");
      return doc;
    } catch (JsonService.Status e) {
      if (e.code == 404 && (!meili || "document_not_found".equals(e.reason))) return null;
      throw e;
    }
  }

  private static Map<String, Object> document(JsonNode result) {
    return JSON.convertValue(result, new TypeReference<>() {});
  }

  public BulkIndexResult bulkIndex(String name, List<IndexDocument> docs) throws IOException {
    if (docs.isEmpty()) return new BulkIndexResult(0, 0, Map.of());
    var records =
        docs.stream()
            .map(
                d -> {
                  var row = new LinkedHashMap<String, Object>();
                  row.put("id", d.id());
                  row.putAll(d.document());
                  return row;
                })
            .toList();
    var errors = new LinkedHashMap<String, String>();
    int failed = 0;
    if (meili) {
      try {
        submit("POST", base(name) + "/documents?primaryKey=id", records);
      } catch (IOException e) {
        if (Thread.currentThread().isInterrupted()) throw e;
        for (var d : docs)
          errors.put(
              d.id(),
              "Meilisearch did not complete its task.".equals(e.getMessage())
                  ? e.getMessage()
                  : "Meilisearch task request failed.");
        failed = docs.size();
      }
    } else {
      var results = service.importRows(base(name) + "/documents/import?action=upsert", records);
      if (results.size() != docs.size())
        throw new IOException("Typesense returned an incomplete import response.");
      for (int i = 0; i < results.size(); i++)
        if (!results.get(i).path("success").asBoolean()) {
          failed++;
          errors.put(docs.get(i).id(), "Typesense rejected the document.");
        }
    }
    return new BulkIndexResult(docs.size() - failed, failed, errors);
  }

  private JsonNode query(String name, Map<String, Object> params) throws IOException {
    if (meili) return service.request("POST", base(name) + "/search", params);
    String query =
        params.entrySet().stream()
            .map(
                e ->
                    e.getKey()
                        + "="
                        + URLEncoder.encode(e.getValue().toString(), StandardCharsets.UTF_8)
                            .replace("+", "%20"))
            .collect(Collectors.joining("&"));
    return service.request("GET", base(name) + "/documents/search?" + query, null);
  }

  private static String highlight(String text, String marker) {
    return text.replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace(marker + "[", "<em>")
        .replace(marker + "]", "</em>");
  }

  private SearchHit hit(JsonNode hit, String marker) {
    var fields = document(meili ? hit : hit.required("document"));
    var id = Objects.toString(fields.get("id"), "");
    if (meili)
      fields
          .keySet()
          .removeAll(
              Set.of(
                  "_formatted",
                  "_matchesPosition",
                  "_rankingScore",
                  "_rankingScoreDetails",
                  "_federation"));
    else fields.remove("id");
    var highlights = new LinkedHashMap<String, List<String>>();
    if (marker != null) {
      if (meili)
        hit.path("_formatted")
            .properties()
            .forEach(
                e -> {
                  if (e.getValue().isTextual() && e.getValue().textValue().contains(marker + "["))
                    highlights.put(
                        e.getKey(), List.of(highlight(e.getValue().textValue(), marker)));
                });
      else
        for (var h : hit.path("highlights"))
          if (h.path("snippet").isTextual())
            highlights.put(
                h.path("field").asText(), List.of(highlight(h.path("snippet").asText(), marker)));
    }
    return new SearchHit(
        id,
        hit.path(meili ? "_rankingScore" : "text_match").asDouble(),
        fields,
        highlights.isEmpty() ? null : highlights);
  }

  private String filter(String field, Object value) {
    if (!field.matches("[\\p{L}\\p{N}_.-]+"))
      throw new IllegalArgumentException(
          "Invalid " + (meili ? "Meilisearch" : "Typesense") + " filter field");
    if (meili)
      return field
          + " = \""
          + String.valueOf(value).replace("\\", "\\\\").replace("\"", "\\\"")
          + "\"";
    if (value instanceof String text) {
      if (text.contains("`"))
        throw new IllegalArgumentException("Typesense string filters cannot contain backticks");
      return field + ":=`" + text + "`";
    }
    return field + ":=" + value;
  }

  public SearchResult search(String name, SearchQuery q) throws IOException {
    int page = Objects.requireNonNullElse(q.page(), 1),
        per = Objects.requireNonNullElse(q.perPage(), 20);
    if (page < 1 || per < 0) throw new IllegalArgumentException("Invalid search page or perPage");
    long started = System.nanoTime();
    String marker =
        Boolean.TRUE.equals(q.highlight()) ? UUID.randomUUID().toString().replace("-", "") : null;
    var params = new LinkedHashMap<String, Object>();
    params.put("q", !meili && q.text().isBlank() ? "*" : q.text());
    long offset = (long) (page - 1) * per;
    if (meili) {
      params.put("showRankingScore", true);
      params.put("limit", per);
      params.put("offset", offset);
    } else {
      params.put("query_by", "*");
      if (per > 250) {
        params.put("limit", 250);
        params.put("offset", offset);
      } else {
        params.put("page", page);
        params.put("per_page", per);
      }
    }
    if (q.filters() != null) {
      var filters =
          q.filters().entrySet().stream().map(e -> filter(e.getKey(), e.getValue())).toList();
      params.put(meili ? "filter" : "filter_by", meili ? filters : String.join(" && ", filters));
    }
    if (present(q.sort())) {
      var sort = q.sort().stream().map(s -> s.field() + ":" + s.direction()).toList();
      params.put(meili ? "sort" : "sort_by", meili ? sort : String.join(",", sort));
    }
    if (present(q.facets()))
      params.put(meili ? "facets" : "facet_by", meili ? q.facets() : String.join(",", q.facets()));
    if (marker != null) {
      params.put(
          meili ? "attributesToHighlight" : "highlight_full_fields", meili ? List.of("*") : "*");
      params.put(meili ? "highlightPreTag" : "highlight_start_tag", marker + "[");
      params.put(meili ? "highlightPostTag" : "highlight_end_tag", marker + "]");
    }
    var response = query(name, params);
    var hits = new ArrayList<SearchHit>();
    response.path("hits").forEach(h -> hits.add(hit(h, marker)));
    long total = response.path(meili ? "estimatedTotalHits" : "found").asLong(hits.size());
    if (!meili)
      for (int start = 250;
          start < per && start + offset < total && hits.size() == start;
          start += 250) {
        params.put("offset", offset + start);
        params.put("limit", Math.min(250, per - start));
        query(name, params).path("hits").forEach(h -> hits.add(hit(h, marker)));
      }
    var facets = new LinkedHashMap<String, List<FacetCount>>();
    if (meili)
      response
          .path("facetDistribution")
          .properties()
          .forEach(
              e ->
                  facets.put(
                      e.getKey(),
                      e.getValue().properties().stream()
                          .map(c -> new FacetCount(c.getKey(), c.getValue().asLong()))
                          .toList()));
    else
      for (var f : response.path("facet_counts"))
        facets.put(
            f.path("field_name").asText(),
            f.path("counts")
                .valueStream()
                .map(c -> new FacetCount(c.path("value").asText(), c.path("count").asLong()))
                .toList());
    return new SearchResult(
        hits,
        total,
        page,
        per,
        facets.isEmpty() && !(meili && response.has("facetDistribution")) ? null : facets,
        (System.nanoTime() - started) / 1000000);
  }

  public List<Suggestion> suggest(String name, String query, SuggestOptions options)
      throws IOException {
    var params = new LinkedHashMap<String, Object>();
    params.put("q", query);
    params.put(
        meili ? "limit" : "per_page",
        options != null && options.limit() != null ? options.limit() : 10);
    var fields = options == null ? null : options.fields();
    if (meili) {
      params.put("showRankingScore", true);
      if (fields != null) params.put("attributesToSearchOn", fields);
    } else {
      params.put("query_by", fields == null ? "*" : String.join(",", fields));
      params.put("prefix", true);
      if (options != null && Boolean.TRUE.equals(options.fuzzy())) params.put("num_typos", 2);
    }
    var result = new ArrayList<Suggestion>();
    for (var hit : query(name, params).path("hits")) {
      var doc = meili ? hit : hit.path("document");
      String text =
          doc.properties().stream()
              .filter(
                  e ->
                      !e.getKey().equals("id")
                          && (!meili || !e.getKey().startsWith("_"))
                          && e.getValue().isTextual())
              .map(e -> e.getValue().textValue())
              .findFirst()
              .orElse("");
      result.add(new Suggestion(text, hit.path(meili ? "_rankingScore" : "text_match").asDouble()));
    }
    return result;
  }
}
