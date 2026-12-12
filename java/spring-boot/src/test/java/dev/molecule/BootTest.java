package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import java.nio.file.Path;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.boot.*;
import org.springframework.boot.autoconfigure.EnableAutoConfiguration;
import org.springframework.context.annotation.Import;

class BootTest {
  @SpringBootConfiguration
  @EnableAutoConfiguration
  @Import(ResourceConfiguration.class)
  static class App {}

  @Test
  void assembledApplicationStarts(@TempDir Path temp) {
    try (var context =
        SpringApplication.run(
            App.class,
            "--server.address=127.0.0.1",
            "--server.port=0",
            "--SQLITE_PATH=" + temp.resolve("test.db"),
            "--molecule.queue=memory",
            "--molecule.monitoring=default",
            "--molecule.emails=resend",
            "--molecule.analytics=posthog",
            "--molecule.secrets=env",
            "--molecule.comments=true",
            "--molecule.realtime=true")) {
      var registry = context.getBean(BondRegistry.class);
      var monitor = new Monitoring(registry);
      monitor.getProvider().register(monitor.createDatabaseCheck(null, null));
      assertEquals(Monitoring.Status.operational, monitor.runAll().status());
      assertSame(
          context.getBean(ResourceStore.class), registry.require("database", ResourceStore.class));
      assertSame(
          context.getBean(MessageQueue.class), registry.require("queue", MessageQueue.class));
      assertNotNull(registry.require("emails", RemoteBonds.Emails.class));
      assertNotNull(registry.require("analytics", RemoteBonds.Analytics.class));
      assertNotNull(registry.require("secrets", RemoteBonds.Secrets.class));
      assertNotNull(context.getBean(CommentRoutes.class));
      assertNotNull(context.getBean(RealtimeConfiguration.class));
    }
  }
}
