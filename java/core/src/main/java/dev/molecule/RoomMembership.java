package dev.molecule;

import com.fasterxml.jackson.annotation.JsonInclude;
import dev.molecule.Database.*;
import java.io.IOException;
import java.sql.SQLException;
import java.time.*;
import java.time.format.*;
import java.util.*;
import java.util.function.Consumer;

/** Persistent room membership. Call assertCanAct before acting on behalf of a client. */
public final class RoomMembership {
  public record Create(
      String kind,
      String ownerId,
      Integer capacity,
      String joinCode,
      Boolean isPublic,
      String id) {}

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record Room(
      String id,
      String kind,
      String ownerId,
      Integer capacity,
      String joinCode,
      boolean isPublic,
      Instant createdAt) {}

  public record Member(String roomId, String userId, String role, Instant joinedAt) {}

  public record Event(String roomId, String kind, Object payload, Instant sentAt) {}

  public static class RoomError extends IllegalStateException {
    private static final long serialVersionUID = 1L;
    public final String roomId;

    RoomError(String id, String message) {
      super(message);
      roomId = id;
    }
  }

  public static final class RoomNotFoundError extends RoomError {
    private static final long serialVersionUID = 1L;

    RoomNotFoundError(String id) {
      super(id, "Room not found: " + id);
    }
  }

  public static final class InvalidJoinCodeError extends RoomError {
    private static final long serialVersionUID = 1L;

    InvalidJoinCodeError(String id) {
      super(id, "Invalid join code for room " + id);
    }
  }

  public static final class RoomCapacityExceededError extends RoomError {
    private static final long serialVersionUID = 1L;
    public final int capacity;

    RoomCapacityExceededError(String id, int cap) {
      super(id, "Room " + id + " is at capacity (" + cap + ")");
      capacity = cap;
    }
  }

  public static final class UnauthorizedRoomActionError extends RoomError {
    private static final long serialVersionUID = 1L;
    public final String userId, requiredRole;

    UnauthorizedRoomActionError(String id, String user, String role) {
      super(
          id,
          "User "
              + user
              + (role == null
                  ? " is not a member of room "
                  : " is not authorised as " + role + " on room ")
              + id);
      userId = user;
      requiredRole = role;
    }
  }

  private static final String ROOMS = "realtime_rooms", MEMBERS = "realtime_room_members";
  private static final DateTimeFormatter ISO =
      new DateTimeFormatterBuilder().appendInstant(3).toFormatter();
  private final Database db;
  private final Realtime realtime;
  private final Clock clock;
  private final Map<String, Set<Consumer<Event>>> handlers = new HashMap<>();

  public RoomMembership(BondRegistry registry) {
    this(registry, Clock.systemUTC());
  }

  public RoomMembership(BondRegistry registry, Clock clock) {
    this.clock = clock;
    db = new Database(registry);
    realtime = new Realtime(registry);
    realtime.onMessage(
        (channel, client, kind, data) -> {
          if (!channel.startsWith("realtime-rooms:")) return;
          String id = channel.substring("realtime-rooms:".length());
          List<Consumer<Event>> listeners;
          synchronized (handlers) {
            listeners = List.copyOf(handlers.getOrDefault(id, Set.of()));
          }
          if (listeners.isEmpty()) return;
          var body = data instanceof Map<?, ?> m ? m : Map.of();
          var at = body.get("sentAt");
          var event =
              new Event(
                  id,
                  kind,
                  body.containsKey("payload") ? body.get("payload") : data,
                  at instanceof Instant t
                      ? t
                      : at instanceof String text ? Instant.parse(text) : now());
          listeners.forEach(f -> f.accept(event));
        });
  }

  public static String channelFor(String id) {
    return "realtime-rooms:" + id;
  }

  private Instant now() {
    return Instant.ofEpochMilli(clock.millis());
  }

  private static List<Where> users(String room) {
    return List.of(new Where("room_id", "=", room));
  }

  private static List<Where> member(String room, String user) {
    return List.of(new Where("room_id", "=", room), new Where("user_id", "=", user));
  }

  private static List<Where> room(String id) {
    return List.of(new Where("id", "=", id));
  }

  private static Member member(Map<String, Object> row) {
    return new Member(
        row.get("room_id").toString(),
        row.get("user_id").toString(),
        row.get("role").toString(),
        Instant.parse(row.get("joined_at").toString()));
  }

  private static Room room(Map<String, Object> row) {
    Object flag = row.get("is_public");
    return new Room(
        row.get("id").toString(),
        row.get("kind").toString(),
        row.get("owner_id").toString(),
        row.get("capacity") instanceof Number cap ? cap.intValue() : null,
        (String) row.get("join_code"),
        Boolean.TRUE.equals(flag) || flag instanceof Number n && n.intValue() != 0,
        Instant.parse(row.get("created_at").toString()));
  }

  private Member add(String id, String user, String role, Instant time) throws SQLException {
    db.create(
        MEMBERS,
        Map.of("room_id", id, "user_id", user, "role", role, "joined_at", ISO.format(time)));
    return new Member(id, user, role, time);
  }

  private <T> T atomic(java.util.concurrent.Callable<T> work) throws Exception {
    return db.hasPool() ? db.withTransaction(work) : work.call();
  }

  public Room createRoom(Create options) throws Exception {
    if (options.capacity() != null && options.capacity() < 1)
      throw new IllegalArgumentException("Room capacity must be >= 1, got " + options.capacity());
    return atomic(
        () -> {
          var time = now();
          var values = new LinkedHashMap<String, Object>();
          values.put("kind", options.kind());
          values.put("owner_id", options.ownerId());
          values.put("capacity", options.capacity());
          values.put("join_code", options.joinCode());
          values.put(
              "is_public",
              (options.joinCode() == null || options.joinCode().isEmpty())
                  && !Boolean.FALSE.equals(options.isPublic()));
          values.put("created_at", ISO.format(time));
          if (options.id() != null && !options.id().isEmpty()) values.put("id", options.id());
          var row = db.create(ROOMS, values).data();
          if (row == null) {
            if (!values.containsKey("id"))
              throw new IllegalStateException(
                  "createRoom: DataStore did not return inserted row and no `id` was supplied");
            row =
                db.findOne(ROOMS, room(options.id()))
                    .orElseThrow(
                        () ->
                            new IllegalStateException(
                                "createRoom: insert succeeded but row "
                                    + options.id()
                                    + " not found"));
          }
          var result = room(row);
          add(result.id(), options.ownerId(), "host", time);
          return result;
        });
  }

  public void closeRoom(String id) throws Exception {
    atomic(
        () -> {
          db.deleteMany(MEMBERS, users(id));
          db.deleteMany(ROOMS, room(id));
          return null;
        });
  }

  public Member joinRoom(String id, String user, String code) throws Exception {
    return atomic(
        () -> {
          if (db.hasPool()) db.updateMany(ROOMS, room(id), Map.of("id", id));
          var r = room(db.findOne(ROOMS, room(id)).orElseThrow(() -> new RoomNotFoundError(id)));
          if (r.joinCode() != null && !r.joinCode().isEmpty() && !r.joinCode().equals(code))
            throw new InvalidJoinCodeError(id);
          var existing = db.findOne(MEMBERS, member(id, user));
          if (existing.isPresent()) return member(existing.get());
          if (r.capacity() != null && db.count(MEMBERS, users(id)) >= r.capacity())
            throw new RoomCapacityExceededError(id, r.capacity());
          return add(id, user, "guest", now());
        });
  }

  public void leaveRoom(String id, String user) throws SQLException {
    db.deleteMany(MEMBERS, member(id, user));
  }

  public List<Member> listMembers(String id) throws SQLException {
    return db
        .findMany(
            MEMBERS,
            new Options(users(id), List.of(new OrderBy("joined_at", "asc")), null, null, null))
        .stream()
        .map(RoomMembership::member)
        .toList();
  }

  public Member assertCanAct(String id, String user, String role) throws SQLException {
    return db.findOne(MEMBERS, member(id, user))
        .map(RoomMembership::member)
        .filter(m -> !"host".equals(role) || "host".equals(m.role()))
        .orElseThrow(() -> new UnauthorizedRoomActionError(id, user, role));
  }

  public Event broadcast(String id, String kind, Object payload, Instant sentAt)
      throws IOException {
    var time = Objects.requireNonNullElseGet(sentAt, this::now);
    var data = new LinkedHashMap<String, Object>();
    data.put("roomId", id);
    data.put("payload", payload);
    data.put("sentAt", ISO.format(time));
    realtime.broadcast(channelFor(id), kind, data);
    return new Event(id, kind, payload, time);
  }

  public Runnable subscribe(String id, Consumer<Event> listener) {
    synchronized (handlers) {
      handlers.computeIfAbsent(id, k -> new LinkedHashSet<>()).add(listener);
    }
    var active = new java.util.concurrent.atomic.AtomicBoolean(true);
    return () -> {
      if (!active.getAndSet(false)) return;
      synchronized (handlers) {
        var set = handlers.get(id);
        if (set != null) {
          set.remove(listener);
          if (set.isEmpty()) handlers.remove(id);
        }
      }
    };
  }
}
