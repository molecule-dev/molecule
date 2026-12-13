package dev.molecule;

import java.util.*;

public final class MemoryVectors implements VectorStore {
  private record Index(int dimension, Metric metric, Map<String, Item> records) {}

  private final Map<String, Index> indexes = new TreeMap<>();

  public String name() {
    return "memory";
  }

  public synchronized void createCollection(String name, int dimension, Metric metric) {
    var old = indexes.get(name);
    if (old != null && old.dimension() != dimension)
      throw new IllegalArgumentException(
          "Collection \""
              + name
              + "\" already exists with dimension "
              + old.dimension()
              + ", cannot recreate with dimension "
              + dimension);
    indexes.putIfAbsent(
        name,
        new Index(
            dimension, Objects.requireNonNullElse(metric, Metric.cosine), new LinkedHashMap<>()));
  }

  public synchronized void deleteCollection(String name) {
    indexes.remove(name);
  }

  public synchronized List<String> listCollections() {
    return List.copyOf(indexes.keySet());
  }

  private Index require(String name) {
    var index = indexes.get(name);
    if (index == null)
      throw new IllegalArgumentException("Collection \"" + name + "\" does not exist");
    return index;
  }

  public synchronized void upsert(String collection, List<Item> records) {
    var index = require(collection);
    for (var item : records)
      if (item.embedding().size() != index.dimension())
        throw new IllegalArgumentException(
            "Embedding for record \""
                + item.id()
                + "\" has length "
                + item.embedding().size()
                + ", expected "
                + index.dimension()
                + " for collection \""
                + collection
                + "\"");
    records.forEach(r -> index.records().put(r.id(), r));
  }

  private static boolean same(Object a, Object b) {
    return a instanceof Number x && b instanceof Number y
        ? x.doubleValue() == y.doubleValue()
        : Objects.equals(a, b);
  }

  static boolean matches(Map<String, ?> metadata, Filter filter) {
    if (metadata == null || !metadata.containsKey(filter.field())) return false;
    var actual = metadata.get(filter.field());
    var value = filter.value();
    return switch (filter.operator()) {
      case "eq" -> same(actual, value);
      case "ne" -> !same(actual, value);
      case "in" -> value instanceof List<?> list && list.stream().anyMatch(v -> same(actual, v));
      case "gt" -> actual instanceof Number n && n.doubleValue() > ((Number) value).doubleValue();
      case "lt" -> actual instanceof Number n && n.doubleValue() < ((Number) value).doubleValue();
      case "gte" -> actual instanceof Number n && n.doubleValue() >= ((Number) value).doubleValue();
      case "lte" -> actual instanceof Number n && n.doubleValue() <= ((Number) value).doubleValue();
      default ->
          throw new IllegalArgumentException(
              "Unsupported filter operator: \"" + filter.operator() + "\"");
    };
  }

  private static double dot(List<Double> a, List<Double> b) {
    double sum = 0;
    for (int i = 0; i < a.size(); i++) sum += a.get(i) * b.get(i);
    return sum;
  }

  private static double score(List<Double> a, List<Double> b, Metric metric) {
    if (a.size() > b.size()) return Double.NaN;
    return switch (metric) {
      case inner_product -> dot(a, b);
      case cosine -> {
        double magnitude = Math.sqrt(dot(a, a)) * Math.sqrt(dot(b, b));
        yield ((magnitude == 0 ? 0 : dot(a, b) / magnitude) + 1) / 2;
      }
      case euclidean -> {
        double sum = 0;
        for (int i = 0; i < a.size(); i++) {
          double d = a.get(i) - b.get(i);
          sum += d * d;
        }
        yield 1 / (1 + Math.sqrt(sum));
      }
    };
  }

  public synchronized List<Hit> query(Query q) {
    var index = require(q.collection());
    var hits = new ArrayList<Hit>();
    for (var item : index.records().values()) {
      if (q.filter() != null && !q.filter().stream().allMatch(f -> matches(item.metadata(), f)))
        continue;
      double value = score(q.embedding(), item.embedding(), index.metric());
      if (q.minScore() != null && value < q.minScore()) continue;
      hits.add(new Hit(item, value));
    }
    hits.sort(Comparator.comparingDouble(Hit::score).reversed());
    int n = Objects.requireNonNullElse(q.topK(), 10);
    return List.copyOf(
        hits.subList(0, n < 0 ? Math.max(0, hits.size() + n) : Math.min(n, hits.size())));
  }

  public synchronized List<Item> fetch(String collection, List<String> ids) {
    var index = indexes.get(collection);
    return index == null
        ? List.of()
        : ids.stream().map(index.records()::get).filter(Objects::nonNull).toList();
  }

  public synchronized void delete(String collection, List<String> ids) {
    var index = indexes.get(collection);
    if (index != null) ids.forEach(index.records()::remove);
  }
}
