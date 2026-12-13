package dev.molecule;

import java.util.*;

/** Application-scoped facade for @molecule/api-video-rooms. */
public final class VideoRooms extends RequiredBond<VideoRooms.Provider> {
  public record CreateRoomOptions(
      String name,
      java.time.Instant expiresAt,
      Double maxParticipants,
      Boolean recording,
      String privacy) {}

  public record Room(
      String name,
      String url,
      java.time.Instant expiresAt,
      Double maxParticipants,
      Boolean recording,
      String privacy) {}

  public record RoomCreated(
      String name,
      String url,
      java.time.Instant expiresAt,
      Double maxParticipants,
      Boolean recording,
      String privacy,
      String token) {}

  public record CreateMeetingTokenOptions(
      Boolean isOwner, String userName, java.time.Instant expiresAt) {}

  public record Recording(
      String id,
      String roomName,
      java.time.Instant startedAt,
      Double duration,
      String status,
      String downloadUrl) {}

  public interface Provider {
    RoomCreated createRoom(CreateRoomOptions options);

    void deleteRoom(String name);

    Room getRoom(String name);

    String createMeetingToken(String roomName, CreateMeetingTokenOptions options);

    List<Recording> listRecordings(String roomName);
  }

  public VideoRooms(BondRegistry registry) {
    super(
        registry,
        "video-rooms",
        Provider.class,
        "Video rooms provider not configured. Bond one first using bond('video-rooms', provider).",
        true);
  }

  public RoomCreated createRoom() {
    return createRoom(new CreateRoomOptions(null, null, null, null, null));
  }

  public RoomCreated createRoom(CreateRoomOptions options) {
    return getProvider().createRoom(options);
  }

  public void deleteRoom(String name) {
    getProvider().deleteRoom(name);
  }

  public Room getRoom(String name) {
    return getProvider().getRoom(name);
  }

  public String createMeetingToken(String roomName, CreateMeetingTokenOptions options) {
    return getProvider().createMeetingToken(roomName, options);
  }

  public List<Recording> listRecordings(String roomName) {
    return getProvider().listRecordings(roomName);
  }
}
