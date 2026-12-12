package dev.molecule;

import java.security.SecureRandom;
import java.sql.SQLException;
import java.time.Instant;
import java.util.*;

/**
 * Social, sharing, education, scheduling, and health resources: activity-feed, notification,
 * review, share, course, grade, event-type, meeting, medication.
 */
public final class SocialHealthEduResources {
  private static final SecureRandom RNG = new SecureRandom();

  private SocialHealthEduResources() {}

  // ---- @molecule/api-resource-activity-feed & @molecule/api-resource-notification ----
  public static final class FeedsAndNotifications {
    public static void ensureSchema(Database.Pool pool) throws SQLException {
      pool.query(
          "CREATE TABLE IF NOT EXISTS activity_feed (id TEXT PRIMARY KEY, \"userId\" TEXT NOT NULL, actor TEXT NOT NULL, verb TEXT NOT NULL, object TEXT NOT NULL, seen INTEGER NOT NULL, \"createdAt\" TEXT NOT NULL)",
          List.of());
      pool.query(
          "CREATE TABLE IF NOT EXISTS user_notifications (id TEXT PRIMARY KEY, \"userId\" TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, read INTEGER NOT NULL, \"createdAt\" TEXT NOT NULL)",
          List.of());
    }

    public static Map<String, Object> logActivity(
        Database.Store store, String userId, String actor, String verb, String object)
        throws SQLException {
      var row = new LinkedHashMap<String, Object>();
      row.put("id", UUID.randomUUID().toString());
      row.put("userId", userId);
      row.put("actor", actor);
      row.put("verb", verb);
      row.put("object", object);
      row.put("seen", 0);
      row.put("createdAt", Instant.now().toString());
      store.create("activity_feed", row);
      return row;
    }

    public static long unseenCount(Database.Store store, String userId) throws SQLException {
      return store.count(
          "activity_feed",
          List.of(new Database.Where("userId", "=", userId), new Database.Where("seen", "=", 0)));
    }
  }

  // ---- @molecule/api-resource-review ----
  public static final class Reviews {
    public static double averageRating(List<Integer> ratings) {
      if (ratings == null || ratings.isEmpty()) return 0.0;
      double sum = 0;
      for (int r : ratings) sum += r;
      return Math.round((sum / ratings.size()) * 100.0) / 100.0;
    }

    public static void ensureSchema(Database.Pool pool) throws SQLException {
      pool.query(
          "CREATE TABLE IF NOT EXISTS reviews (id TEXT PRIMARY KEY, \"resourceType\" TEXT NOT NULL, \"resourceId\" TEXT NOT NULL, \"userId\" TEXT NOT NULL, rating INTEGER NOT NULL, comment TEXT, \"helpfulCount\" INTEGER NOT NULL, \"createdAt\" TEXT NOT NULL)",
          List.of());
    }

    public static Map<String, Object> createReview(
        Database.Store store,
        String resourceType,
        String resourceId,
        String userId,
        int rating,
        String comment)
        throws SQLException {
      if (rating < 1 || rating > 5) throw new IllegalArgumentException("Rating must be 1..5");
      var row = new LinkedHashMap<String, Object>();
      row.put("id", UUID.randomUUID().toString());
      row.put("resourceType", resourceType);
      row.put("resourceId", resourceId);
      row.put("userId", userId);
      row.put("rating", rating);
      row.put("comment", comment);
      row.put("helpfulCount", 0);
      row.put("createdAt", Instant.now().toString());
      store.create("reviews", row);
      return row;
    }
  }

  // ---- @molecule/api-resource-share ----
  public static final class Shares {
    public static final List<String> SHARE_ROLES =
        List.of("viewer", "commenter", "editor", "owner");

    public static int compareRoles(String a, String b) {
      int ia = SHARE_ROLES.indexOf(a);
      int ib = SHARE_ROLES.indexOf(b);
      if (ia < 0 || ib < 0) throw new IllegalArgumentException("Unknown share role");
      return ia - ib;
    }

    public static boolean canAccess(String grantedRole, String requiredRole) {
      return compareRoles(grantedRole, requiredRole) >= 0;
    }

    public static String generateSlug() {
      byte[] buf = new byte[12];
      RNG.nextBytes(buf);
      return Base64.getUrlEncoder().withoutPadding().encodeToString(buf);
    }

    public static void ensureSchema(Database.Pool pool) throws SQLException {
      pool.query(
          "CREATE TABLE IF NOT EXISTS shares (id TEXT PRIMARY KEY, \"resourceType\" TEXT NOT NULL, \"resourceId\" TEXT NOT NULL, \"principalId\" TEXT, slug TEXT, role TEXT NOT NULL, \"createdAt\" TEXT NOT NULL)",
          List.of());
    }
  }

  // ---- @molecule/api-resource-course & @molecule/api-resource-grade ----
  public static final class Education {
    public static final String COURSES_TABLE = "courses";
    public static final String COURSE_ENROLLMENTS_TABLE = "course_enrollments";
    public static final String COURSE_MODULES_TABLE = "course_modules";
    public static final String COURSE_MODULE_ITEMS_TABLE = "course_module_items";

    public record GradeRung(String letter, double minPercent, double gpaPoints) {}

    public static final List<GradeRung> DEFAULT_GRADE_SCALE =
        List.of(
            new GradeRung("A", 93, 4.0),
            new GradeRung("A-", 90, 3.7),
            new GradeRung("B+", 87, 3.3),
            new GradeRung("B", 83, 3.0),
            new GradeRung("B-", 80, 2.7),
            new GradeRung("C+", 77, 2.3),
            new GradeRung("C", 73, 2.0),
            new GradeRung("C-", 70, 1.7),
            new GradeRung("D+", 67, 1.3),
            new GradeRung("D", 60, 1.0),
            new GradeRung("F", 0, 0.0));

    public static GradeRung gradeForPercent(double percent) {
      for (var rung : DEFAULT_GRADE_SCALE) {
        if (percent >= rung.minPercent()) return rung;
      }
      return DEFAULT_GRADE_SCALE.getLast();
    }

    public record Assessment(double score, double maxScore, double weight) {}

    public static double weightedPercent(List<Assessment> items) {
      double weightedSum = 0;
      double totalWeight = 0;
      for (var a : items) {
        if (a.maxScore() <= 0 || a.weight() <= 0) continue;
        weightedSum += (a.score() / a.maxScore()) * 100.0 * a.weight();
        totalWeight += a.weight();
      }
      return totalWeight == 0 ? 0.0 : Math.round((weightedSum / totalWeight) * 100.0) / 100.0;
    }

    public static void ensureSchema(Database.Pool pool) throws SQLException {
      pool.query(
          "CREATE TABLE IF NOT EXISTS courses (id TEXT PRIMARY KEY, \"instructorId\" TEXT NOT NULL, title TEXT NOT NULL, code TEXT NOT NULL, \"createdAt\" TEXT NOT NULL)",
          List.of());
      pool.query(
          "CREATE TABLE IF NOT EXISTS course_enrollments (id TEXT PRIMARY KEY, \"courseId\" TEXT NOT NULL, \"userId\" TEXT NOT NULL, role TEXT NOT NULL, \"createdAt\" TEXT NOT NULL)",
          List.of());
      pool.query(
          "CREATE TABLE IF NOT EXISTS grades (id TEXT PRIMARY KEY, \"courseId\" TEXT NOT NULL, \"studentId\" TEXT NOT NULL, score REAL NOT NULL, \"maxScore\" REAL NOT NULL, weight REAL NOT NULL, \"createdAt\" TEXT NOT NULL)",
          List.of());
    }
  }

  // ---- @molecule/api-resource-event-type, @molecule/api-resource-meeting,
  // @molecule/api-resource-medication ----
  public static final class SchedulingAndHealth {
    public static final List<String> LOCATION_KINDS =
        List.of("video", "phone", "in_person", "custom");
    public static final List<String> MEETING_STATUSES =
        List.of("scheduled", "in_progress", "completed", "cancelled");
    public static final List<String> LOG_STATUSES = List.of("taken", "skipped", "late", "missed");
    public static final List<String> MEDICATION_FREQUENCIES =
        List.of(
            "once",
            "daily",
            "twice_daily",
            "three_times_daily",
            "four_times_daily",
            "as_needed",
            "weekly",
            "custom");

    public static double adherenceRate(List<String> statuses) {
      if (statuses == null || statuses.isEmpty()) return 0.0;
      long adherent = statuses.stream().filter(s -> "taken".equals(s) || "late".equals(s)).count();
      return Math.round(((double) adherent / statuses.size()) * 10000.0) / 100.0;
    }

    public static void ensureSchema(Database.Pool pool) throws SQLException {
      pool.query(
          "CREATE TABLE IF NOT EXISTS event_types (id TEXT PRIMARY KEY, \"ownerId\" TEXT NOT NULL, slug TEXT UNIQUE NOT NULL, title TEXT NOT NULL, \"durationMinutes\" INTEGER NOT NULL, \"locationKind\" TEXT NOT NULL, \"createdAt\" TEXT NOT NULL)",
          List.of());
      pool.query(
          "CREATE TABLE IF NOT EXISTS meetings (id TEXT PRIMARY KEY, \"ownerId\" TEXT NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL, \"startsAt\" TEXT NOT NULL, \"createdAt\" TEXT NOT NULL)",
          List.of());
      pool.query(
          "CREATE TABLE IF NOT EXISTS meeting_action_items (id TEXT PRIMARY KEY, \"meetingId\" TEXT NOT NULL, description TEXT NOT NULL, done INTEGER NOT NULL, \"createdAt\" TEXT NOT NULL)",
          List.of());
      pool.query(
          "CREATE TABLE IF NOT EXISTS medications (id TEXT PRIMARY KEY, \"ownerId\" TEXT NOT NULL, name TEXT NOT NULL, dosage TEXT NOT NULL, frequency TEXT NOT NULL, \"createdAt\" TEXT NOT NULL)",
          List.of());
      pool.query(
          "CREATE TABLE IF NOT EXISTS medication_logs (id TEXT PRIMARY KEY, \"medicationId\" TEXT NOT NULL, status TEXT NOT NULL, \"loggedAt\" TEXT NOT NULL)",
          List.of());
    }
  }
}
