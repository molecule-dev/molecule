package dev.molecule;

import com.fasterxml.jackson.databind.*;
import java.io.*;
import java.util.*;
import java.util.regex.*;

public final class LlmTasks {
  private final Ai ai;
  private final BondRegistry registry;
  private static final ObjectMapper JSON = new ObjectMapper();

  public LlmTasks(BondRegistry registry) {
    ai = new Ai(registry);
    this.registry = registry;
  }

  public record Classification(
      String text,
      List<String> labels,
      boolean multiLabel,
      String instructions,
      String model,
      String provider) {}

  public record Score(String label, double score) {}

  public record Classified(List<Score> labels, String top, Ai.Usage usage) {}

  public record Question(
      String collection,
      String query,
      Integer topK,
      List<VectorStore.Filter> filter,
      Double minScore,
      String model,
      String provider,
      String system) {}

  public record Answer(String answer, List<SemanticSearch.Result> sources, Ai.Usage usage) {}

  public interface Classifier {
    default String name() {
      return "llm";
    }

    Classified classify(Classification input) throws IOException;
  }

  public interface Rag {
    String name();

    SemanticSearch.Indexed ingest(
        String collection, List<SemanticSearch.Document> documents, String model)
        throws IOException;

    Answer query(Question input) throws IOException;

    void remove(String collection, List<String> ids) throws IOException;
  }

  public static NamedProviders<Rag> retrieval(BondRegistry registry) {
    return new NamedProviders<>(registry, NamedProviders.Category.AI_RAG, Rag.class);
  }

  public static NamedProviders<Classifier> classifiers(BondRegistry registry) {
    return new NamedProviders<>(
        registry, NamedProviders.Category.AI_CLASSIFICATION, Classifier.class);
  }

  public Classifier classifier() {
    return this::classify;
  }

  public Rag rag() {
    var search = new SemanticSearch(registry);
    return new Rag() {
      public String name() {
        return "llm";
      }

      public SemanticSearch.Indexed ingest(
          String collection, List<SemanticSearch.Document> documents, String model)
          throws IOException {
        return search.indexDocuments(collection, documents, model);
      }

      public Answer query(Question input) throws IOException {
        return answer(input, search);
      }

      public void remove(String collection, List<String> ids) throws IOException {
        search.removeDocuments(collection, ids);
      }
    };
  }

  Ai.Provider resolve(String name, String action) {
    if (name == null || name.isEmpty()) return ai.requireProvider();
    return ai.getProviderByName(name)
        .orElseThrow(
            () ->
                new IllegalStateException(
                    "AI provider \"" + name + "\" is not bonded. Bond it before " + action + "."));
  }

  record Output(String text, Ai.Usage usage) {}

  static Output complete(Ai.Provider model, Ai.Chat chat, String failure) throws IOException {
    var text = new StringBuilder();
    Ai.Usage usage = null;
    for (var event : model.chat(chat)) {
      switch (event) {
        case Ai.Text t -> text.append(t.content());
        case Ai.Done done -> usage = done.usage();
        case Ai.Error e ->
            throw new IOException(
                failure == null ? "AI summarization failed: " + e.message() : failure);
        case Ai.UsageEvent u -> usage = u.usage();
        case Ai.ThinkingEvent ignored -> {}
        case Ai.ToolUse ignored -> {}
        case Ai.ToolUseStart ignored -> {}
        case Ai.ToolInputDelta ignored -> {}
        case Ai.KeepAlive ignored -> {}
      }
    }
    return new Output(text.toString(), usage);
  }

  private static boolean present(String value) {
    return value != null && !value.isEmpty();
  }

  private Answer answer(Question input, SemanticSearch search) throws IOException {
    var hits =
        search.search(
            new SemanticSearch.Search(
                input.collection(),
                input.query(),
                Objects.requireNonNullElse(input.topK(), 5),
                input.filter(),
                input.minScore(),
                null));
    var model = resolve(input.provider(), "querying");
    var context = new StringJoiner("\n\n");
    var system = new StringJoiner("\n\n");
    system.add(
        "Answer the question using ONLY the provided context. Cite sources as [n]. If the context is insufficient, say so.");
    if (hits.isEmpty()) {
      system.add(
          "The context is empty — no relevant documents were retrieved. Tell the user you do not have information on that rather than guessing.");
      context.add("(no relevant documents were found)");
    } else
      for (int i = 0; i < hits.size(); i++)
        context.add("[" + (i + 1) + "] " + Objects.toString(hits.get(i).content(), ""));
    if (present(input.system())) system.add(input.system());
    var chat =
        new Ai.Chat(
            List.of(
                new Ai.Message("user", "Context:\n" + context + "\n\nQuestion: " + input.query())),
            system.toString(),
            input.model(),
            null);
    var out = complete(model, chat, "AI generation failed while producing a grounded answer");
    return new Answer(out.text(), hits, out.usage());
  }

  private static final Pattern FENCE =
      Pattern.compile("```(?:json)?\\s*(.*?)```", Pattern.CASE_INSENSITIVE | Pattern.DOTALL);

  private static IOException invalid() {
    return new IOException(
        "AI classification could not parse a JSON scores object from the model output: [redacted]");
  }

  private static JsonNode parse(String raw) throws IOException {
    var m = FENCE.matcher(raw);
    if (m.find() && !m.group(1).isEmpty()) raw = m.group(1);
    int start = raw.indexOf('{');
    if (start < 0) throw invalid();
    JsonNode parsed;
    try {
      parsed = JSON.readTree(raw.substring(start));
    } catch (IOException e) {
      throw invalid();
    }
    if (parsed == null || !parsed.path("scores").isObject()) throw invalid();
    return parsed.get("scores");
  }

  private static double score(JsonNode value) {
    if (value.isBoolean()) return value.booleanValue() ? 1 : 0;
    if (value.isArray() && value.size() == 1) value = value.get(0);
    double d = value.asDouble(0);
    return Double.isFinite(d) ? Math.max(0, Math.min(1, d)) : 0;
  }

  private Classified classify(Classification input) throws IOException {
    if (input.labels() == null || input.labels().isEmpty())
      throw new IllegalArgumentException(
          "classify() requires a non-empty `labels` array of candidate labels.");
    var model = resolve(input.provider(), "classifying");
    var system = new StringJoiner("\n");
    system
        .add("You are a strict text classifier.")
        .add(
            "Classify the text against ONLY the provided candidate labels — never invent new labels.")
        .add(
            input.multiLabel()
                ? "Multiple labels may apply; score each label independently."
                : "Exactly one label best applies; give the single best label the highest score.");
    if (present(input.instructions())) system.add("Additional guidance: " + input.instructions());
    system.add(
        "Respond with ONLY a JSON object of the form {\"scores\": {\"<label>\": <number between 0 and 1>, ...}} that includes EVERY candidate label. No preamble, no explanation, no code fences.");
    String user =
        "Candidate labels: "
            + JSON.writeValueAsString(input.labels())
            + "\n\nText to classify:\n"
            + input.text();
    var out =
        complete(
            model,
            new Ai.Chat(
                List.of(new Ai.Message("user", user)), system.toString(), input.model(), null, 0d),
            "The AI provider returned an error");
    var scores = parse(out.text());
    var labels =
        input.labels().stream()
            .map(label -> new Score(label, score(scores.path(label))))
            .sorted(Comparator.comparingDouble(Score::score).reversed())
            .toList();
    return new Classified(labels, labels.getFirst().label(), out.usage());
  }
}
