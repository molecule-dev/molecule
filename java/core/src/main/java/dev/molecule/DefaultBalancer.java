package dev.molecule;

import dev.molecule.UpstreamBalancer.Member;
import java.util.*;
import java.util.function.LongSupplier;

public final class DefaultBalancer implements UpstreamBalancer.Provider {
  public static final long DEFAULT_UPSTREAM_FAILURE_COOLDOWN_MS = 10000;
  private final Map<String, Integer> cursor = new HashMap<>();
  private final Map<String, Long> failures = new HashMap<>();
  private final Set<String> draining = new HashSet<>();
  private final LongSupplier now;
  private final long cooldown;

  public DefaultBalancer() {
    this(DEFAULT_UPSTREAM_FAILURE_COOLDOWN_MS, System::currentTimeMillis);
  }

  public DefaultBalancer(long cooldown, LongSupplier now) {
    this.cooldown = Math.max(0, cooldown);
    this.now = now;
  }

  public String name() {
    return "default";
  }

  public static String upstreamKey(Member member) {
    return member.host() + ":" + member.port();
  }

  public synchronized void noteFailure(Member member) {
    failures.put(upstreamKey(member), now.getAsLong());
  }

  public synchronized void noteSuccess(Member member) {
    failures.remove(upstreamKey(member));
  }

  public synchronized boolean isSuspect(Member member) {
    Long time = failures.get(upstreamKey(member));
    return time != null && now.getAsLong() - time < cooldown;
  }

  public synchronized void markDraining(String key) {
    draining.add(key);
  }

  public synchronized void clearDraining(String key) {
    draining.remove(key);
  }

  public synchronized boolean isDraining(Member member) {
    return member.draining() || draining.contains(upstreamKey(member));
  }

  public synchronized void reset() {
    cursor.clear();
    failures.clear();
    draining.clear();
  }

  public synchronized <T extends Member> T pick(String host, List<T> members) {
    return select(host, null, members);
  }

  public synchronized <T extends Member> T pickRetry(String host, T avoid, List<T> members) {
    return select(host, upstreamKey(avoid), members);
  }

  private <T extends Member> T select(String host, String avoid, List<T> members) {
    int size = members.size();
    if (size == 0)
      throw new IllegalArgumentException(
          (avoid == null ? "pickUpstream" : "pickRetryUpstream") + ": the upstream set is empty");
    if (size == 1) return members.getFirst();
    int start = cursor.getOrDefault(host, 0);
    if (avoid != null && start >= size) start = 0;
    int selected = -1;
    for (int i = 0; i < size; i++) {
      int index = (start + i) % size;
      var member = members.get(index);
      if (avoid != null && upstreamKey(member).equals(avoid)) continue;
      if (selected < 0) selected = index;
      if (!isSuspect(member) && !isDraining(member)) {
        selected = index;
        break;
      }
    }
    if (selected < 0) return members.getFirst();
    var result = members.get(selected);
    if (avoid != null)
      for (int i = 0; i < selected; i++)
        if (members.get(i) == result) {
          selected = i;
          break;
        }
    cursor.put(host, (selected + 1) % size);
    return result;
  }
}
