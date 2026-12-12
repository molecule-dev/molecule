package dev.molecule;

import java.util.*;

/** Application-scoped facade for @molecule/api-calendar. */
public final class Calendars extends RequiredBond<Calendars.Provider> {
  public record CalendarEventPatch(
      String summary,
      String description,
      String location,
      String start,
      String end,
      String timeZone,
      Boolean allDay,
      List<EventAttendee> attendees,
      String status,
      String hangoutLink,
      Map<String, Object> metadata) {}

  public record CalendarSummary(
      String id,
      String summary,
      String description,
      String timeZone,
      Boolean primary,
      String accessRole) {}

  public record EventAttendee(
      String email, String displayName, Boolean optional, String responseStatus) {}

  public record CalendarEvent(
      String id,
      String summary,
      String description,
      String location,
      String start,
      String end,
      String timeZone,
      Boolean allDay,
      List<EventAttendee> attendees,
      String status,
      String hangoutLink,
      Map<String, Object> metadata) {}

  public record ListEventsOptions(
      String timeMin, String timeMax, Double maxResults, Boolean singleEvents, String orderBy) {}

  public record FindFreeSlotsOptions(
      String timeMin, String timeMax, Double durationMinutes, String timeZone) {}

  public record BusyBlock(String start, String end, String calendarId) {}

  public record FreeSlot(String start, String end) {}

  public record FreeBusyResult(List<BusyBlock> busy, List<FreeSlot> freeSlots) {}

  public record CalendarUserCredentials(
      String accessToken, String refreshToken, Double expiresAt) {}

  public record CalendarOperationResult<T>(T data, CalendarUserCredentials credentials) {}

  public interface Provider {
    CalendarOperationResult<List<CalendarSummary>> listCalendars(
        CalendarUserCredentials credentials);

    CalendarOperationResult<List<CalendarEvent>> listEvents(
        CalendarUserCredentials credentials, String calendarId, ListEventsOptions options);

    CalendarOperationResult<CalendarEvent> createEvent(
        CalendarUserCredentials credentials, String calendarId, CalendarEvent event);

    CalendarOperationResult<CalendarEvent> updateEvent(
        CalendarUserCredentials credentials,
        String calendarId,
        String eventId,
        CalendarEventPatch updates);

    CalendarOperationResult<Void> deleteEvent(
        CalendarUserCredentials credentials, String calendarId, String eventId);

    CalendarOperationResult<FreeBusyResult> findFreeSlots(
        CalendarUserCredentials credentials,
        List<String> calendarIds,
        FindFreeSlotsOptions options);
  }

  private final BondRegistry registry;

  public Calendars(BondRegistry registry) {
    super(
        registry,
        "calendar",
        Provider.class,
        "Calendar provider not configured. Call setProvider() first.",
        false);
    this.registry = registry;
  }

  public Optional<Provider> getOptionalProvider() {
    return registry.get("calendar", Provider.class);
  }

  public CalendarOperationResult<List<CalendarSummary>> listCalendars(
      CalendarUserCredentials credentials) {
    return getProvider().listCalendars(credentials);
  }

  public CalendarOperationResult<List<CalendarEvent>> listEvents(
      CalendarUserCredentials credentials, String calendarId, ListEventsOptions options) {
    return getProvider().listEvents(credentials, calendarId, options);
  }

  public CalendarOperationResult<CalendarEvent> createEvent(
      CalendarUserCredentials credentials, String calendarId, CalendarEvent event) {
    return getProvider().createEvent(credentials, calendarId, event);
  }

  public CalendarOperationResult<CalendarEvent> updateEvent(
      CalendarUserCredentials credentials,
      String calendarId,
      String eventId,
      CalendarEventPatch updates) {
    return getProvider().updateEvent(credentials, calendarId, eventId, updates);
  }

  public CalendarOperationResult<Void> deleteEvent(
      CalendarUserCredentials credentials, String calendarId, String eventId) {
    return getProvider().deleteEvent(credentials, calendarId, eventId);
  }

  public CalendarOperationResult<FreeBusyResult> findFreeSlots(
      CalendarUserCredentials credentials, List<String> calendarIds, FindFreeSlotsOptions options) {
    return getProvider().findFreeSlots(credentials, calendarIds, options);
  }
}
