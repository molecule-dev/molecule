package dev.molecule;

import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.Optional;
import javax.sql.DataSource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

public final class JdbcResourceStore extends JdbcDatabase
    implements ResourceStore, Monitoring.Database {
  private final JdbcTemplate db;
  private final TransactionTemplate tx;

  public JdbcResourceStore(DataSource source) {
    super(source);
    db = new JdbcTemplate(source);
    tx = new TransactionTemplate(new DataSourceTransactionManager(source));
    if (mysql) {
      db.execute(
          "CREATE TABLE IF NOT EXISTS molecule_users (id VARCHAR(64) PRIMARY KEY, email VARCHAR(320) UNIQUE, username VARCHAR(255) UNIQUE, name TEXT, password_hash TEXT NOT NULL, planKey TEXT, planExpiresAt TEXT) COLLATE=utf8mb4_bin");
      db.execute(
          "CREATE TABLE IF NOT EXISTS molecule_factors (user_id VARCHAR(64) PRIMARY KEY, active TEXT, pending TEXT, last_step BIGINT, revision BIGINT NOT NULL, FOREIGN KEY(user_id) REFERENCES molecule_users(id) ON DELETE CASCADE) COLLATE=utf8mb4_bin");
      db.execute(
          "CREATE TABLE IF NOT EXISTS molecule_oauth (provider VARCHAR(64) NOT NULL, subject VARCHAR(512) NOT NULL, user_id VARCHAR(64) NOT NULL, PRIMARY KEY(provider,subject), FOREIGN KEY(user_id) REFERENCES molecule_users(id) ON DELETE CASCADE) COLLATE=utf8mb4_bin");
      db.execute(
          "CREATE TABLE IF NOT EXISTS molecule_sessions (session_id VARCHAR(128) UNIQUE, digest VARCHAR(128) PRIMARY KEY, user_id VARCHAR(64) NOT NULL, expires BIGINT NOT NULL, FOREIGN KEY(user_id) REFERENCES molecule_users(id)) COLLATE=utf8mb4_bin");
      db.execute(
          "CREATE TABLE IF NOT EXISTS molecule_comments (id VARCHAR(64) PRIMARY KEY, owner VARCHAR(64) NOT NULL, kind TEXT NOT NULL, target TEXT NOT NULL, body TEXT NOT NULL, FOREIGN KEY(owner) REFERENCES molecule_users(id)) COLLATE=utf8mb4_bin");
      db.execute(
          "CREATE TABLE IF NOT EXISTS molecule_password_resets (token_hash VARCHAR(128) PRIMARY KEY, user_id VARCHAR(64) NOT NULL, expires BIGINT NOT NULL, FOREIGN KEY(user_id) REFERENCES molecule_users(id) ON DELETE CASCADE) COLLATE=utf8mb4_bin");
      return;
    }
    db.execute(
        "CREATE TABLE IF NOT EXISTS molecule_users (id TEXT PRIMARY KEY, email TEXT UNIQUE, username TEXT UNIQUE, name TEXT, password_hash TEXT NOT NULL)");
    db.execute(
        "CREATE TABLE IF NOT EXISTS molecule_factors (user_id TEXT PRIMARY KEY REFERENCES molecule_users(id) ON DELETE CASCADE, active TEXT, pending TEXT, last_step BIGINT, revision BIGINT NOT NULL)");
    db.execute(
        "CREATE TABLE IF NOT EXISTS molecule_oauth (provider TEXT NOT NULL, subject TEXT NOT NULL, user_id TEXT NOT NULL REFERENCES molecule_users(id) ON DELETE CASCADE, PRIMARY KEY(provider,subject))");
    var columns =
        db.query(
            "SELECT * FROM molecule_users WHERE 1=0",
            (org.springframework.jdbc.core.ResultSetExtractor<java.util.Set<String>>)
                result -> {
                  var names = new java.util.HashSet<String>();
                  var meta = result.getMetaData();
                  for (int i = 1; i <= meta.getColumnCount(); i++)
                    names.add(meta.getColumnLabel(i));
                  return names;
                });
    if (!columns.contains("planKey"))
      db.execute("ALTER TABLE molecule_users ADD COLUMN \"planKey\" TEXT");
    if (!columns.contains("planExpiresAt"))
      db.execute("ALTER TABLE molecule_users ADD COLUMN \"planExpiresAt\" TEXT");
    db.execute(
        "CREATE TABLE IF NOT EXISTS molecule_sessions (session_id TEXT UNIQUE, digest TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES molecule_users(id), expires BIGINT NOT NULL)");
    db.execute(
        "CREATE TABLE IF NOT EXISTS molecule_comments (id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES molecule_users(id), kind TEXT NOT NULL, target TEXT NOT NULL, body TEXT NOT NULL)");
    db.execute(
        "CREATE TABLE IF NOT EXISTS molecule_password_resets (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES molecule_users(id) ON DELETE CASCADE, expires BIGINT NOT NULL)");
  }

  @Override
  public Factor factor(String id) {
    return db
        .query(
            "SELECT active,pending,last_step,revision FROM molecule_factors WHERE user_id=?",
            (rs, n) -> {
              long step = rs.getLong("last_step");
              Long cursor = rs.wasNull() ? null : step;
              return new Factor(
                  rs.getString("active"), rs.getString("pending"), cursor, rs.getLong("revision"));
            },
            id)
        .stream()
        .findFirst()
        .orElseGet(() -> new Factor(null, null, null, 0));
  }

  @Override
  public void pending(String id, String secret) {
    db.update(
        mysql
            ? "INSERT INTO molecule_factors (user_id,pending,revision) VALUES(?,?,1) AS incoming ON DUPLICATE KEY UPDATE pending=incoming.pending,revision=molecule_factors.revision+1"
            : "INSERT INTO molecule_factors (user_id,pending,revision) VALUES(?,?,1) ON CONFLICT(user_id) DO UPDATE SET pending=excluded.pending, revision=molecule_factors.revision+1",
        id,
        secret);
  }

  @Override
  public boolean consume(String id, Factor previous, Long step, Operation operation) {
    if (step != null && previous.step() != null && step <= previous.step()) return false;
    if (operation == Operation.ENABLE ? previous.pending() == null : previous.active() == null)
      return false;
    String active =
        switch (operation) {
          case ENABLE -> previous.pending();
          case DISABLE -> null;
          case LOGIN -> previous.active();
        };
    return db.update(
            "UPDATE molecule_factors SET active=?,pending=?,last_step=?,revision=revision+1 WHERE user_id=? AND revision=?",
            active,
            operation == Operation.LOGIN ? previous.pending() : null,
            step == null ? previous.step() : step,
            id,
            previous.revision())
        == 1;
  }

  @Override
  protected String physicalTable(String table) {
    return switch (table) {
      case "users" -> "molecule_users";
      case "leaderboard_events" -> "molecule_leaderboard_events";
      case "leaderboard_rollups" -> "molecule_leaderboard_rollups";
      case "notifications_preferences" -> "molecule_notification_preferences";
      case "reputation_scores" -> "molecule_reputation_scores";
      case "reputation_events" -> "molecule_reputation_events";
      case "badges" -> "molecule_badges";
      case "realtime_rooms" -> "molecule_realtime_rooms";
      case "realtime_room_members" -> "molecule_realtime_room_members";
      case "streaks" -> "molecule_streaks";
      case "follows" -> "molecule_follows";
      case "tasks" -> "molecule_tasks";
      case "journal_entries" -> "molecule_journal_entries";
      case "mood_entries" -> "molecule_mood_entries";
      case "addresses" -> "molecule_addresses";
      case "bookmarks" -> "molecule_bookmarks";
      case "reactions" -> "molecule_reactions";
      case "comments" -> "molecule_thread_comments";
      case "comment_numbers" -> "molecule_comment_numbers";
      default -> table;
    };
  }

  void installLeaderboard() {
    db.execute(
        """
CREATE TABLE IF NOT EXISTS molecule_leaderboard_events (
id VARCHAR(64) PRIMARY KEY, user_id VARCHAR(255) NOT NULL, metric VARCHAR(255) NOT NULL,
"value" DOUBLE PRECISION NOT NULL, scope_key VARCHAR(255), occurred_at VARCHAR(32) NOT NULL)
"""
            + (mysql ? " COLLATE=utf8mb4_bin" : ""));
    db.execute(
        """
CREATE TABLE IF NOT EXISTS molecule_leaderboard_rollups (
id VARCHAR(64) PRIMARY KEY, metric VARCHAR(255) NOT NULL, window_kind VARCHAR(32) NOT NULL,
window_start VARCHAR(32) NOT NULL, window_end VARCHAR(32) NOT NULL, scope_key VARCHAR(255),
user_id VARCHAR(255) NOT NULL, score DOUBLE PRECISION NOT NULL, "rank" INTEGER NOT NULL)
"""
            + (mysql ? " COLLATE=utf8mb4_bin" : ""));
  }

  void installFollows() {
    db.execute(
        """
CREATE TABLE IF NOT EXISTS molecule_follows (
id VARCHAR(64) PRIMARY KEY, "followerId" VARCHAR(64) NOT NULL, "targetType" VARCHAR(255) NOT NULL,
"targetId" VARCHAR(255) NOT NULL, "createdAt" VARCHAR(32) NOT NULL, "updatedAt" VARCHAR(32) NOT NULL,
UNIQUE("followerId","targetType","targetId"))
"""
            + (mysql ? " COLLATE=utf8mb4_bin" : ""));
  }

  void installPreferences() {
    db.execute(
        """
CREATE TABLE IF NOT EXISTS molecule_notification_preferences (
"userId" VARCHAR(64) PRIMARY KEY, preferences TEXT NOT NULL,
"createdAt" VARCHAR(32) NOT NULL, "updatedAt" VARCHAR(32) NOT NULL)
"""
            + (mysql ? " COLLATE=utf8mb4_bin" : ""));
  }

  void installReputation() {
    String options = mysql ? " COLLATE=utf8mb4_bin" : "";
    db.execute(
        """
CREATE TABLE IF NOT EXISTS molecule_reputation_scores (
"userId" VARCHAR(64) PRIMARY KEY, score INTEGER NOT NULL, "level" INTEGER NOT NULL,
"updatedAt" VARCHAR(32) NOT NULL)
"""
            + options);
    db.execute(
        """
CREATE TABLE IF NOT EXISTS molecule_reputation_events (
id VARCHAR(64) PRIMARY KEY, "userId" VARCHAR(64) NOT NULL, kind VARCHAR(64) NOT NULL,
delta INTEGER NOT NULL, "sourceId" TEXT, metadata TEXT, "createdAt" VARCHAR(32) NOT NULL)
"""
            + options);
    db.execute(
        """
CREATE TABLE IF NOT EXISTS molecule_badges (
id VARCHAR(64) PRIMARY KEY, "userId" VARCHAR(64) NOT NULL, kind VARCHAR(64) NOT NULL,
"awardedAt" VARCHAR(32) NOT NULL, UNIQUE("userId",kind))
"""
            + options);
  }

  void installMembership() {
    String suffix = mysql ? " COLLATE=utf8mb4_bin" : "";
    db.execute(
        """
CREATE TABLE IF NOT EXISTS molecule_realtime_rooms (
id VARCHAR(64) PRIMARY KEY, kind VARCHAR(64) NOT NULL, owner_id VARCHAR(64) NOT NULL,
capacity INTEGER, join_code VARCHAR(64), is_public BOOLEAN NOT NULL DEFAULT TRUE, created_at VARCHAR(32) NOT NULL)
"""
            + suffix);
    db.execute(
        """
CREATE TABLE IF NOT EXISTS molecule_realtime_room_members (
room_id VARCHAR(64) NOT NULL,user_id VARCHAR(64) NOT NULL,role VARCHAR(16) NOT NULL CHECK(role IN ('host','guest')),
joined_at VARCHAR(32) NOT NULL, PRIMARY KEY(room_id,user_id),
FOREIGN KEY(room_id) REFERENCES molecule_realtime_rooms(id) ON DELETE CASCADE)
"""
            + suffix);
  }

  void installStreaks() {
    db.execute(
        """
CREATE TABLE IF NOT EXISTS molecule_streaks (
id VARCHAR(64) PRIMARY KEY, user_id VARCHAR(64) NOT NULL, activity_kind VARCHAR(64) NOT NULL,
current_streak INTEGER NOT NULL CHECK(current_streak>=0), longest_streak INTEGER NOT NULL CHECK(longest_streak>=current_streak),
last_activity_date VARCHAR(32), freezes_used INTEGER NOT NULL CHECK(freezes_used>=0),
"createdAt" VARCHAR(32) NOT NULL, "updatedAt" VARCHAR(32) NOT NULL, UNIQUE(user_id,activity_kind))
"""
            + (mysql ? " COLLATE=utf8mb4_bin" : ""));
  }

  void installTasks() {
    db.execute(
        """
CREATE TABLE IF NOT EXISTS molecule_tasks (
id VARCHAR(64) PRIMARY KEY,owner_id VARCHAR(64) NOT NULL,parent_id VARCHAR(64),
title VARCHAR(1000) NOT NULL,description TEXT,priority SMALLINT NOT NULL DEFAULT 4 CHECK(priority BETWEEN 1 AND 4),
due_date VARCHAR(64),due_time VARCHAR(8),recurrence_rule VARCHAR(255),"position" NUMERIC NOT NULL DEFAULT 0,
is_completed BOOLEAN NOT NULL DEFAULT FALSE,completed_at VARCHAR(32),created_at VARCHAR(32) NOT NULL,updated_at VARCHAR(32) NOT NULL)
"""
            + (mysql ? " COLLATE=utf8mb4_bin" : ""));
  }

  void installJournal() {
    db.execute(
        """
CREATE TABLE IF NOT EXISTS molecule_journal_entries (
id VARCHAR(64) PRIMARY KEY,user_id VARCHAR(64) NOT NULL,written_at VARCHAR(32) NOT NULL,
title TEXT,body TEXT,body_encrypted TEXT,body_iv TEXT,mood_id VARCHAR(64),prompt_id VARCHAR(64),
activity_ids TEXT NOT NULL,tags TEXT NOT NULL,word_count INTEGER NOT NULL CHECK(word_count >= 0),
ai_summary TEXT,ai_themes TEXT,is_private BOOLEAN NOT NULL DEFAULT TRUE,created_at VARCHAR(32) NOT NULL,updated_at VARCHAR(32))
"""
            .replace(" TEXT", mysql ? " MEDIUMTEXT" : " TEXT"));
    db.execute(
        """
CREATE TABLE IF NOT EXISTS molecule_mood_entries (
id VARCHAR(64) PRIMARY KEY,user_id VARCHAR(64) NOT NULL,recorded_at VARCHAR(32) NOT NULL,score INTEGER NOT NULL CHECK(score BETWEEN 1 AND 5),
energy INTEGER,anxiety INTEGER,label TEXT,activities TEXT NOT NULL,notes TEXT,journal_entry_id VARCHAR(64),created_at VARCHAR(32) NOT NULL)
""");
  }

  void installAddresses() {
    db.execute(
        """
CREATE TABLE IF NOT EXISTS molecule_addresses (
id VARCHAR(64) PRIMARY KEY, "userId" VARCHAR(64) NOT NULL, label VARCHAR(100),
"recipientName" VARCHAR(255) NOT NULL,line1 VARCHAR(255) NOT NULL,line2 VARCHAR(255),
city VARCHAR(255) NOT NULL,region VARCHAR(255),"postalCode" VARCHAR(32) NOT NULL,
"countryIso" CHAR(2) NOT NULL,phone VARCHAR(64),"isDefaultShipping" BOOLEAN NOT NULL DEFAULT FALSE,
"isDefaultBilling" BOOLEAN NOT NULL DEFAULT FALSE,"createdAt" VARCHAR(32) NOT NULL,"updatedAt" VARCHAR(32) NOT NULL)
"""
            + (mysql ? " COLLATE=utf8mb4_bin" : ""));
  }

  void installBookmarks() {
    db.execute(
        """
CREATE TABLE IF NOT EXISTS molecule_bookmarks (
id VARCHAR(64) PRIMARY KEY, "userId" VARCHAR(64) NOT NULL, "resourceType" VARCHAR(255) NOT NULL,
"resourceId" VARCHAR(255) NOT NULL, folder VARCHAR(255), "createdAt" VARCHAR(32) NOT NULL, "updatedAt" VARCHAR(32) NOT NULL,
UNIQUE("userId","resourceType","resourceId"))
"""
            + (mysql ? " COLLATE=utf8mb4_bin" : ""));
  }

  void installReactions() {
    db.execute(
        """
CREATE TABLE IF NOT EXISTS molecule_reactions (
id VARCHAR(64) PRIMARY KEY, "resourceType" VARCHAR(255) NOT NULL, "resourceId" VARCHAR(255) NOT NULL,
"userId" VARCHAR(64) NOT NULL, "type" VARCHAR(50) NOT NULL, "createdAt" VARCHAR(32) NOT NULL, "updatedAt" VARCHAR(32) NOT NULL,
UNIQUE("resourceType","resourceId","userId","type"))
"""
            + (mysql ? " COLLATE=utf8mb4_bin" : ""));
  }

  void installComments() {
    if (mysql) {
      db.execute(
          """
 CREATE TABLE IF NOT EXISTS molecule_thread_comments (
 id VARCHAR(64) PRIMARY KEY, resourceType VARCHAR(255) NOT NULL, resourceId VARCHAR(255) NOT NULL, userId VARCHAR(64),
 authorName TEXT, parentId VARCHAR(64), body TEXT NOT NULL, editedAt TEXT, createdAt VARCHAR(40) NOT NULL, updatedAt TEXT NOT NULL,
 FOREIGN KEY(parentId) REFERENCES molecule_thread_comments(id) ON DELETE CASCADE,
 INDEX molecule_thread_resource(resourceType,resourceId,createdAt), INDEX molecule_thread_parent(parentId))
 COLLATE=utf8mb4_bin
 """);
      db.execute(
          """
 CREATE TABLE IF NOT EXISTS molecule_comment_numbers (
 number INT PRIMARY KEY NOT NULL CHECK(number>0),
 commentId VARCHAR(64) UNIQUE NOT NULL, FOREIGN KEY(commentId) REFERENCES molecule_thread_comments(id) ON DELETE CASCADE)
 COLLATE=utf8mb4_bin
 """);
      return;
    }
    db.execute(
        """
 CREATE TABLE IF NOT EXISTS molecule_thread_comments (
 id TEXT PRIMARY KEY, "resourceType" TEXT NOT NULL, "resourceId" TEXT NOT NULL, "userId" TEXT,
 "authorName" TEXT, "parentId" TEXT REFERENCES molecule_thread_comments(id) ON DELETE CASCADE,
 body TEXT NOT NULL, "editedAt" TEXT, "createdAt" TEXT NOT NULL, "updatedAt" TEXT NOT NULL)
 """);
    db.execute(
        """
 CREATE TABLE IF NOT EXISTS molecule_comment_numbers (
 number INT PRIMARY KEY NOT NULL CHECK(number>0),
 "commentId" TEXT UNIQUE NOT NULL REFERENCES molecule_thread_comments(id) ON DELETE CASCADE)
 """);
    db.execute(
        """
 CREATE INDEX IF NOT EXISTS molecule_thread_resource ON molecule_thread_comments("resourceType","resourceId","createdAt")
 """);
    db.execute(
        """
 CREATE INDEX IF NOT EXISTS molecule_thread_parent ON molecule_thread_comments("parentId")
 """);
  }

  public void checkConnection() {
    db.queryForObject("SELECT 1", Integer.class);
  }

  public void create(Account a) {
    var p = a.profile();
    db.update(
        "INSERT INTO molecule_users(id,email,username,name,password_hash) VALUES(?,?,?,?,?)",
        p.id(),
        p.email(),
        p.username(),
        p.name(),
        a.hash());
  }

  private static Account account(ResultSet r, int row) throws SQLException {
    return new Account(
        new Profile(
            r.getString("id"), r.getString("email"), r.getString("username"), r.getString("name")),
        r.getString("password_hash"));
  }

  public Profile oauth(String server, String subject, Account candidate) {
    return tx.execute(
        status -> {
          var found =
              db.query(
                  "SELECT u.* FROM molecule_users u JOIN molecule_oauth o ON o.user_id=u.id WHERE o.provider=? AND o.subject=?",
                  JdbcResourceStore::account,
                  server,
                  subject);
          if (!found.isEmpty()) return found.getFirst().profile();
          if (candidate.profile().email() != null && login(candidate.profile().email()).isPresent())
            throw new org.springframework.dao.DuplicateKeyException("OAuth email collision");
          create(candidate);
          db.update(
              "INSERT INTO molecule_oauth(provider,subject,user_id) VALUES(?,?,?)",
              server,
              subject,
              candidate.profile().id());
          return candidate.profile();
        });
  }

  public Optional<Account> login(String identity) {
    return db
        .query(
            "SELECT * FROM molecule_users WHERE email=lower(?) OR username=?",
            JdbcResourceStore::account,
            identity,
            identity)
        .stream()
        .findFirst();
  }

  public Optional<Account> session(String digest, long now) {
    return db
        .query(
            "SELECT u.* FROM molecule_users u JOIN molecule_sessions s ON s.user_id=u.id WHERE s.digest=? AND s.expires>?",
            JdbcResourceStore::account,
            digest,
            now)
        .stream()
        .findFirst();
  }

  public void issue(String sessionId, String digest, String user, long expires) {
    db.update(
        "INSERT INTO molecule_sessions(session_id,digest,user_id,expires) VALUES(?,?,?,?)",
        sessionId,
        digest,
        user,
        expires);
  }

  public boolean renew(String digest, long expires) {
    return db.update(
            "UPDATE molecule_sessions SET expires=CASE WHEN expires<? THEN ? ELSE expires END WHERE digest=?",
            expires,
            expires,
            digest)
        == 1;
  }

  public void revoke(String digest) {
    db.update("DELETE FROM molecule_sessions WHERE digest=?", digest);
  }

  public void updateName(String user, String name) {
    db.update("UPDATE molecule_users SET name=? WHERE id=?", name, user);
  }

  @Override
  public Optional<Profile> byId(String id) {
    return db
        .query(
            "SELECT id, email, username, name FROM molecule_users WHERE id=?",
            (r, n) ->
                new Profile(
                    r.getString("id"),
                    r.getString("email"),
                    r.getString("username"),
                    r.getString("name")),
            id)
        .stream()
        .findFirst();
  }

  @Override
  public void updateProfile(String id, String name, String username, String email) {
    if (name != null) db.update("UPDATE molecule_users SET name=? WHERE id=?", name, id);
    if (username != null)
      db.update("UPDATE molecule_users SET username=? WHERE id=?", username, id);
    if (email != null) db.update("UPDATE molecule_users SET email=? WHERE id=?", email, id);
  }

  @Override
  public boolean deleteUser(String id) {
    return Boolean.TRUE.equals(
        tx.execute(
            status -> {
              db.update("DELETE FROM molecule_sessions WHERE user_id=?", id);
              db.update("DELETE FROM molecule_password_resets WHERE user_id=?", id);
              db.update("DELETE FROM molecule_comments WHERE owner=?", id);
              return db.update("DELETE FROM molecule_users WHERE id=?", id) == 1;
            }));
  }

  @Override
  public void updatePlan(String id, String planKey, String planExpiresAt) {
    db.update(
        "UPDATE molecule_users SET \"planKey\"=?, \"planExpiresAt\"=? WHERE id=?",
        planKey,
        planExpiresAt,
        id);
  }

  @Override
  public void storeResetToken(String tokenHash, String userId, long expiresAt) {
    db.update(
        "INSERT INTO molecule_password_resets (token_hash, user_id, expires) VALUES (?, ?, ?)",
        tokenHash,
        userId,
        expiresAt);
  }

  @Override
  public Optional<String> consumeResetToken(String tokenHash, long now) {
    return tx.execute(
        status -> {
          var found =
              db
                  .query(
                      "SELECT user_id FROM molecule_password_resets WHERE token_hash=? AND expires>?",
                      (r, n) -> r.getString("user_id"),
                      tokenHash,
                      now)
                  .stream()
                  .findFirst();
          if (found.isPresent()) {
            db.update("DELETE FROM molecule_password_resets WHERE token_hash=?", tokenHash);
          }
          return found;
        });
  }

  @Override
  public boolean resetPassword(String userId, String nextHash) {
    return Boolean.TRUE.equals(
        tx.execute(
            status -> {
              if (db.update(
                      "UPDATE molecule_users SET password_hash=? WHERE id=?", nextHash, userId)
                  != 1) return false;
              db.update("DELETE FROM molecule_sessions WHERE user_id=?", userId);
              return true;
            }));
  }

  @Override
  public java.util.List<Profile> publicProfiles(java.util.List<String> ids) {
    if (ids == null || ids.isEmpty()) return java.util.List.of();
    var out = new java.util.ArrayList<Profile>();
    for (String id : ids) byId(id).ifPresent(out::add);
    return out;
  }

  public boolean changePassword(String user, String previous, String next, String keep) {
    return Boolean.TRUE.equals(
        tx.execute(
            status -> {
              if (db.update(
                      "UPDATE molecule_users SET password_hash=? WHERE id=? AND password_hash=?",
                      next,
                      user,
                      previous)
                  != 1) return false;
              db.update("DELETE FROM molecule_sessions WHERE user_id=? AND digest<>?", user, keep);
              return true;
            }));
  }

  public void insert(Comment c) {
    db.update(
        "INSERT INTO molecule_comments(id,owner,kind,target,body) VALUES(?,?,?,?,?)",
        c.id(),
        c.owner(),
        c.kind(),
        c.target(),
        c.body());
  }

  public Optional<Comment> comment(String id) {
    return db
        .query(
            "SELECT * FROM molecule_comments WHERE id=?",
            (r, n) ->
                new Comment(
                    id,
                    r.getString("owner"),
                    r.getString("kind"),
                    r.getString("target"),
                    r.getString("body")),
            id)
        .stream()
        .findFirst();
  }

  public long count(String kind, String target) {
    return db.queryForObject(
        "SELECT count(*) FROM molecule_comments WHERE kind=? AND target=?",
        Long.class,
        kind,
        target);
  }

  public boolean edit(String id, String user, String body) {
    return db.update("UPDATE molecule_comments SET body=? WHERE id=? AND owner=?", body, id, user)
        == 1;
  }

  public boolean delete(String id, String user) {
    return db.update("DELETE FROM molecule_comments WHERE id=? AND owner=?", id, user) == 1;
  }
}
