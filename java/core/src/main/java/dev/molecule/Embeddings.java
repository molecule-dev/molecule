package dev.molecule;

import java.io.IOException;
import java.util.*;

public interface Embeddings {
  record Params(
      List<String> input, String model, Integer dimensions, String task, String inputType) {}

  record Usage(int promptTokens, int totalTokens) {}

  record Result(List<List<Double>> embeddings, String model, Usage usage) {}

  String name();

  Result embed(Params params) throws IOException;

  default List<Double> embedQuery(String text) throws IOException {
    return embed(new Params(List.of(text), null, null, null, null)).embeddings().getFirst();
  }

  default List<List<Double>> embedDocuments(List<String> texts) throws IOException {
    return embed(new Params(texts, null, null, null, null)).embeddings();
  }
}
