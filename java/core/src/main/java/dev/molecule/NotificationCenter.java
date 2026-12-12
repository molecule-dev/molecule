package dev.molecule;

import java.util.*;

/** Application-scoped facade for @molecule/api-notification-center. */
public final class NotificationCenter extends RequiredBond<NotificationCenter.Provider> {
  public record Notification(
      String id,
      String userId,
      String type,
      String title,
      String body,
      Boolean read,
      Map<String, Object> data,
      java.time.Instant createdAt) {}

  public record CreateNotification(
      String type, String title, String body, Map<String, Object> data, List<String> channels) {}

  public record BulkNotification(String userId, CreateNotification notification) {}

  public record NotificationPreferences(
      Boolean email, Boolean push, Boolean sms, Map<String, Boolean> channels) {}

  public record NotificationQuery(Double limit, Double offset, Boolean read, String type) {}

  public record PaginatedResult<T>(List<T> items, Double total, Double offset, Double limit) {}

  public interface Provider {
    Notification send(String userId, CreateNotification notification);

    List<Notification> sendBulk(List<BulkNotification> notifications);

    PaginatedResult<Notification> getAll(String userId, NotificationQuery options);

    Double getUnreadCount(String userId);

    Boolean markRead(String userId, String notificationId);

    void markAllRead(String userId);

    Boolean delete(String userId, String notificationId);

    NotificationPreferences getPreferences(String userId);

    void setPreferences(String userId, NotificationPreferences preferences);
  }

  public NotificationCenter(BondRegistry registry) {
    super(
        registry,
        "notification-center",
        Provider.class,
        "Notification center provider not configured. Bond one first using bond('notification-center', provider).",
        true);
  }

  public Notification send(String userId, CreateNotification notification) {
    return getProvider().send(userId, notification);
  }

  public List<Notification> sendBulk(List<BulkNotification> notifications) {
    return getProvider().sendBulk(notifications);
  }

  public PaginatedResult<Notification> getAll(String userId, NotificationQuery options) {
    return getProvider().getAll(userId, options);
  }

  public Double getUnreadCount(String userId) {
    return getProvider().getUnreadCount(userId);
  }

  public Boolean markRead(String userId, String notificationId) {
    return getProvider().markRead(userId, notificationId);
  }

  public void markAllRead(String userId) {
    getProvider().markAllRead(userId);
  }

  public Boolean deleteNotification(String userId, String notificationId) {
    return getProvider().delete(userId, notificationId);
  }

  public NotificationPreferences getPreferences(String userId) {
    return getProvider().getPreferences(userId);
  }

  public void setPreferences(String userId, NotificationPreferences preferences) {
    getProvider().setPreferences(userId, preferences);
  }
}
