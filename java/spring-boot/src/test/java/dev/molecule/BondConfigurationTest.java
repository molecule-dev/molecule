package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import org.junit.jupiter.api.Test;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;

class BondConfigurationTest {
  @Test
  void contextsOwnTheirRegistrations() {
    try (var first = context("one");
        var second = context("two")) {
      assertEquals("one", first.getBean(BondRegistry.class).require("example", String.class));
      assertEquals("two", second.getBean(BondRegistry.class).require("example", String.class));
    }
  }

  private AnnotationConfigApplicationContext context(String value) {
    var context = new AnnotationConfigApplicationContext();
    context.registerBean(
        BondConfiguration.Registration.class, () -> registry -> registry.bond("example", value));
    context.register(BondConfiguration.class);
    context.refresh();
    return context;
  }
}
