package dev.molecule;

import com.fasterxml.jackson.databind.*;
import dev.molecule.Realtime.*;
import java.io.IOException;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.*;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.function.BiConsumer;
import org.springframework.context.annotation.*;
import org.springframework.web.socket.*;
import org.springframework.web.socket.config.annotation.*;
import org.springframework.web.socket.handler.TextWebSocketHandler;

@Configuration(proxyBeanMethods = false)
@org.springframework.boot.autoconfigure.condition.ConditionalOnProperty(
    name = "molecule.realtime",
    havingValue = "true")
@EnableWebSocket
public class RealtimeConfiguration implements WebSocketConfigurer {
  private final Rooms rooms;

  public RealtimeConfiguration(Rooms rooms) {
    this.rooms = rooms;
  }

  public static final int DEFAULT_MAX_FRAME_BYTES = 1_048_576;

  @Bean
  static org.springframework.web.socket.server.standard.ServletServerContainerFactoryBean
      realtimeWebSocketContainer() {
    var container =
        new org.springframework.web.socket.server.standard.ServletServerContainerFactoryBean();
    container.setMaxTextMessageBufferSize(DEFAULT_MAX_FRAME_BYTES);
    container.setMaxBinaryMessageBufferSize(DEFAULT_MAX_FRAME_BYTES);
    return container;
  }

  @Bean
  static Rooms realtimeRooms() {
    return new Rooms();
  }

  public void registerWebSocketHandlers(WebSocketHandlerRegistry registry) {
    registry.addHandler(rooms, "/api/realtime");
  }

  static final class Rooms extends TextWebSocketHandler implements Realtime.Provider {
    private record State(
        String id, String name, RoomOptions options, Map<String, PresenceInfo> members) {
      State(String id, String name, RoomOptions options) {
        this(id, name, options, new LinkedHashMap<>());
      }

      Room snapshot() {
        return new Room(id, name, List.copyOf(members.keySet()), options.metadata());
      }

      boolean add(String id) {
        return members.putIfAbsent(id, new PresenceInfo(id, Instant.now(), null)) == null;
      }
    }

    private static final RoomOptions DEFAULTS = new RoomOptions(null, null, false);
    private final Map<String, State> managed = new LinkedHashMap<>(),
        protocol = new LinkedHashMap<>();
    private final Map<String, WebSocketSession> sessions = new HashMap<>();
    private final List<JoinGuard> guards = new CopyOnWriteArrayList<>();
    private final List<MessageHandler> handlers = new CopyOnWriteArrayList<>();
    private final List<BiConsumer<String, Map<String, Object>>> connections =
        new CopyOnWriteArrayList<>();
    private final List<BiConsumer<String, String>> disconnections = new CopyOnWriteArrayList<>();
    private final ObjectMapper json = new ObjectMapper();
    private long counter;

    public void onJoinRequest(JoinGuard guard) {
      guards.add(guard);
    }

    public void onMessage(MessageHandler handler) {
      handlers.add(handler);
    }

    public void onConnection(BiConsumer<String, Map<String, Object>> handler) {
      connections.add(handler);
    }

    public void onDisconnection(BiConsumer<String, String> handler) {
      disconnections.add(handler);
    }

    public synchronized Room createRoom(String name, RoomOptions options) {
      String id = "room_" + (++counter);
      var state = new State(id, name, options == null ? DEFAULTS : options);
      managed.put(id, state);
      return state.snapshot();
    }

    private State find(String id, boolean includeProtocol) throws IOException {
      var state = managed.get(id);
      if (state == null && includeProtocol) state = protocol.get(id);
      if (state == null) throw new IOException("Room \"" + id + "\" does not exist");
      return state;
    }

    public synchronized void joinRoom(String id, String clientId) throws IOException {
      State state = find(id, false);
      var max = state.options.maxClients();
      if (max != null && max != 0 && state.members.size() >= max)
        throw new IOException("Room \"" + id + "\" is full (max " + max + ")");
      state.add(clientId);
    }

    public synchronized void leaveRoom(String id, String clientId) throws IOException {
      State state = find(id, false);
      if (state.members.remove(clientId) != null
          && state.members.isEmpty()
          && !state.options.persistent()) managed.remove(id);
    }

    public synchronized List<Room> getRooms() {
      return states().stream().map(State::snapshot).toList();
    }

    private List<State> states() {
      var list = new ArrayList<>(managed.values());
      list.addAll(protocol.values());
      return list;
    }

    public synchronized List<PresenceInfo> getPresence(String id) throws IOException {
      return List.copyOf(find(id, true).members.values());
    }

    private TextMessage frame(String event, Object data) throws IOException {
      var payload = new LinkedHashMap<String, Object>();
      payload.put("event", event);
      payload.put("data", data);
      return new TextMessage(json.writeValueAsString(payload));
    }

    public synchronized void sendTo(String clientId, String event, Object data) throws IOException {
      var client = sessions.get(clientId);
      if (client == null) throw new IOException("Client \"" + clientId + "\" is not connected");
      client.sendMessage(frame(event, data));
    }

    public synchronized void broadcast(String id, String event, Object data) throws IOException {
      var state = find(id, true);
      var message = frame(event, data);
      for (String key : state.members.keySet()) {
        var client = sessions.get(key);
        if (client != null && client.isOpen()) client.sendMessage(message);
      }
    }

    @Override
    public void afterConnectionEstablished(WebSocketSession client) {
      synchronized (this) {
        sessions.put(client.getId(), client);
      }
      var addr = client.getRemoteAddress();
      for (var handler : connections)
        handler.accept(
            client.getId(),
            Map.of("remoteAddress", addr == null ? "" : addr.getAddress().getHostAddress()));
    }

    private String denied(WebSocketSession client, String room) {
      if (room.isEmpty()) return "invalid payload";
      var auth = new LinkedHashMap<String, Object>();
      try {
        var uri = client.getUri();
        if (uri != null && uri.getRawQuery() != null)
          for (var pair : uri.getRawQuery().split("&")) {
            var kv = pair.split("=", 2);
            auth.put(
                URLDecoder.decode(kv[0], StandardCharsets.UTF_8),
                kv.length == 1 ? "" : URLDecoder.decode(kv[1], StandardCharsets.UTF_8));
          }
        var request = new JoinRequest(client.getId(), room, auth, client.getHandshakeHeaders());
        for (var guard : guards) if (!guard.allow(request)) return "denied";
        return null;
      } catch (Exception error) {
        System.getLogger(Rooms.class.getName())
            .log(System.Logger.Level.WARNING, "Room join guard failed", error);
        return "guard error";
      }
    }

    @Override
    protected void handleTextMessage(WebSocketSession client, TextMessage message)
        throws IOException {
      JsonNode input;
      try {
        input = json.readTree(message.getPayload());
      } catch (com.fasterxml.jackson.core.JsonProcessingException invalid) {
        return;
      }
      if (!input.isObject() || (input.hasNonNull("room") && !input.get("room").isTextual())) return;
      String event = input.has("event") ? input.path("event").textValue() : "message";
      if (event == null || event.isEmpty()) return;
      var data = input.path("data");
      String room = Objects.requireNonNullElse(data.path("room").textValue(), "");
      String id = client.getId();
      if (event.equals("molecule:join")) {
        var reason = denied(client, room);
        synchronized (this) {
          if (!client.isOpen()) return;
          if (reason != null) {
            client.sendMessage(
                frame("molecule:join-denied", Map.of("room", room, "reason", reason)));
            return;
          }
          var state = protocol.computeIfAbsent(room, k -> new State(k, k, DEFAULTS));
          boolean changed = state.add(id);
          client.sendMessage(frame("molecule:joined", Map.of("room", room)));
          if (changed) publish(state);
        }
        return;
      }
      List<String> destinations = new ArrayList<>();
      synchronized (this) {
        if (event.equals("molecule:leave")) {
          if (room.isEmpty()) return;
          client.sendMessage(frame("molecule:left", Map.of("room", room)));
          var state = protocol.get(room);
          if (state != null && state.members.remove(id) != null) publish(state);
          return;
        }
        if (event.equals("molecule:room-send")) {
          event = data.path("event").textValue();
          var state = protocol.get(room);
          if (event == null || event.isEmpty() || state == null || !state.members.containsKey(id))
            return;
          destinations.add(room);
          data = data.path("data");
        } else {
          if (event.startsWith("molecule:")) return;
          var selected = input.path("room").asText("");
          for (var state : states())
            if (state.members.containsKey(id) && (selected.isEmpty() || selected.equals(state.id)))
              destinations.add(state.id);
        }
      }
      Object value = data.isMissingNode() ? null : json.treeToValue(data, Object.class);
      for (String destination : destinations)
        for (var handler : handlers) handler.handle(destination, id, event, value);
    }

    private void publish(State state) throws IOException {
      int previous;
      do {
        previous = state.members.size();
        var presence = state.members.keySet().stream().map(id -> Map.of("clientId", id)).toList();
        var update = frame("molecule:presence", Map.of("room", state.id, "presence", presence));
        for (var iterator = state.members.keySet().iterator(); iterator.hasNext(); ) {
          var client = sessions.get(iterator.next());
          if (client == null || !client.isOpen()) {
            iterator.remove();
            continue;
          }
          try {
            client.sendMessage(update);
          } catch (IllegalStateException | IOException closed) {
            iterator.remove();
            System.getLogger(Rooms.class.getName())
                .log(
                    System.Logger.Level.DEBUG,
                    "Presence recipient disconnected during delivery",
                    closed);
          }
        }
      } while (!state.members.isEmpty() && state.members.size() != previous);
      if (state.members.isEmpty()) protocol.remove(state.id);
    }

    @Override
    public void afterConnectionClosed(WebSocketSession client, CloseStatus status)
        throws IOException {
      var id = client.getId();
      synchronized (this) {
        sessions.remove(id);
        for (var state : managed.values()) state.members.remove(id);
        for (var state : List.copyOf(protocol.values()))
          if (state.members.remove(id) != null) publish(state);
      }
      for (var handler : disconnections) handler.accept(id, "close:" + status.getCode());
    }

    public void close() throws IOException {
      List<WebSocketSession> clients;
      synchronized (this) {
        clients = List.copyOf(sessions.values());
        managed.clear();
        protocol.clear();
        sessions.clear();
        connections.clear();
        disconnections.clear();
        handlers.clear();
        guards.clear();
      }
      IOException failure = null;
      for (var client : clients)
        try {
          client.close();
        } catch (IOException ex) {
          if (failure == null) failure = ex;
          else failure.addSuppressed(ex);
        }
      if (failure != null) throw failure;
    }
  }
}
