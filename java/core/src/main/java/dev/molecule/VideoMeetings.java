package dev.molecule;

import java.util.*;

/** Application-scoped facade for @molecule/api-video-meetings. */
public final class VideoMeetings extends RequiredBond<VideoMeetings.Provider> {
  public record MeetingSettings(
      Boolean hostVideo,
      Boolean participantVideo,
      Boolean joinBeforeHost,
      Boolean muteUponEntry,
      Boolean waitingRoom,
      String autoRecording,
      Map<String, Object> extra) {}

  public record CreateMeetingOptions(
      String topic,
      java.time.Instant startTime,
      Double durationMinutes,
      String agenda,
      String password,
      MeetingSettings settings,
      String type,
      String timezone) {}

  public record UpdateMeetingOptions(
      String topic,
      java.time.Instant startTime,
      Double durationMinutes,
      String agenda,
      String password,
      MeetingSettings settings,
      String timezone) {}

  public record ListMeetingsOptions(String type, Double pageSize, String pageToken) {}

  public record MeetingPage(List<Meeting> meetings, String nextPageToken) {}

  public record Meeting(
      String id,
      String topic,
      String joinUrl,
      String startUrl,
      String meetingCode,
      String password,
      java.time.Instant startTime,
      Double durationMinutes,
      String agenda,
      String type,
      String timezone,
      MeetingSettings settings) {}

  public interface Provider {
    Meeting createMeeting(CreateMeetingOptions options, String userId);

    Meeting getMeeting(String meetingId);

    Meeting updateMeeting(String meetingId, UpdateMeetingOptions patch);

    void deleteMeeting(String meetingId);

    MeetingPage listMeetings(String userId, ListMeetingsOptions options);
  }

  public VideoMeetings(BondRegistry registry) {
    super(
        registry,
        "video-meetings",
        Provider.class,
        "Video meetings provider not configured. Bond one first using bond('video-meetings', provider).",
        true);
  }

  public Meeting createMeeting(CreateMeetingOptions options, String userId) {
    return getProvider().createMeeting(options, userId);
  }

  public Meeting getMeeting(String meetingId) {
    return getProvider().getMeeting(meetingId);
  }

  public Meeting updateMeeting(String meetingId, UpdateMeetingOptions patch) {
    return getProvider().updateMeeting(meetingId, patch);
  }

  public void deleteMeeting(String meetingId) {
    getProvider().deleteMeeting(meetingId);
  }

  public MeetingPage listMeetings(String userId, ListMeetingsOptions options) {
    return getProvider().listMeetings(userId, options);
  }
}
