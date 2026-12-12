package dev.molecule;

import java.util.Optional;

public interface ResourceStore {
  record Profile(String id, String email, String username, String name) {}

  record Account(Profile profile, String hash) {}

  record Comment(String id, String owner, String kind, String target, String body) {}

  record Factor(String active, String pending, Long step, long revision) {
    @Override
    public String toString() {
      return "Factor[redacted]";
    }
  }

  enum Operation {
    ENABLE,
    DISABLE,
    LOGIN
  }

  Factor factor(String id);

  void pending(String id, String secret);

  boolean consume(String id, Factor previous, Long step, Operation operation);

  void create(Account account);

  Profile oauth(String server, String subject, Account candidate);

  Optional<Account> login(String identity);

  Optional<Account> session(String digest, long now);

  void issue(String sessionId, String digest, String user, long expires);

  boolean renew(String digest, long expires);

  void revoke(String digest);

  void updateName(String user, String name);

  default Optional<Profile> byId(String id) {
    return Optional.empty();
  }

  default void updateProfile(String id, String name, String username, String email) {
    if (name != null) updateName(id, name);
  }

  default boolean deleteUser(String id) {
    return false;
  }

  default void updatePlan(String id, String planKey, String planExpiresAt) {}

  default void storeResetToken(String tokenHash, String userId, long expiresAt) {}

  default Optional<String> consumeResetToken(String tokenHash, long now) {
    return Optional.empty();
  }

  default boolean resetPassword(String userId, String nextHash) {
    return false;
  }

  default java.util.List<Profile> publicProfiles(java.util.List<String> ids) {
    return java.util.List.of();
  }

  boolean changePassword(String user, String previous, String next, String keep);

  void insert(Comment comment);

  Optional<Comment> comment(String id);

  long count(String kind, String target);

  boolean edit(String id, String user, String body);

  boolean delete(String id, String user);
}
