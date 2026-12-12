package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import java.util.Map;
import org.junit.jupiter.api.Test;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;
import org.springframework.context.annotation.Import;
import org.springframework.core.env.MapPropertySource;

class ModulesTest {
  @Import({ModuleRegistrar.class, BondConfiguration.class})
  static class Modules {}

  @Test
  void injectCatalog() {
    var names = ModuleRegistrar.catalog();
    assertFalse(names.isEmpty());
    try (var context = new AnnotationConfigApplicationContext()) {
      context
          .getEnvironment()
          .getPropertySources()
          .addFirst(
              new MapPropertySource("test", Map.of("molecule.modules", String.join(",", names))));
      context.register(Modules.class);
      context.refresh();
      for (var name : names) assertNotNull(context.getBean(name), name);
      assertEquals(
          "hello-world", context.getBean(ModuleRegistrar.Slugifier.class).slugify("Hello World"));
      assertFalse(
          context
              .getBean("@molecule/api-locales-cache", LocaleCatalog.class)
              .languages()
              .isEmpty());
      var cache = context.getBean(CacheService.class);
      assertFalse(cache.hasProvider());
      try (var memory = new MemoryCache()) {
        context.getBean(BondRegistry.class).bond("cache", memory);
        assertSame(memory, cache.getProvider());
      }
    }
  }
}
