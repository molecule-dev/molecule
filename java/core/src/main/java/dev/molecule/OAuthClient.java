package dev.molecule;

import java.util.*;

/** Application-scoped facade for @molecule/api-oauth-client. */
public final class OAuthClient extends RequiredBond<OAuthClient.Provider> {
  public record OAuthConfig(
      String id,
      String clientId,
      String clientSecret,
      String authorizationUrl,
      String tokenUrl,
      String revocationUrl,
      String redirectUri,
      List<String> scopes,
      String scopeDelimiter) {}

  public record OAuthTokens(
      String accessToken,
      String refreshToken,
      String tokenType,
      Double expiresIn,
      String expiresAt,
      String scope) {}

  public record AuthorizationUrlOptions(
      String state,
      String codeChallenge,
      String codeChallengeMethod,
      Map<String, String> additionalParams) {}

  public record TokenExchangeOptions(String codeVerifier, Map<String, String> additionalParams) {}

  public record RequestOptions(
      String method, Map<String, String> headers, Object body, String contentType) {}

  public record OAuthClientConfig(Double timeout, String userAgent) {}

  public interface Provider {
    String getAuthorizationUrl(OAuthConfig config, AuthorizationUrlOptions options);

    OAuthTokens getToken(OAuthConfig config, String code, TokenExchangeOptions options);

    OAuthTokens refreshToken(OAuthConfig config, String refreshToken);

    Object request(OAuthTokens tokens, String url, RequestOptions options);

    void revokeToken(OAuthConfig config, String token);
  }

  public OAuthClient(BondRegistry registry) {
    super(
        registry,
        "oauth-client",
        Provider.class,
        "OAuth client provider not configured. Bond one first using bond('oauth-client', provider).",
        true);
  }

  public String getAuthorizationUrl(OAuthConfig config, AuthorizationUrlOptions options) {
    return getProvider().getAuthorizationUrl(config, options);
  }

  public OAuthTokens getToken(OAuthConfig config, String code, TokenExchangeOptions options) {
    return getProvider().getToken(config, code, options);
  }

  public OAuthTokens refreshToken(OAuthConfig config, String refreshToken) {
    return getProvider().refreshToken(config, refreshToken);
  }

  public Object request(OAuthTokens tokens, String url, RequestOptions options) {
    return getProvider().request(tokens, url, options);
  }

  public void revokeToken(OAuthConfig config, String token) {
    getProvider().revokeToken(config, token);
  }
}
