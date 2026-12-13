package dev.molecule;

import java.io.IOException;
import java.util.Optional;

public final class ExternalAuth extends RequiredBond<ExternalAuth.Provider> {
  public record User(String userId, String email) {}

  @FunctionalInterface
  public interface Provider {
    Optional<User> verifyUserToken(String token) throws IOException;
  }

  public ExternalAuth(BondRegistry registry) {
    super(registry, "external-auth", Provider.class);
  }

  public Optional<User> verifyUserToken(String token) throws IOException {
    if (!hasProvider())
      throw new IllegalStateException(
          "No external-auth provider bonded — setProvider(provider) from a bond like @molecule/api-external-auth-supabase at startup.");
    return getProvider().verifyUserToken(token);
  }
}
