package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import java.util.*;
import org.junit.jupiter.api.Test;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;
import org.springframework.core.env.*;

class LlmRegistrationTest {
  @Test
  void selectTasks() {
    try (var context = new AnnotationConfigApplicationContext()) {
      context
          .getEnvironment()
          .getPropertySources()
          .addFirst(
              new MapPropertySource(
                  "test",
                  Map.of(
                      "molecule.ai",
                      "openai",
                      "OPENAI_API_KEY",
                      "fixture",
                      "molecule.ai-vector-store",
                      "memory",
                      "molecule.ai-embeddings",
                      "openai",
                      "molecule.ai-classification.llm",
                      "true",
                      "molecule.ai-rag.llm",
                      "true",
                      "molecule.ai-summarization.llm",
                      "true",
                      "molecule.ai-translation",
                      "llm")));
      context.register(BondConfiguration.class, ProviderConfiguration.class);
      context.refresh();
      var registry = context.getBean(BondRegistry.class);
      assertEquals("llm", LlmTasks.classifiers(registry).requireProvider().name());
      assertEquals("llm", LlmTasks.retrieval(registry).requireProvider().name());
      assertEquals("llm", Summarization.providers(registry).requireProvider().name());
      assertEquals("llm", Translation.providers(registry).requireProvider().name());
    }
  }

  @Test
  void textOnly() {
    try (var context = new AnnotationConfigApplicationContext()) {
      context
          .getEnvironment()
          .getPropertySources()
          .addFirst(
              new MapPropertySource(
                  "test",
                  Map.of(
                      "molecule.ai",
                      "openai",
                      "OPENAI_API_KEY",
                      "fixture",
                      "molecule.ocr",
                      "llm",
                      "molecule.ai-decisions.llm",
                      "true",
                      "molecule.ai-classification.llm",
                      "true",
                      "molecule.ai-summarization.llm",
                      "true",
                      "molecule.ai-translation",
                      "llm")));
      context.register(BondConfiguration.class, ProviderConfiguration.class);
      context.refresh();
      var registry = context.getBean(BondRegistry.class);
      assertEquals("llm", LlmTasks.classifiers(registry).requireProvider().name());
      assertEquals("llm", Summarization.providers(registry).requireProvider().name());
      assertEquals("llm", Translation.providers(registry).requireProvider().name());
      assertEquals("llm", Ocr.providers(registry).requireProvider().name());
      assertEquals("llm", Decisions.providers(registry).requireProvider().name());
      assertTrue(registry.get("ai-vector-store", VectorStore.class).isEmpty());
      assertTrue(registry.get("ai-embeddings", Embeddings.class).isEmpty());
    }
  }
}
