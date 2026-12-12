package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import com.fasterxml.jackson.datatype.jsr310.JavaTimeModule;
import java.time.*;
import java.util.*;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

class RoomMembershipTest {
  @TempDir java.nio.file.Path temp;

  private static class Time extends Clock {
    long now;

    public Instant instant() {
      return Instant.ofEpochMilli(now);
    }

    public ZoneId getZone() {
      return ZoneOffset.UTC;
    }

    public Clock withZone(ZoneId zone) {
      return Clock.fixed(instant(), zone);
    }
  }

  @Test
  void publishedRooms() throws Exception {
    var p =
        new ProcessBuilder("node", "../reference/membership.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var json =
        new ObjectMapper()
            .registerModule(new JavaTimeModule())
            .disable(SerializationFeature.WRITE_DATES_AS_TIMESTAMPS);
    var data = json.readTree(p.getInputStream());
    assertEquals(0, p.waitFor());
    var clock = new Time();
    var registry = new BondRegistry();
    var jdbc =
        new JdbcResourceStore(
            new DriverManagerDataSource("jdbc:sqlite:" + temp.resolve("test.sqlite")));
    jdbc.installMembership();
    new Database(registry).setPool(jdbc);
    new Database(registry).setStore(jdbc);
    var service = new RoomMembership(registry, clock);
    var messages = new ArrayList<Object>();
    var seen = new ArrayList<Object>();
    var receiver = new java.util.concurrent.atomic.AtomicReference<Realtime.MessageHandler>();
    var rt =
        (Realtime.Provider)
            java.lang.reflect.Proxy.newProxyInstance(
                getClass().getClassLoader(),
                new Class<?>[] {Realtime.Provider.class},
                (proxy, m, args) -> {
                  switch (m.getName()) {
                    case "onMessage" -> receiver.set((Realtime.MessageHandler) args[0]);
                    case "broadcast" -> {
                      messages.add(Map.of("channel", args[0], "kind", args[1], "data", args[2]));
                      receiver.get().handle((String) args[0], "client", (String) args[1], args[2]);
                    }
                    default -> throw new AssertionError(m);
                  }
                  return null;
                });
    new Realtime(registry).setProvider(rt);
    var a = service.subscribe("X", e -> seen.add(List.of("a", e)));
    var b = service.subscribe("X", e -> seen.add(List.of("b", e)));
    assertEquals(207, data.get("rows").size());
    for (var row : data.get("rows")) {
      clock.now = row.get("time").asLong();
      var args = row.get("args");
      var id = args.get(0).asText();
      var user = args.path(1).asText(null);
      var role = args.path(2).asText(null);
      try {
        Object result =
            switch (row.get("method").asText()) {
              case "createRoom" ->
                  service.createRoom(json.treeToValue(args.get(0), RoomMembership.Create.class));
              case "joinRoom" -> service.joinRoom(id, user, role);
              case "listMembers" -> service.listMembers(id);
              case "leaveRoom" -> {
                service.leaveRoom(id, user);
                yield null;
              }
              case "closeRoom" -> {
                service.closeRoom(id);
                yield null;
              }
              case "assertCanAct" -> service.assertCanAct(id, user, role);
              case "broadcast" -> {
                var opts = args.get(1);
                var event =
                    service.broadcast(
                        id,
                        opts.get("kind").asText(),
                        json.treeToValue(opts.get("payload"), Object.class),
                        null);
                if (event.kind().equals("update")) {
                  a.run();
                  a.run();
                }
                if (event.kind().equals("next")) {
                  receiver.get().handle(RoomMembership.channelFor(id), "other", "raw", 42);
                  b.run();
                }
                yield event;
              }
              default -> throw new AssertionError();
            };
        assertFalse(row.has("error"), row::toString);
        if (result != null) assertEquals(row.get("value"), json.valueToTree(result));
        else assertFalse(row.has("value"));
      } catch (RoomMembership.RoomError | IllegalArgumentException ex) {
        assertEquals(row.path("error").asText(), ex.getMessage());
        assertEquals(
            row.path("name").asText(),
            ex instanceof RoomMembership.RoomError ? ex.getClass().getSimpleName() : "Error");
      }
    }
    assertEquals(data.get("messages"), json.valueToTree(messages));
    assertEquals(data.get("seen"), json.valueToTree(seen));
  }
}
