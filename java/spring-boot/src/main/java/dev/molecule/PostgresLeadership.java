package dev.molecule;

import static java.util.concurrent.TimeUnit.MILLISECONDS;

import dev.molecule.InstanceLeadership.*;
import java.sql.*;
import java.util.concurrent.*;
import java.util.function.LongSupplier;
import javax.sql.DataSource;

/** Holds one dedicated PostgreSQL session per contender. Do not pass a transaction pool. */
public final class PostgresLeadership implements Leader, AutoCloseable {
  public static final long DEFAULT_LOCK_ID = 8675310;
  private static final System.Logger LOG = System.getLogger(PostgresLeadership.class.getName());
  private final ScheduledExecutorService executor =
      Executors.newSingleThreadScheduledExecutor(
          Thread.ofVirtual().name("molecule-leadership").factory());
  private final LockFactory factory;
  private final LongSupplier retry;
  private volatile State state = State.follower;
  private LockSession session;
  private Options callbacks;
  private ScheduledFuture<?> pending;

  public PostgresLeadership(DataSource source) {
    this(createPostgresLockFactory(source, DEFAULT_LOCK_ID), () -> 2000);
  }

  public PostgresLeadership(LockFactory factory, LongSupplier retry) {
    this.factory = factory;
    this.retry = retry;
  }

  public static LockFactory createPostgresLockFactory(DataSource source, long id) {
    return () -> {
      if (source == null)
        throw new IllegalStateException(
            "Instance leadership needs DATABASE_URL (or an explicit connectionString): a PostgreSQL session advisory lock is how one API instance is elected leader across every Machine.");
      try {
        return new PgLeaderLockSession(source.getConnection(), id);
      } catch (SQLException failure) {
        throw new IllegalStateException("Leadership connection failed", failure);
      }
    };
  }

  public State state() {
    return state;
  }

  public boolean isLeader() {
    return state == State.leader;
  }

  public synchronized void acquire(Options options) {
    if (state != State.follower || callbacks != null) return;
    callbacks = java.util.Objects.requireNonNull(options);
    pending = executor.schedule(this::attempt, 0, MILLISECONDS);
  }

  private void schedule() {
    if (state == State.follower && (pending == null || pending.isDone()))
      pending = executor.schedule(this::attempt, Math.max(50, retry.getAsLong()), MILLISECONDS);
  }

  private void invoke(Runnable callback) {
    if (callback == null) return;
    try {
      callback.run();
    } catch (RuntimeException error) {
      LOG.log(System.Logger.Level.ERROR, "Leadership callback failed", error);
    }
  }

  private synchronized void lost(LockSession target) {
    if (session != target) return;
    boolean wasLeader = isLeader();
    state = State.follower;
    session = null;
    if (wasLeader) executor.execute(() -> invoke(callbacks.onLost()));
    schedule();
  }

  private synchronized void attempt() {
    pending = null;
    if (state != State.follower) return;
    try {
      if (session == null) {
        var candidate = factory.open();
        session = candidate;
        candidate.onLost(() -> lost(candidate));
      }
      if (session != null && session.tryLock() && session != null) {
        state = State.leader;
        executor.execute(
            () -> {
              if (isLeader()) invoke(callbacks.onAcquired());
            });
      } else schedule();
    } catch (RuntimeException error) {
      LOG.log(System.Logger.Level.WARNING, "Leadership lock attempt failed", error);
      var stale = session;
      session = null;
      try {
        if (stale != null) stale.release();
      } catch (RuntimeException releaseError) {
        LOG.log(System.Logger.Level.DEBUG, "Stale leadership session release failed", releaseError);
      } finally {
        schedule();
      }
    }
  }

  public void release() {
    LockSession current;
    synchronized (this) {
      state = State.stopped;
      if (pending != null) pending.cancel(false);
      current = session;
      session = null;
      executor.shutdown();
    }
    if (current != null) current.release();
  }

  public void close() {
    release();
  }

  public static final class PgLeaderLockSession implements LockSession {
    private final Connection connection;
    private final long id;
    private final ScheduledExecutorService heartbeat =
        Executors.newSingleThreadScheduledExecutor(
            Thread.ofVirtual().name("molecule-lock-heartbeat").factory());
    private boolean configured, held;
    private volatile boolean lost;
    private Runnable handler;

    public PgLeaderLockSession(Connection connection, long id) {
      this.connection = connection;
      this.id = id;
    }

    public void onLost(Runnable listener) {
      synchronized (this) {
        handler = listener;
        if (!lost) return;
      }
      listener.run();
    }

    private boolean query(String sql, boolean parameter) throws SQLException {
      try (var statement = connection.prepareStatement(sql)) {
        statement.setQueryTimeout(5);
        if (parameter) statement.setLong(1, id);
        if (!statement.execute()) return false;
        try (var result = statement.getResultSet()) {
          return result.next() && result.getBoolean(1);
        }
      }
    }

    public synchronized boolean tryLock() {
      if (lost) return false;
      if (held) return true;
      try {
        if (!configured) {
          query("SET idle_session_timeout = '15s'", false);
          configured = true;
        }
        held = query("SELECT pg_try_advisory_lock(?)", true);
        if (held) heartbeat.scheduleWithFixedDelay(this::ping, 5000, 5000, MILLISECONDS);
        return held;
      } catch (SQLException error) {
        finish();
        throw new IllegalStateException("Leadership lock failed", error);
      }
    }

    private void ping() {
      try {
        synchronized (this) {
          if (!lost) query("SELECT 1", false);
        }
      } catch (SQLException error) {
        LOG.log(System.Logger.Level.WARNING, "Leadership heartbeat failed", error);
        finish();
      }
    }

    private void finish() {
      Runnable callback;
      synchronized (this) {
        if (lost) return;
        lost = true;
        heartbeat.shutdown();
        callback = handler;
        try {
          connection.close();
        } catch (SQLException error) {
          LOG.log(System.Logger.Level.WARNING, "Leadership connection close failed", error);
        }
      }
      if (callback != null) callback.run();
    }

    public void release() {
      synchronized (this) {
        if (held && !lost)
          try {
            query("SELECT pg_advisory_unlock(?)", true);
          } catch (SQLException error) {
            LOG.log(System.Logger.Level.DEBUG, "Leadership unlock failed", error);
          }
      }
      finish();
    }
  }
}
