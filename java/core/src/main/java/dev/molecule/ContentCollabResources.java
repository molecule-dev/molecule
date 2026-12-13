package dev.molecule;

import java.sql.SQLException;
import java.time.Instant;
import java.util.*;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.Consumer;
import java.util.regex.Pattern;

/**
 * Content, collaboration, messaging, versioning, and trash resources: article, wiki-page,
 * forum-thread, thread, message, ai-conversation, tag, template, version-history, trash.
 */
public final class ContentCollabResources {
  private ContentCollabResources() {}

  // ---- @molecule/api-resource-article ----
  public static final class Articles {
    public static final String ARTICLE_RESOURCE_TYPE = "article";
    public static final String FAVORITE_REACTION = "favorite";
    public static final int MAX_ARTICLES_PAGE = 100;
    public static final Set<String> RESERVED_ARTICLE_SLUGS = Set.of("feed", "tags", "new");

    public static void ensureSchema(Database.Pool pool) throws SQLException {
      pool.query(
          "CREATE TABLE IF NOT EXISTS articles (id TEXT PRIMARY KEY, \"authorId\" TEXT NOT NULL, slug TEXT UNIQUE NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, status TEXT NOT NULL, \"createdAt\" TEXT NOT NULL, \"updatedAt\" TEXT NOT NULL)",
          List.of());
    }

    public static Map<String, Object> createArticle(
        Database.Store store,
        String authorId,
        String slug,
        String title,
        String body,
        String status)
        throws SQLException {
      if (RESERVED_ARTICLE_SLUGS.contains(slug))
        throw new IllegalArgumentException("Reserved article slug: " + slug);
      String now = Instant.now().toString();
      var row = new LinkedHashMap<String, Object>();
      row.put("id", UUID.randomUUID().toString());
      row.put("authorId", authorId);
      row.put("slug", slug);
      row.put("title", title);
      row.put("body", body);
      row.put("status", status == null ? "published" : status);
      row.put("createdAt", now);
      row.put("updatedAt", now);
      store.create("articles", row);
      return row;
    }
  }

  // ---- @molecule/api-resource-wiki-page ----
  public static final class WikiPages {
    public static final Pattern SLUG_REGEX = Pattern.compile("^[a-z0-9]+(?:-[a-z0-9]+)*$");

    public static final class InvalidWikiParentError extends IllegalArgumentException {
      private static final long serialVersionUID = 1L;

      public InvalidWikiParentError(String msg) {
        super(msg);
      }
    }

    public static final class WikiSlugConflictError extends IllegalStateException {
      private static final long serialVersionUID = 1L;

      public WikiSlugConflictError(String msg) {
        super(msg);
      }
    }

    public static void ensureSchema(Database.Pool pool) throws SQLException {
      pool.query(
          "CREATE TABLE IF NOT EXISTS wiki_pages (id TEXT PRIMARY KEY, \"spaceId\" TEXT NOT NULL, \"parentId\" TEXT, slug TEXT NOT NULL, title TEXT NOT NULL, content TEXT NOT NULL, \"createdAt\" TEXT NOT NULL)",
          List.of());
    }

    public static Map<String, Object> createPage(
        Database.Store store,
        String spaceId,
        String parentId,
        String slug,
        String title,
        String content)
        throws SQLException {
      if (!SLUG_REGEX.matcher(slug).matches())
        throw new IllegalArgumentException("Invalid wiki slug: " + slug);
      if (store
          .findOne(
              "wiki_pages",
              List.of(
                  new Database.Where("spaceId", "=", spaceId),
                  new Database.Where("slug", "=", slug)))
          .isPresent()) {
        throw new WikiSlugConflictError("Slug already exists in space: " + slug);
      }
      if (parentId != null) {
        var parent = store.findById("wiki_pages", parentId);
        if (parent.isEmpty() || !spaceId.equals(parent.get().get("spaceId"))) {
          throw new InvalidWikiParentError("Parent page not found in space");
        }
      }
      var row = new LinkedHashMap<String, Object>();
      row.put("id", UUID.randomUUID().toString());
      row.put("spaceId", spaceId);
      row.put("parentId", parentId);
      row.put("slug", slug);
      row.put("title", title);
      row.put("content", content);
      row.put("createdAt", Instant.now().toString());
      store.create("wiki_pages", row);
      return row;
    }

    public static List<Map<String, Object>> getBreadcrumbs(Database.Store store, String pageId)
        throws SQLException {
      var trail = new ArrayList<Map<String, Object>>();
      var seen = new HashSet<String>();
      String cur = pageId;
      while (cur != null && seen.add(cur)) {
        var page = store.findById("wiki_pages", cur);
        if (page.isEmpty()) break;
        trail.add(page.get());
        Object p = page.get().get("parentId");
        cur = p == null ? null : String.valueOf(p);
      }
      Collections.reverse(trail);
      return trail;
    }
  }

  // ---- @molecule/api-resource-forum-thread, @molecule/api-resource-thread,
  // @molecule/api-resource-message, @molecule/api-resource-ai-conversation ----
  public static final class Discussions {
    public static final List<String> THREAD_STATUSES =
        List.of("open", "closed", "locked", "archived");
    public static final Map<String, String> MESSAGE_REALTIME_EVENTS =
        Map.of("messageSent", "message:sent", "messageRead", "message:read");

    public static List<String> canonicaliseParticipants(List<String> participants) {
      return participants == null
          ? List.of()
          : participants.stream().filter(Objects::nonNull).distinct().sorted().toList();
    }

    public static void ensureSchema(Database.Pool pool) throws SQLException {
      pool.query(
          "CREATE TABLE IF NOT EXISTS forum_threads (id TEXT PRIMARY KEY, \"authorId\" TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, status TEXT NOT NULL, \"viewCount\" INTEGER NOT NULL, \"voteScore\" INTEGER NOT NULL, \"createdAt\" TEXT NOT NULL)",
          List.of());
      pool.query(
          "CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, \"creatorId\" TEXT NOT NULL, title TEXT NOT NULL, \"createdAt\" TEXT NOT NULL)",
          List.of());
      pool.query(
          "CREATE TABLE IF NOT EXISTS thread_messages (id TEXT PRIMARY KEY, \"threadId\" TEXT NOT NULL, \"senderId\" TEXT NOT NULL, body TEXT NOT NULL, \"createdAt\" TEXT NOT NULL)",
          List.of());
      pool.query(
          "CREATE TABLE IF NOT EXISTS ai_conversations (id TEXT PRIMARY KEY, \"projectId\" TEXT NOT NULL, \"userId\" TEXT NOT NULL, messages TEXT NOT NULL, \"updatedAt\" TEXT NOT NULL)",
          List.of());
    }

    public static Map<String, Object> createForumThread(
        Database.Store store, String authorId, String title, String body) throws SQLException {
      var row = new LinkedHashMap<String, Object>();
      row.put("id", UUID.randomUUID().toString());
      row.put("authorId", authorId);
      row.put("title", title);
      row.put("body", body);
      row.put("status", "open");
      row.put("viewCount", 0);
      row.put("voteScore", 0);
      row.put("createdAt", Instant.now().toString());
      store.create("forum_threads", row);
      return row;
    }

    public static Map<String, Object> addThreadMessage(
        Database.Store store, String threadId, String senderId, String body) throws SQLException {
      var row = new LinkedHashMap<String, Object>();
      row.put("id", UUID.randomUUID().toString());
      row.put("threadId", threadId);
      row.put("senderId", senderId);
      row.put("body", body);
      row.put("createdAt", Instant.now().toString());
      store.create("thread_messages", row);
      return row;
    }
  }

  // ---- @molecule/api-resource-tag & @molecule/api-resource-template ----
  public static final class TagsAndTemplates {
    public static void ensureSchema(Database.Pool pool) throws SQLException {
      pool.query(
          "CREATE TABLE IF NOT EXISTS tags (id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT UNIQUE NOT NULL, \"createdAt\" TEXT NOT NULL)",
          List.of());
      pool.query(
          "CREATE TABLE IF NOT EXISTS templates (id TEXT PRIMARY KEY, \"ownerId\" TEXT NOT NULL, slug TEXT UNIQUE NOT NULL, name TEXT NOT NULL, body TEXT NOT NULL, \"isPublic\" INTEGER NOT NULL, \"createdAt\" TEXT NOT NULL)",
          List.of());
    }

    public static String instantiateTemplate(String body, Map<String, String> variables) {
      String out = body == null ? "" : body;
      if (variables != null) {
        for (var e : variables.entrySet()) {
          out = out.replace("{{" + e.getKey() + "}}", Objects.requireNonNullElse(e.getValue(), ""));
        }
      }
      return out;
    }
  }

  // ---- @molecule/api-resource-version-history ----
  public static final class VersionHistory {
    public static Map<String, Map<String, Object>> diffSnapshots(
        Map<String, Object> before, Map<String, Object> after) {
      var keys = new LinkedHashSet<String>();
      if (before != null) keys.addAll(before.keySet());
      if (after != null) keys.addAll(after.keySet());
      var diff = new LinkedHashMap<String, Map<String, Object>>();
      for (String k : keys) {
        boolean hasBefore = before != null && before.containsKey(k);
        boolean hasAfter = after != null && after.containsKey(k);
        Object v1 = hasBefore ? before.get(k) : null;
        Object v2 = hasAfter ? after.get(k) : null;
        if (hasBefore && !hasAfter) {
          var entry = new LinkedHashMap<String, Object>();
          entry.put("before", v1);
          diff.put(k, entry);
        } else if (!hasBefore && hasAfter) {
          var entry = new LinkedHashMap<String, Object>();
          entry.put("after", v2);
          diff.put(k, entry);
        } else if (!Objects.equals(v1, v2)) {
          var entry = new LinkedHashMap<String, Object>();
          entry.put("before", v1);
          entry.put("after", v2);
          diff.put(k, entry);
        }
      }
      return diff;
    }

    public static void ensureSchema(Database.Pool pool) throws SQLException {
      pool.query(
          "CREATE TABLE IF NOT EXISTS resource_versions (id TEXT PRIMARY KEY, \"resourceType\" TEXT NOT NULL, \"resourceId\" TEXT NOT NULL, version INTEGER NOT NULL, snapshot TEXT NOT NULL, \"actorId\" TEXT, \"createdAt\" TEXT NOT NULL)",
          List.of());
    }

    public static Map<String, Object> createVersion(
        Database.Store store,
        String resourceType,
        String resourceId,
        String snapshotJson,
        String actorId)
        throws SQLException {
      long count =
          store.count(
              "resource_versions",
              List.of(
                  new Database.Where("resourceType", "=", resourceType),
                  new Database.Where("resourceId", "=", resourceId)));
      var row = new LinkedHashMap<String, Object>();
      row.put("id", UUID.randomUUID().toString());
      row.put("resourceType", resourceType);
      row.put("resourceId", resourceId);
      row.put("version", (int) count + 1);
      row.put("snapshot", snapshotJson);
      row.put("actorId", actorId);
      row.put("createdAt", Instant.now().toString());
      store.create("resource_versions", row);
      return row;
    }
  }

  // ---- @molecule/api-trash ----
  public static final class Trash {
    private static final Map<String, Consumer<Map<String, Object>>> RESTORE_CALLBACKS =
        new ConcurrentHashMap<>();

    public static void registerRestoreCallback(
        String resourceType, Consumer<Map<String, Object>> callback) {
      RESTORE_CALLBACKS.put(resourceType, callback);
    }

    public static void clearRestoreCallbacks() {
      RESTORE_CALLBACKS.clear();
    }

    public static void ensureSchema(Database.Pool pool) throws SQLException {
      pool.query(
          "CREATE TABLE IF NOT EXISTS trash_items (id TEXT PRIMARY KEY, \"resourceType\" TEXT NOT NULL, \"resourceId\" TEXT NOT NULL, \"userId\" TEXT NOT NULL, snapshot TEXT NOT NULL, \"restoredAt\" TEXT, \"deletedAt\" TEXT NOT NULL)",
          List.of());
    }

    public static Map<String, Object> moveToTrash(
        Database.Store store,
        String resourceType,
        String resourceId,
        String userId,
        String snapshot)
        throws SQLException {
      var row = new LinkedHashMap<String, Object>();
      row.put("id", UUID.randomUUID().toString());
      row.put("resourceType", resourceType);
      row.put("resourceId", resourceId);
      row.put("userId", userId);
      row.put("snapshot", snapshot);
      row.put("deletedAt", Instant.now().toString());
      store.create("trash_items", row);
      return row;
    }

    public static boolean restore(Database.Store store, String trashId) throws SQLException {
      var item = store.findById("trash_items", trashId);
      if (item.isEmpty() || item.get().get("restoredAt") != null) return false;
      store.updateById("trash_items", trashId, Map.of("restoredAt", Instant.now().toString()));
      var cb = RESTORE_CALLBACKS.get(String.valueOf(item.get().get("resourceType")));
      if (cb != null) cb.accept(item.get());
      return true;
    }
  }
}
