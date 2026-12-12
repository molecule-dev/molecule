package dev.molecule;

import static dev.molecule.AiStructured.*;

import com.fasterxml.jackson.annotation.JsonInclude;
import java.io.IOException;
import java.util.*;
import java.util.stream.*;

public final class RagQa {
  public record ChunkOptions(Integer maxChars, Integer overlap, Boolean preferParagraphs) {}

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record Source(String id, String text, double score, Map<String, ?> metadata) {}

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record Answer(String answer, List<Source> sources, Integer contextTokens) {}

  public record Question(
      String collection,
      String question,
      Integer topK,
      List<VectorStore.Filter> filter,
      String promptTemplate,
      String model,
      Double temperature) {}

  private final Provider<Embeddings> embeddings;
  private final Provider<VectorStore> vectors;
  private final BondRegistry registry;

  public RagQa(BondRegistry registry) {
    this.registry = registry;
    embeddings = new Provider<>(registry, Provider.Category.AI_EMBEDDINGS, Embeddings.class);
    vectors = new Provider<>(registry, Provider.Category.AI_VECTOR_STORE, VectorStore.class);
  }

  public static List<String> chunkText(String text, ChunkOptions options) {
    if (options == null) options = new ChunkOptions(null, null, null);
    int max = Objects.requireNonNullElse(options.maxChars(), 1000),
        overlap = Objects.requireNonNullElse(options.overlap(), 200);
    if (text.length() <= max) return List.of(text);
    if (max <= 0) throw new IllegalArgumentException("Expected a positive chunk size");
    var result = new ArrayList<String>();
    int cursor = 0;
    while (cursor < text.length()) {
      int end = (int) Math.min((long) cursor + max, text.length());
      if (end < text.length()) {
        int para =
            Boolean.FALSE.equals(options.preferParagraphs()) ? -1 : text.lastIndexOf("\n\n", end);
        int sentence =
            Math.max(
                text.lastIndexOf(". ", end),
                Math.max(text.lastIndexOf("! ", end), text.lastIndexOf("? ", end)));
        if (para > cursor + max / 2d) end = para;
        else if (sentence > cursor + max / 2d) end = sentence + 1;
      }
      var chunk = text.substring(cursor, end).strip();
      if (!chunk.isEmpty()) result.add(chunk);
      if (end >= text.length()) break;
      cursor = (int) Math.min(text.length(), Math.max((long) end - overlap, cursor + 1));
    }
    return List.copyOf(result);
  }

  public List<String> indexDocument(
      String collection,
      String documentId,
      String text,
      Map<String, ?> metadata,
      ChunkOptions options)
      throws IOException {
    var embed = embeddings.requireProvider();
    var store = vectors.requireProvider();
    var chunks = chunkText(text, options);
    if (chunks.isEmpty()) return List.of();
    var values = embed.embedDocuments(chunks);
    var records = new ArrayList<VectorStore.Item>();
    for (int i = 0; i < chunks.size(); i++) {
      var fields = new LinkedHashMap<String, Object>();
      if (metadata != null) fields.putAll(metadata);
      fields.put("document_id", documentId);
      fields.put("chunk_index", i);
      records.add(
          new VectorStore.Item(documentId + "::" + i, values.get(i), fields, chunks.get(i)));
    }
    store.upsert(collection, records);
    return records.stream().map(VectorStore.Item::id).toList();
  }

  public void deleteDocument(String collection, String documentId, Integer maxChunks)
      throws IOException {
    vectors
        .requireProvider()
        .delete(
            collection,
            IntStream.range(0, Objects.requireNonNullElse(maxChunks, 1000))
                .mapToObj(i -> documentId + "::" + i)
                .toList());
  }

  public List<Source> retrieve(
      String collection, String query, Integer topK, List<VectorStore.Filter> filter)
      throws IOException {
    var embed = embeddings.requireProvider();
    var store = vectors.requireProvider();
    var hits =
        store.query(
            new VectorStore.Query(
                collection,
                embed.embedQuery(query),
                Objects.requireNonNullElse(topK, 5),
                filter,
                null));
    return hits.stream()
        .map(
            h ->
                new Source(
                    h.record().id(),
                    Objects.requireNonNullElse(h.record().content(), ""),
                    h.score(),
                    h.record().metadata()))
        .toList();
  }

  public Answer answerQuestion(Question opts) throws IOException {
    var sources = retrieve(opts.collection(), opts.question(), opts.topK(), opts.filter());
    if (sources.isEmpty())
      return new Answer("I don't know based on the provided sources.", List.of(), null);
    var context =
        IntStream.range(0, sources.size())
            .mapToObj(i -> "[" + (i + 1) + "] " + sources.get(i).text())
            .collect(Collectors.joining("\n\n"));
    var template =
        Objects.requireNonNullElse(
            opts.promptTemplate(), PROMPTS.required("DEFAULT_GROUND_PROMPT").textValue());
    String prompt =
        template.replace("{{CONTEXT}}", context).replace("{{QUESTION}}", opts.question());
    String answer =
        chat(
            new Ai(registry).requireProvider(),
            prompt,
            opts.model(),
            Objects.requireNonNullElse(opts.temperature(), 0.2),
            false);
    return new Answer(answer, sources, Math.round(context.length() / 4f));
  }
}
