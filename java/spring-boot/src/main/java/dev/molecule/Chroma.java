package dev.molecule;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.*;
import java.io.IOException;
import java.net.URI;
import java.util.*;

public final class Chroma implements VectorStore {
  private final JsonService service;
  private final String path;

  public Chroma(URI base, String tenant, String database) {
    this(base, tenant, database, "", Metric.cosine, null);
  }

  private final String prefix;
  private final Metric defaultMetric;

  public Chroma(
      URI base, String tenant, String database, String prefix, Metric defaultMetric, String token) {
    this.prefix = prefix;
    this.defaultMetric = defaultMetric;
    service =
        new JsonService(
            base,
            token == null || token.isEmpty()
                ? Map.of()
                : Map.of("Authorization", "Bearer " + token));
    path =
        "api/v2/tenants/"
            + JsonService.segment(tenant)
            + "/databases/"
            + JsonService.segment(database)
            + "/collections";
  }

  public String create(String name) throws IOException {
    return service.request("POST", path, Map.of("name", prefix + name)).required("id").asText();
  }

  public void upsert(String collection, String id, List<Double> vector) throws IOException {
    service.request(
        "POST",
        path + "/" + JsonService.segment(collection) + "/upsert",
        Map.of("ids", List.of(id), "embeddings", List.of(vector)));
  }

  public List<String> nearest(String collection, List<Double> vector, int limit)
      throws IOException {
    return service
        .request(
            "POST",
            path + "/" + JsonService.segment(collection) + "/query",
            Map.of("query_embeddings", List.of(vector), "n_results", limit))
        .required("ids")
        .required(0)
        .valueStream()
        .map(node -> node.asText())
        .toList();
  }

  public void deleteCollection(String name) throws IOException {
    service.request("DELETE", path + "/" + JsonService.segment(prefix + name), null);
  }

  private static final ObjectMapper JSON = new ObjectMapper();

  public String name() {
    return "chroma";
  }

  public void createCollection(String name, int dimension, Metric requested) throws IOException {
    var metric = Objects.requireNonNullElse(requested, defaultMetric);
    var space =
        switch (metric) {
          case cosine -> "cosine";
          case euclidean -> "l2";
          case inner_product -> "ip";
        };
    service.request(
        "POST",
        path,
        Map.of(
            "name",
            prefix + name,
            "metadata",
            Map.of("_mol_dimension", dimension, "_mol_metric", metric, "hnsw:space", space)));
  }

  private JsonNode collection(String name) throws IOException {
    return service.request("GET", path + "/" + JsonService.segment(prefix + name), null);
  }

  private String endpoint(JsonNode collection, String operation) {
    return path + "/" + JsonService.segment(collection.required("id").asText()) + "/" + operation;
  }

  public List<String> listCollections() throws IOException {
    return service
        .request("GET", path, null)
        .valueStream()
        .map(n -> n.required("name").asText())
        .filter(n -> n.startsWith(prefix))
        .map(n -> n.substring(prefix.length()))
        .sorted()
        .toList();
  }

  public void upsert(String collection, List<Item> records) throws IOException {
    if (records.isEmpty()) return;
    var body = JSON.createObjectNode();
    var ids = body.putArray("ids");
    var embeddings = body.putArray("embeddings");
    var fields = body.putArray("metadatas");
    for (var item : records) {
      ids.add(item.id());
      embeddings.add(JSON.valueToTree(item.embedding()));
      var metadata = fields.addObject();
      if (item.metadata() != null)
        item.metadata()
            .forEach(
                (key, value) -> {
                  if (value instanceof Number
                      || value instanceof Boolean
                      || value instanceof String) metadata.set(key, JSON.valueToTree(value));
                });
      if (item.content() != null) metadata.put("_content", item.content());
    }
    service.request("POST", endpoint(collection(collection), "upsert"), body);
  }

  private static Item item(JsonNode response, int index, boolean query) {
    var item = query ? "/0/" + index : "/" + index;
    var fields = response.at("/metadatas" + item);
    Map<String, Object> metadata =
        fields.isObject()
            ? JSON.convertValue(fields, new TypeReference<LinkedHashMap<String, Object>>() {})
            : new LinkedHashMap<>();
    var content = metadata.remove("_content");
    var vector = response.at("/embeddings" + item).valueStream().map(JsonNode::asDouble).toList();
    return new Item(
        response.at("/ids" + item).asText(),
        vector,
        metadata.isEmpty() ? null : metadata,
        content == null ? null : content.toString());
  }

  private static Object where(Filter filter) {
    if (!Set.of("eq", "ne", "gt", "gte", "lt", "lte", "in").contains(filter.operator()))
      throw new IllegalArgumentException("Invalid filter operator");
    return Map.of(filter.field(), Map.of("$" + filter.operator(), filter.value()));
  }

  public List<Hit> query(Query query) throws IOException {
    var collection = collection(query.collection());
    var metric =
        Metric.valueOf(collection.at("/metadata/_mol_metric").asText(defaultMetric.name()));
    var body = new HashMap<String, Object>();
    body.put("query_embeddings", List.of(query.embedding()));
    body.put("n_results", Objects.requireNonNullElse(query.topK(), 10));
    body.put("include", List.of("embeddings", "metadatas", "distances"));
    if (query.filter() != null && !query.filter().isEmpty()) {
      var where = query.filter().stream().map(Chroma::where).toList();
      body.put("where", where.size() == 1 ? where.getFirst() : Map.of("$and", where));
    }
    var result = service.request("POST", endpoint(collection, "query"), body);
    var hits = new ArrayList<Hit>();
    for (int i = 0; i < result.at("/ids/0").size(); i++) {
      var distance = result.at("/distances/0/" + i);
      if (!distance.isNumber()) continue;
      double score =
          switch (metric) {
            case cosine -> 1 - distance.asDouble();
            case euclidean -> 1 / (1 + distance.asDouble());
            case inner_product -> 0d - distance.asDouble();
          };
      if (query.minScore() == null || score >= query.minScore())
        hits.add(new Hit(item(result, i, true), score));
    }
    return List.copyOf(hits);
  }

  public List<Item> fetch(String collection, List<String> ids) throws IOException {
    if (ids.isEmpty()) return List.of();
    var result =
        service.request(
            "POST",
            endpoint(collection(collection), "get"),
            Map.of("ids", ids, "include", List.of("embeddings", "metadatas")));
    return java.util.stream.IntStream.range(0, result.required("ids").size())
        .mapToObj(i -> item(result, i, false))
        .toList();
  }

  public void delete(String collection, List<String> ids) throws IOException {
    if (!ids.isEmpty())
      service.request("POST", endpoint(collection(collection), "delete"), Map.of("ids", ids));
  }
}
