package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import java.net.URI;
import java.util.*;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;

class VectorServicesTest {
  @Test
  @EnabledIfEnvironmentVariable(named = "MOLECULE_JAVA_POSTGRES", matches = "true")
  void publishedPgvector() throws Exception {
    var env = new org.springframework.core.env.StandardEnvironment();
    env.getPropertySources()
        .addFirst(
            new org.springframework.core.env.MapPropertySource(
                "test", Map.of("molecule.database", "postgresql")));
    var source = new ResourceConfiguration().database(env);
    String prefix = "test_" + UUID.randomUUID().toString().replace("-", "") + "_";
    var store = new PgVectors(source, "public", prefix, VectorStore.Metric.cosine);
    try {
      compare(store, prefix);
    } finally {
      new org.springframework.jdbc.core.JdbcTemplate(source)
          .execute("DROP TABLE IF EXISTS public." + prefix + "collections");
    }
  }

  @Test
  @EnabledIfEnvironmentVariable(named = "MOLECULE_JAVA_SERVICES", matches = "true")
  void publishedChroma() throws Exception {
    var prefix = "test_" + UUID.randomUUID() + "_";
    var store =
        new Chroma(
            URI.create(System.getenv("CHROMA_URL")),
            "default_tenant",
            "default_database",
            prefix,
            VectorStore.Metric.cosine,
            null);
    compare(store, prefix);
  }

  private static void compare(VectorStore store, String prefix) throws Exception {
    var mapper = new ObjectMapper();
    try {
      for (var metric : VectorStore.Metric.values()) {
        store.createCollection(metric.name(), 2, metric);
        store.upsert(
            metric.name(),
            List.of(
                new VectorStore.Item(
                    "java",
                    List.of(1d, 0d),
                    Map.of("n", 1, "active", true, "ignored", List.of("x")),
                    "Java 世界")));
      }
      var process =
          new ProcessBuilder("node", "../reference/vector-services.mjs", prefix, store.name())
              .redirectError(ProcessBuilder.Redirect.INHERIT)
              .start();
      var data = mapper.readTree(process.getInputStream());
      assertEquals(0, process.waitFor());
      if (store instanceof PgVectors)
        assertEquals(
            data.required("limits"),
            mapper.valueToTree(
                java.util.stream.DoubleStream.of(0, 1.9, -1, 10001, Double.POSITIVE_INFINITY)
                    .mapToInt(PgVectors::clampTopK)
                    .toArray()));
      assertEquals(store.name(), data.required("name").textValue());
      assertEquals(data.required("collections"), mapper.valueToTree(store.listCollections()));
      assertEquals(3, data.required("groups").size());
      for (var group : data.required("groups")) {
        String collection = group.required("collection").textValue();
        assertEquals(3, group.required("tests").size());
        for (var test : group.required("tests")) {
          var query = mapper.treeToValue(test.required("query"), VectorStore.Query.class);
          assertEquals(
              List.of(mapper.treeToValue(test.required("hits"), VectorStore.Hit[].class)),
              store.query(query));
        }
        var expected =
            List.of(mapper.treeToValue(group.required("fetched"), VectorStore.Item[].class));
        assertEquals(expected, store.fetch(collection, List.of("node", "java")));
        store.delete(collection, List.of("node", "java"));
        assertTrue(store.fetch(collection, List.of("node", "java")).isEmpty());
      }
    } finally {
      for (var name : store.listCollections()) store.deleteCollection(name);
    }
    assertTrue(store.listCollections().isEmpty());
  }
}
