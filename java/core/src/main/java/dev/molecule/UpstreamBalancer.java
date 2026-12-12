package dev.molecule;

import java.util.*;

public final class UpstreamBalancer extends RequiredBond<UpstreamBalancer.Provider> {
  public interface Member {
    String host();

    int port();

    default boolean draining() {
      return false;
    }
  }

  public record Endpoint(String host, int port, boolean draining) implements Member {}

  public interface Provider {
    String name();

    <T extends Member> T pick(String host, List<T> members);

    <T extends Member> T pickRetry(String host, T avoid, List<T> members);

    void noteFailure(Member member);

    void noteSuccess(Member member);

    boolean isSuspect(Member member);

    void markDraining(String key);

    void clearDraining(String key);

    boolean isDraining(Member member);

    void reset();
  }

  public UpstreamBalancer(BondRegistry registry) {
    super(
        registry,
        "upstream-balancer",
        Provider.class,
        "No upstream-balancer provider set. Bond one (e.g. @molecule/api-upstream-balancer-default) at startup.",
        false);
  }

  public <T extends Member> T pickUpstream(String host, List<T> members) {
    return getProvider().pick(host, members);
  }

  public <T extends Member> T pickRetryUpstream(String host, T avoid, List<T> members) {
    return getProvider().pickRetry(host, avoid, members);
  }

  public void noteUpstreamFailure(Member member) {
    getProvider().noteFailure(member);
  }

  public void noteUpstreamSuccess(Member member) {
    getProvider().noteSuccess(member);
  }

  public boolean upstreamSuspect(Member member) {
    return getProvider().isSuspect(member);
  }

  public void markUpstreamDraining(String key) {
    getProvider().markDraining(key);
  }

  public void clearUpstreamDraining(String key) {
    getProvider().clearDraining(key);
  }

  public boolean upstreamDraining(Member member) {
    return getProvider().isDraining(member);
  }

  public void resetUpstreamBalancerForTest() {
    getProvider().reset();
  }
}
