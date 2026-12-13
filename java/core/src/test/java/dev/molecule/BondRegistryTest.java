package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.Test;

class BondRegistryTest {
  @Test
  void publishedRegistryContract() throws Exception {
    var process =
        new ProcessBuilder("node", "../reference/bond.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    assertTrue(process.waitFor(20, TimeUnit.SECONDS));
    assertEquals(0, process.exitValue());
    var expected =
        new String(process.getInputStream().readAllBytes(), StandardCharsets.UTF_8)
            .lines()
            .toList();
    var actual = new ArrayList<String>();
    var registry = new BondRegistry();
    registry.expectBond("database");
    registry.expectBond("ai");
    registry.bond("ai", "local", "first");
    actual.add(assertThrows(IllegalStateException.class, registry::validateBonds).getMessage());
    actual.add(
        assertThrows(IllegalStateException.class, () -> registry.require("database", String.class))
            .getMessage());
    actual.add(
        assertThrows(
                IllegalStateException.class, () -> registry.require("ai", "absent", String.class))
            .getMessage());
    registry.bond("ai", "default");
    registry.bond("database", "sqlite");
    registry.validateBonds();
    registry.strict(true);
    actual.add(
        assertThrows(IllegalStateException.class, () -> registry.bond("ai", "replacement"))
            .getMessage());
    actual.add(
        assertThrows(IllegalStateException.class, () -> registry.bond("ai", "local", "second"))
            .getMessage());
    actual.add(registry.require("ai", String.class));
    actual.add(registry.require("ai", "local", String.class));
    actual.add(String.valueOf(registry.unbond("ai", "local")));
    actual.add(String.valueOf(registry.unbond("ai", "local")));
    registry.reset();
    actual.add(assertThrows(IllegalStateException.class, registry::validateBonds).getMessage());
    assertEquals(expected, actual);
  }
}
