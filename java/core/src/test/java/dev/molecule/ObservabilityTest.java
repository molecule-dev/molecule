package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import dev.molecule.Analytics.*;
import dev.molecule.Logging.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class ObservabilityTest {
  private void emit(Logger logger) {
    logger.trace("line", 3);
    logger.debug("line", 3);
    logger.info("line", 3);
    logger.warn("line", 3);
    logger.error("line", 3);
  }

  @Test
  void publishedObservability() throws Exception {
    var builder =
        new ProcessBuilder("node", "../reference/observability.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT);
    builder.environment().put("LOG_LEVEL", "INFO");
    var p = builder.start();
    var mapper = new ObjectMapper();
    var expected = mapper.readTree(p.getInputStream());
    assertEquals(0, p.waitFor());
    var registry = new BondRegistry();
    var logs = new ArrayList<Object>();
    Logger console = (level, args) -> logs.add(List.of(level, args[0], args[1]));
    var log = registry.getLogger(console, "INFO");
    var core = new Logging(registry, "INFO", console);
    var scoped = new Logging.LogLevel(console);
    logs.addAll(
        List.of(core.getLevel(), core.hasLogger(), Logging.consoleLogger() == Logging.CONSOLE));
    emit(log);
    var stdout = System.out;
    var stderr = System.err;
    var buffer = new java.io.ByteArrayOutputStream();
    try (var stream =
        new java.io.PrintStream(buffer, true, java.nio.charset.StandardCharsets.UTF_8)) {
      System.setOut(stream);
      System.setErr(stream);
      for (var level : Level.values()) {
        if (level == Level.silent) continue;
        buffer.reset();
        Logging.consoleLogger().log(level, "line", 3);
        String line =
            buffer
                .toString(java.nio.charset.StandardCharsets.UTF_8)
                .lines()
                .findFirst()
                .orElseThrow();
        assertEquals("line 3", line);
        if (level == Level.trace)
          assertTrue(buffer.toString(java.nio.charset.StandardCharsets.UTF_8).contains("Trace"));
        logs.add(List.of(level, line.substring(0, 4), Integer.parseInt(line.substring(5))));
      }
    } finally {
      System.setOut(stdout);
      System.setErr(stderr);
    }

    core.setLogger((level, args) -> logs.add(List.of("bond", level, args[0], args[1])));
    logs.add(core.hasLogger());
    for (var level : Level.values()) {
      core.setLevel(level);
      logs.add(core.getLevel());
      emit(core.logger());
      scoped.setLevel(level);
      logs.add(scoped.getLevel());
      emit(scoped.provider());
    }
    emit(log);
    core.resetLogger();
    logs.addAll(List.of(core.hasLogger(), registry.isBonded("logger")));
    var first = scoped.createLogger("one", Level.warn);
    var second = scoped.createLogger("two", null);
    emit(first);
    emit(second);
    scoped.createLogger("one", Level.error);
    emit(first);
    assertEquals(expected.required("logs"), mapper.valueToTree(logs));
    var events = new ArrayList<Object>();
    var api = new Analytics(registry);
    var proxy = registry.getAnalytics();
    var event = new Event("started", null, null, null, null);
    proxy.track(event);
    events.add(api.hasProvider());
    events.add(assertThrows(IllegalStateException.class, api::getProvider).getMessage());
    class Recording implements Sink {
      public void identify(User user) {
        events.add(user.userId());
      }

      public void track(Event current) {
        events.add(Arrays.asList(current.name(), current.properties()));
      }

      public void page(Page view) {
        events.add(view.path());
      }
    }
    var sink = new Recording();
    api.setProvider(sink);
    events.add(api.getProvider() == sink);
    events.add(api.hasProvider());
    proxy.track(event);
    api.identify(new User("abc", null, null, null));
    api.page(new Page(null, null, null, null, null, "/home", null, null));
    api.reset();
    api.flush();
    events.add(
        assertThrows(UnsupportedOperationException.class, () -> api.group("team", null))
            .getMessage());
    api.setProvider(
        new Recording() {
          @Override
          public void group(String id, Map<String, Object> traits) {
            events.add(List.of(id, traits));
          }

          @Override
          public void reset() {
            events.add("reset");
          }

          @Override
          public void flush() {
            events.add("flush");
          }
        });
    api.group("team", Map.of("name", "staff"));
    api.reset();
    api.flush();
    for (Object error :
        new Object[] {"offline", "again", Map.of("name", "Unavailable"), null, null})
      api.trackBondFailure("cache", "read", error, "x".repeat(510));
    api.resetBondFailureThrottleForTests();
    api.trackBondFailure("cache", "read", "again", "x".repeat(510));
    registry.reset();
    proxy.track(event);
    events.add(registry.config());
    registry.configure(null, true);
    events.add(registry.config());
    assertEquals(expected.required("events"), mapper.valueToTree(events));
  }
}
