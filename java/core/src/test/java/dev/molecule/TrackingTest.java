package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import dev.molecule.ErrorTracking.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class TrackingTest {
  @Test
  void consoleAndFailures() throws Exception {
    var node =
        new ProcessBuilder("node", "../reference/tracking.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var mapper =
        new ObjectMapper()
            .setSerializationInclusion(
                com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL);
    var expected = mapper.readTree(node.getInputStream());
    assertEquals(0, node.waitFor());
    var registry = new BondRegistry();
    var api = new ErrorTracking(registry);
    var out = new ArrayList<Object>();
    var ids = new ArrayList<String>();
    registry.bond(
        "logger",
        (Logging.Logger)
            (level, args) -> {
              var fields = new HashMap<Object, Object>((Map<?, ?>) args[1]);
              if (fields.remove("eventId") instanceof String id) {
                assertEquals(4, UUID.fromString(id).version());
                ids.add(id);
              }
              if (fields.get("error") instanceof Exception e) fields.put("error", e.getMessage());
              out.add(List.of(level, args[0], fields));
            });
    out.add(api.hasProvider());
    out.add(api.getOptionalProvider().orElse(null));
    out.add(api.captureException("error", null));
    out.add(api.captureMessage("hello", null, null));
    out.add(api.flush(null));
    out.add(assertThrows(IllegalStateException.class, api::getProvider).getMessage());
    var provider = new ErrorTracking.Console(registry);
    api.setProvider(provider);
    out.add(api.hasProvider());
    out.add(api.getProvider() == provider);
    api.setUser(new User("u", null, null, null));
    for (var level :
        Arrays.asList(null, Level.fatal, Level.error, Level.warning, Level.info, Level.debug)) {
      assertEquals(api.captureMessage("message", level, null), ids.getLast());
    }
    assertEquals(
        api.captureException(
            "issue",
            new Context(
                Map.of("type", 1),
                new User("b", null, null, null),
                Map.of("active", true),
                new Request("GET", "/x", null, null))),
        ids.getLast());
    api.setUser(null);
    api.captureMessage("clear", null, null);
    out.add(api.flush(100L));
    assertEquals(8, new HashSet<>(ids).size());
    api.setProvider(
        new ErrorTracking.Provider() {
          public String captureException(Object e, Context context) {
            throw new IllegalStateException("offline");
          }

          public String captureMessage(String m, Level l, Context c) {
            throw new IllegalStateException("offline");
          }

          public void setUser(User user) {
            throw new IllegalStateException("offline");
          }

          public boolean flush(Long timeout) {
            throw new IllegalStateException("offline");
          }
        });
    api.setUser(null);
    var error = api.captureException("x", null);
    var msg = api.captureMessage("y", null, null);
    var flushed = api.flush(1L);
    out.add(error);
    out.add(msg);
    out.add(flushed);
    assertEquals(expected, mapper.valueToTree(out));
  }
}
