package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import java.util.*;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.function.Executable;

class ProviderAccessTest {
  private static void rejection(List<Object> values, Executable action) {
    var error = assertThrows(IllegalStateException.class, action);
    values.add(error.getMessage());
    values.add(error.getCause() == null ? "" : error.getCause().getMessage());
  }

  private record Example(String id) {}

  @Test
  void publishedProviderAccess() throws Exception {
    var process =
        new ProcessBuilder("node", "../reference/providers.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var json = new ObjectMapper();
    var reference = json.readTree(process.getInputStream());
    assertEquals(0, process.waitFor());
    assertEquals(Provider.Category.values().length, reference.size());
    for (var category : Provider.Category.values()) {
      var registry = new BondRegistry();
      var api = new Provider<>(registry, category, Example.class);
      var values = new ArrayList<Object>();
      values.add(api.hasProvider());
      values.add(api.getProvider().isEmpty());
      rejection(values, api::requireProvider);
      if (category == Provider.Category.CODE_SANDBOX) {
        rejection(values, () -> api.requireProvider("side"));
        api.setProvider(new Example("named"), "side");
        values.add(api.hasProvider("side"));
        values.add(api.requireProvider("side").id());
        values.add(api.hasProvider());
      }
      if (category != Provider.Category.PARACRINE) rejection(values, registry::validateBonds);
      else registry.validateBonds();
      var first = new Example("first");
      api.setProvider(first);
      registry.validateBonds();
      values.add(api.hasProvider());
      values.add(api.getProvider().orElseThrow() == first);
      values.add(registry.require(category.key(), Example.class) == first);
      registry.bond(category.key(), new Example("second"));
      values.add(api.requireProvider().id());
      registry.unbond(category.key());
      values.add(api.hasProvider());
      if (category == Provider.Category.PARACRINE) {
        values.add(Paracrine.PARACRINE_BOND_TYPE);
        values.add(Paracrine.PARACRINE_BROADCAST);
        values.add(Paracrine.PARACRINE_AGENT_ID.pattern());
        for (var input :
            Arrays.asList(
                "",
                "*",
                "X",
                "abc@de.f_1:foo-2",
                "-x",
                "é",
                "a".repeat(128),
                "b".repeat(129),
                123,
                null)) values.add(Paracrine.isParacrineAgentId(input));
      }
      var pkg = category.name().toLowerCase(Locale.ROOT).replace('_', '-');
      assertEquals(reference.required(pkg), json.valueToTree(values), pkg);
    }
  }
}
