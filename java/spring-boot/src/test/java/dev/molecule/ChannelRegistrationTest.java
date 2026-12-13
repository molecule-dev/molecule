package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import java.util.*;
import org.junit.jupiter.api.Test;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;
import org.springframework.core.env.*;

class ChannelRegistrationTest {
  @Test
  void optionalChannels() {
    var names = List.of("discord", "messenger", "slack", "telegram", "whatsapp", "capture");
    for (String name : names) {
      try (var context = new AnnotationConfigApplicationContext()) {
        var values = new LinkedHashMap<String, Object>();
        for (var channel : names) values.put("molecule.channel." + channel, true);
        values.put("molecule.channel", name);
        context
            .getEnvironment()
            .getPropertySources()
            .addFirst(new MapPropertySource("test", values));
        context.register(BondConfiguration.class, ProviderConfiguration.class);
        context.refresh();
        var providers = MessagingChannel.providers(context.getBean(BondRegistry.class));
        assertEquals(Set.copyOf(names), providers.getAllProviders().keySet());
        assertSame(providers.requireProviderByName(name), providers.requireProvider());
        assertEquals(name, providers.requireProvider().name());
      }
    }
    try (var context =
        new AnnotationConfigApplicationContext(
            BondConfiguration.class, ProviderConfiguration.class)) {
      assertFalse(
          context
              .getBean(BondRegistry.class)
              .get("channel", MessagingChannel.Provider.class)
              .isPresent());
    }
  }
}
