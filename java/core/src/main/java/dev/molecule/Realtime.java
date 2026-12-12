package dev.molecule;

import java.io.IOException;
import java.time.Instant;
import java.util.*;
import java.util.function.*;

public final class Realtime {
  public record Room(String id, String name, List<String> clients, Map<String, Object> metadata) {}

  public record RoomOptions(Integer maxClients, Map<String, Object> metadata, boolean persistent) {}

  public record PresenceInfo(String clientId, Instant joinedAt, Map<String, Object> metadata) {}

  public record JoinRequest(
      String clientId, String room, Map<String, Object> auth, Map<String, List<String>> headers) {
    @Override
    public String toString() {
      return "JoinRequest[clientId=" + clientId + ",room=" + room + "]";
    }
  }

  @FunctionalInterface
  public interface MessageHandler {
    void handle(String room, String clientId, String event, Object data);
  }

  @FunctionalInterface
  public interface JoinGuard {
    boolean allow(JoinRequest request) throws Exception;
  }

  public interface Provider {
    Room createRoom(String name, RoomOptions options) throws IOException;

    void joinRoom(String id, String clientId) throws IOException;

    void leaveRoom(String id, String clientId) throws IOException;

    void broadcast(String id, String event, Object data) throws IOException;

    void sendTo(String clientId, String event, Object data) throws IOException;

    void onMessage(MessageHandler handler);

    void onConnection(BiConsumer<String, Map<String, Object>> handler);

    void onDisconnection(BiConsumer<String, String> handler);

    default void onJoinRequest(JoinGuard guard) {
      System.getLogger(Realtime.class.getName())
          .log(
              System.Logger.Level.WARNING,
              "Realtime provider does not implement onJoinRequest — a registered join guard cannot be enforced. If the transport supports client-initiated room joins they will be default-allowed.");
    }

    List<PresenceInfo> getPresence(String room) throws IOException;

    List<Room> getRooms() throws IOException;

    void close() throws IOException;
  }

  private final BondRegistry registry;

  private enum Kind {
    CONNECT,
    DISCONNECT,
    MESSAGE,
    GUARD
  }

  static final class Pending {
    private final Map<Kind, Deque<Consumer<Provider>>> callbacks = new EnumMap<>(Kind.class);
  }

  public Realtime(BondRegistry registry) {
    this.registry = registry;
    registry.expectBond("realtime");
  }

  public boolean hasProvider() {
    return registry.isBonded("realtime");
  }

  public Provider getProvider() {
    try {
      return registry.require("realtime", Provider.class);
    } catch (IllegalStateException ex) {
      throw new IllegalStateException(
          "Realtime provider not configured. Bond one first using bond('realtime', provider).", ex);
    }
  }

  public void setProvider(Provider value) {
    synchronized (registry) {
      registry.bond("realtime", value);
      for (var queue : registry.state(Pending.class, Pending::new).callbacks.values())
        while (!queue.isEmpty()) queue.remove().accept(value);
    }
  }

  private void register(Kind kind, Consumer<Provider> action) {
    synchronized (registry) {
      if (hasProvider()) action.accept(getProvider());
      else
        registry
            .state(Pending.class, Pending::new)
            .callbacks
            .computeIfAbsent(kind, k -> new ArrayDeque<>())
            .add(action);
    }
  }

  public void registerConnection(BiConsumer<String, Map<String, Object>> handler) {
    register(Kind.CONNECT, p -> p.onConnection(handler));
  }

  public void registerDisconnection(BiConsumer<String, String> handler) {
    register(Kind.DISCONNECT, p -> p.onDisconnection(handler));
  }

  public void registerMessage(MessageHandler handler) {
    register(Kind.MESSAGE, p -> p.onMessage(handler));
  }

  public void registerJoinGuard(JoinGuard guard) {
    register(Kind.GUARD, p -> p.onJoinRequest(guard));
  }

  public void onConnection(BiConsumer<String, Map<String, Object>> handler) {
    registerConnection(handler);
  }

  public void onDisconnection(BiConsumer<String, String> handler) {
    registerDisconnection(handler);
  }

  public void onMessage(MessageHandler handler) {
    registerMessage(handler);
  }

  public void onJoinRequest(JoinGuard guard) {
    registerJoinGuard(guard);
  }

  public Room createRoom(String name, RoomOptions options) throws IOException {
    return getProvider().createRoom(name, options);
  }

  public void joinRoom(String id, String clientId) throws IOException {
    getProvider().joinRoom(id, clientId);
  }

  public void leaveRoom(String id, String clientId) throws IOException {
    getProvider().leaveRoom(id, clientId);
  }

  public void broadcast(String id, String event, Object data) throws IOException {
    getProvider().broadcast(id, event, data);
  }

  public void sendTo(String clientId, String event, Object data) throws IOException {
    getProvider().sendTo(clientId, event, data);
  }

  public List<PresenceInfo> getPresence(String room) throws IOException {
    return getProvider().getPresence(room);
  }

  public List<Room> getRooms() throws IOException {
    return getProvider().getRooms();
  }

  public void close() throws IOException {
    getProvider().close();
  }
}
