package dev.molecule;

import com.fasterxml.jackson.annotation.JsonInclude;
import java.io.IOException;
import java.util.*;

public interface VectorStore {
  enum Metric {
    cosine,
    euclidean,
    inner_product
  }

  @JsonInclude(JsonInclude.Include.NON_NULL)
  record Item(String id, List<Double> embedding, Map<String, ?> metadata, String content) {
    public Item {
      embedding = List.copyOf(embedding);
      if (metadata != null) metadata = Collections.unmodifiableMap(new LinkedHashMap<>(metadata));
    }
  }

  record Hit(Item record, double score) {}

  record Filter(String field, String operator, Object value) {}

  record Query(
      String collection,
      List<Double> embedding,
      Integer topK,
      List<Filter> filter,
      Double minScore) {}

  String name();

  void createCollection(String name, int dimension, Metric metric) throws IOException;

  void deleteCollection(String name) throws IOException;

  List<String> listCollections() throws IOException;

  void upsert(String collection, List<Item> records) throws IOException;

  List<Hit> query(Query query) throws IOException;

  List<Item> fetch(String collection, List<String> ids) throws IOException;

  void delete(String collection, List<String> ids) throws IOException;
}
