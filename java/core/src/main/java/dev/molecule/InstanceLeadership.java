package dev.molecule;

public final class InstanceLeadership extends RequiredBond<InstanceLeadership.Leader> {
  public enum State {
    follower,
    leader,
    stopped
  }

  public interface LockSession {
    boolean tryLock();

    void release();

    void onLost(Runnable handler);
  }

  public interface LockFactory {
    LockSession open();
  }

  public record Options(Runnable onAcquired, Runnable onLost) {}

  public interface Leader {
    boolean isLeader();

    State state();

    void acquire(Options options);

    void release();
  }

  public InstanceLeadership(BondRegistry registry) {
    super(
        registry,
        "instance-leadership",
        Leader.class,
        "No instance-leadership provider set. Bond one (e.g. @molecule/api-instance-leadership-postgresql) at startup.",
        false);
  }

  public boolean isLeader() {
    return hasProvider() && getProvider().isLeader();
  }

  public State leadershipState() {
    return hasProvider() ? getProvider().state() : State.follower;
  }

  public void acquireLeadership(Options options) {
    getProvider().acquire(options);
  }

  public void releaseLeadership() {
    if (hasProvider()) getProvider().release();
  }
}
