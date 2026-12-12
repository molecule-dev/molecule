package dev.molecule;

import com.fasterxml.jackson.annotation.JsonInclude;
import java.io.IOException;
import java.util.*;

public final class SemanticSearch {
  private final Provider<Embeddings> embeddings;
  private final Provider<VectorStore> vectors;

  public SemanticSearch(BondRegistry registry) {
    embeddings = new Provider<>(registry, Provider.Category.AI_EMBEDDINGS, Embeddings.class);
    vectors = new Provider<>(registry, Provider.Category.AI_VECTOR_STORE, VectorStore.class);
  }

  public record Document(String id, String text, Map<String, ?> metadata) {}

  public record Indexed(int indexed, int dimension) {}

  public record Search(
      String collection,
      String query,
      Integer topK,
      List<VectorStore.Filter> filter,
      Double minScore,
      String model) {}

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record Result(String id, double score, Map<String, ?> metadata, String content) {}

  public Indexed indexDocuments(String collection, List<Document> documents, String model)
      throws IOException {
    if (documents.isEmpty()) return new Indexed(0, 0);
    var embed = embeddings.requireProvider();
    var store = vectors.requireProvider();
    var texts = documents.stream().map(Document::text).toList();
    var values =
        model != null && !model.isEmpty()
            ? embed.embed(new Embeddings.Params(texts, model, null, null, null)).embeddings()
            : embed.embedDocuments(texts);
    int dimension = values.getFirst().size();
    if (!store.listCollections().contains(collection))
      store.createCollection(collection, dimension, VectorStore.Metric.cosine);
    var rows = new ArrayList<VectorStore.Item>();
    for (int i = 0; i < documents.size(); i++) {
      var doc = documents.get(i);
      rows.add(new VectorStore.Item(doc.id(), values.get(i), doc.metadata(), doc.text()));
    }
    store.upsert(collection, rows);
    return new Indexed(documents.size(), dimension);
  }

  public List<Result> search(Search input) throws IOException {
    var embed = embeddings.requireProvider();
    var store = vectors.requireProvider();
    var value =
        input.model() != null && !input.model().isEmpty()
            ? embed
                .embed(
                    new Embeddings.Params(List.of(input.query()), input.model(), null, null, null))
                .embeddings()
                .getFirst()
            : embed.embedQuery(input.query());
    return store
        .query(
            new VectorStore.Query(
                input.collection(), value, input.topK(), input.filter(), input.minScore()))
        .stream()
        .map(
            h ->
                new Result(h.record().id(), h.score(), h.record().metadata(), h.record().content()))
        .toList();
  }

  public void removeDocuments(String collection, List<String> ids) throws IOException {
    vectors.requireProvider().delete(collection, ids);
  }
}
