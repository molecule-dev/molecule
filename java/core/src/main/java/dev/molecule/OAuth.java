package dev.molecule;

import java.io.IOException;
import java.util.*;

/** OAuth provider contracts. The application owns state, nonce and redirect validation. */
public final class OAuth {
  public record UserProps(
      String username,
      String name,
      String bio,
      String avatar,
      String email,
      Boolean emailVerified,
      String oauthServer,
      String oauthId,
      Map<String, Object> oauthData) {
    @Override
    public String toString() {
      return "UserProps[oauthServer=" + oauthServer + "]";
    }
  }

  public enum Method {
    S256,
    plain
  }

  public record AuthorizeUrlParams(
      String redirectUri, String state, String codeChallenge, Method codeChallengeMethod) {
    @Override
    public String toString() {
      return "AuthorizeUrlParams[redacted]";
    }
  }

  @FunctionalInterface
  public interface Verifier {
    Optional<UserProps> verify(String code, String codeVerifier, String redirectUri)
        throws IOException;
  }

  @FunctionalInterface
  public interface AuthorizeUrlBuilder {
    Optional<String> getAuthorizeUrl(AuthorizeUrlParams params);
  }

  public record ProviderConfig(
      String serverName, Verifier verify, AuthorizeUrlBuilder getAuthorizeUrl) {}

  private final BondRegistry registry;

  public OAuth(BondRegistry registry) {
    this.registry = registry;
  }

  public void register(ProviderConfig config) {
    registry.bond("oauth", config.serverName(), config);
  }

  public Optional<ProviderConfig> provider(String server) {
    return registry.get("oauth", server, ProviderConfig.class);
  }
}
