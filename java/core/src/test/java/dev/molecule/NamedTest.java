package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import java.util.*;
import java.util.function.Supplier;
import org.junit.jupiter.api.Test;

class NamedTest {
  private static Object attempt(Supplier<?> fn) {
    try {
      return fn.get();
    } catch (IllegalStateException error) {
      return List.of(
          error.getMessage(), error.getCause() == null ? "" : error.getCause().getMessage());
    }
  }

  @Test
  void publishedNamedProviders() throws Exception {
    var client =
        new ProcessBuilder("node", "../reference/named.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var mapper = new ObjectMapper();
    var reference = mapper.readTree(client.getInputStream());
    assertEquals(0, client.waitFor());
    assertEquals(7, reference.size());
    for (var category : NamedProviders.Category.values()) {
      var registry = new BondRegistry();
      var api = new NamedProviders<>(registry, category, String.class);
      String key = category.key();
      var rows = mapper.createArrayNode();
      Runnable snapshot =
          () -> {
            var row =
                new ArrayList<>(
                    Arrays.asList(
                        api.getProvider().orElse(null),
                        api.hasProvider(),
                        api.hasProvider("a"),
                        api.getProviderByName("a").orElse(null),
                        api.getAllProviders().keySet(),
                        attempt(api::requireProvider),
                        attempt(
                            () -> {
                              registry.validateBonds();
                              return true;
                            })));
            if (category == NamedProviders.Category.CHANNEL)
              row.add(attempt(() -> api.requireProviderByName("a")));
            rows.add(mapper.<JsonNode>valueToTree(row));
          };
      snapshot.run();
      registry.bond(key, "a", "direct");
      snapshot.run();
      registry.unbondAll(key);
      api.setProvider("a", "first");
      snapshot.run();
      api.setProvider("b", "second");
      assertEquals(
          api.getProvider(), new NamedProviders<>(registry, category, String.class).getProvider());
      snapshot.run();
      api.setProvider("explicit");
      snapshot.run();
      registry.unbond(key);
      snapshot.run();
      registry.unbond(key, "a");
      snapshot.run();
      assertEquals(reference.required(key), rows, key);
    }
  }
}
