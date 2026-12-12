package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import java.io.*;
import java.nio.file.Path;
import java.util.*;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.function.Executable;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.web.context.WebServerApplicationContext;

class RealtimeContractTest {
  @TempDir Path temp;
  private final List<Object> rows = new ArrayList<>();

  private void failure(Executable fn) {
    rows.add(assertThrows(IOException.class, fn).getMessage());
  }

  @Test
  void publishedProtocol() throws Exception {
    var mapper = new ObjectMapper();
    var registry = new BondRegistry();
    var api = new Realtime(registry);
    rows.add(api.hasProvider());
    var error = assertThrows(IllegalStateException.class, api::getProvider);
    rows.add(List.of(error.getMessage(), error.getCause().getMessage()));
    List<String> registrations = new ArrayList<>();
    var rooms = new RealtimeConfiguration.Rooms();
    var provider =
        (Realtime.Provider)
            java.lang.reflect.Proxy.newProxyInstance(
                getClass().getClassLoader(),
                new Class<?>[] {Realtime.Provider.class},
                (proxy, method, args) -> {
                  if (method.getName().startsWith("on")) registrations.add(method.getName());
                  try {
                    return method.invoke(rooms, args);
                  } catch (java.lang.reflect.InvocationTargetException e) {
                    throw e.getCause();
                  }
                });
    api.onJoinRequest(req -> true);
    api.onMessage((room, id, event, data) -> {});
    api.onDisconnection((id, reason) -> {});
    api.onConnection((id, metadata) -> {});
    new Realtime(registry).setProvider(provider);
    api.registerJoinGuard(req -> true);
    api.registerMessage((room, id, event, data) -> {});
    api.registerConnection((id, metadata) -> {});
    api.registerDisconnection((id, reason) -> {});
    rows.add(api.hasProvider());
    rows.add(api.getProvider() == provider);
    rows.add(registrations);
    var id = api.createRoom("chat", new Realtime.RoomOptions(2, Map.of("version", 1), false)).id();
    api.createRoom("stored", new Realtime.RoomOptions(null, Map.of(), true));
    api.joinRoom(id, "a");
    api.joinRoom(id, "a");
    api.joinRoom(id, "b");
    rows.add(api.getRooms());
    rows.add(api.getPresence(id).stream().map(Realtime.PresenceInfo::clientId).toList());
    failure(() -> api.joinRoom(id, "b"));
    api.broadcast(id, "event", 1);
    api.leaveRoom(id, "b");
    api.leaveRoom(id, "a");
    rows.add(api.getRooms());
    failure(() -> api.getPresence(id));
    failure(() -> api.sendTo("a", "event", 1));
    failure(() -> api.broadcast(id, "event", 1));
    api.close();
    assertTrue(api.getRooms().isEmpty());
    try (var context =
        SpringApplication.run(
            BootTest.App.class,
            "--server.address=127.0.0.1",
            "--server.port=0",
            "--SQLITE_PATH=" + temp.resolve("test.db"),
            "--molecule.realtime=true")) {
      var live = new Realtime(context.getBean(BondRegistry.class));
      live.onJoinRequest(
          req -> !req.room().equals("private") && "ok".equals(req.auth().get("key")));
      live.onMessage(
          (room, client, event, data) -> {
            try {
              live.sendTo(client, "echo", Map.of("room", room, "event", event, "data", data));
            } catch (IOException e) {
              throw new UncheckedIOException(e);
            }
          });
      var port = ((WebServerApplicationContext) context).getWebServer().getPort();
      var process =
          new ProcessBuilder("node", "../reference/realtime.mjs", String.valueOf(port))
              .redirectError(ProcessBuilder.Redirect.INHERIT)
              .start();
      var output = process.getInputStream().readAllBytes();
      assertEquals(0, process.waitFor());
      assertEquals(mapper.readTree(output), mapper.<JsonNode>valueToTree(rows));
    }
  }
}
