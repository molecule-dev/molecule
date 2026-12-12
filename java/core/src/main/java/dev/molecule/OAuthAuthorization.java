package dev.molecule;

import dev.molecule.OAuth.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.util.*;

/** Provider-specific authorization requests using application-scoped settings. */
public final class OAuthAuthorization implements AuthorizeUrlBuilder {
  public enum Server {
    apple("https://appleid.apple.com/auth/authorize", "name email", false),
    discord("https://discord.com/oauth2/authorize", "identify email", true),
    facebook("https://www.facebook.com/dialog/oauth", "email,public_profile", false),
    github("https://github.com/login/oauth/authorize", "read:user user:email", true),
    gitlab("https://gitlab.com/oauth/authorize", "read_user", true),
    google("https://accounts.google.com/o/oauth2/v2/auth", "openid email profile", true),
    linkedin("https://www.linkedin.com/oauth/v2/authorization", "openid profile email", false),
    microsoft("https://login.microsoftonline.com/", "openid email profile User.Read", true),
    slack("https://slack.com/openid/connect/authorize", "openid profile email", true),
    twitter("https://x.com/i/oauth2/authorize", "users.read tweet.read", true);
    final String url, scope;
    final boolean pkce;

    Server(String url, String scope, boolean pkce) {
      this.url = url;
      this.scope = scope;
      this.pkce = pkce;
    }
  }

  private final Server server;
  private final String client, endpoint, origin;

  private static String encode(String text) {
    return URLEncoder.encode(text, StandardCharsets.UTF_8);
  }

  private static boolean present(String value) {
    return value != null && !value.isEmpty();
  }

  public OAuthAuthorization(Server server, Map<String, String> env) {
    this.server = server;
    String prefix = "OAUTH_" + server.name().toUpperCase(Locale.ROOT) + "_";
    client = env.get(prefix + "CLIENT_ID");
    origin = env.get("APP_ORIGIN");
    String custom = env.get(prefix + "AUTHORIZE_URL");
    String tenant = env.get(prefix + "TENANT_ID");
    endpoint =
        switch (server) {
          case apple -> server.url;
          case microsoft ->
              server.url
                  + encode(present(tenant) ? tenant : "common").replace("+", "%20")
                  + "/oauth2/v2.0/authorize";
          default -> present(custom) ? custom : server.url;
        };
  }

  @Override
  public Optional<String> getAuthorizeUrl(AuthorizeUrlParams params) {
    if (!present(client)) return Optional.empty();
    if (params.state() == null || params.state().isBlank())
      throw new IllegalArgumentException("OAuth state is required");
    URI uri;
    String invalid = "OAuth authorize endpoint requires HTTP or HTTPS";
    try {
      uri = URI.create(endpoint);
    } catch (IllegalArgumentException ex) {
      throw new IllegalArgumentException(server == Server.github ? "Invalid URL" : invalid);
    }
    if (uri.getHost() == null
        || !("https".equalsIgnoreCase(uri.getScheme()) || "http".equalsIgnoreCase(uri.getScheme())))
      throw new IllegalArgumentException(invalid);
    if (uri.getUserInfo() != null)
      throw new IllegalArgumentException(
          server == Server.github
              ? "OAuth authorize endpoint cannot include credentials"
              : invalid);
    var values = new LinkedHashMap<String, String>();
    if (present(uri.getRawQuery()))
      for (String pair : uri.getRawQuery().split("&")) {
        var parts = pair.split("=", 2);
        values.put(
            URLDecoder.decode(parts[0], StandardCharsets.UTF_8),
            parts.length == 1 ? "" : URLDecoder.decode(parts[1], StandardCharsets.UTF_8));
      }
    if (server == Server.linkedin || server == Server.twitter) values.put("response_type", "code");
    values.put("client_id", client);
    if (server == Server.microsoft) values.put("response_type", "code");
    var redirect = params.redirectUri();
    if (server == Server.apple && !present(redirect)) redirect = origin;
    if (present(redirect)) values.put("redirect_uri", redirect);
    if (server != Server.github) values.put("response_type", "code");
    if (server == Server.microsoft) values.put("response_mode", "query");
    if (server == Server.apple) values.put("response_mode", "form_post");
    if (server == Server.github || server == Server.gitlab) values.put("state", params.state());
    values.put("scope", server.scope);
    values.put("state", params.state());
    if (server.pkce && present(params.codeChallenge())) {
      values.put("code_challenge", params.codeChallenge());
      values.put(
          "code_challenge_method",
          Objects.requireNonNullElse(params.codeChallengeMethod(), Method.S256).name());
    }
    var query = new StringJoiner("&");
    values.forEach((key, value) -> query.add(encode(key) + "=" + encode(value)));
    String path = present(uri.getRawPath()) ? uri.getRawPath() : "/";
    return Optional.of(
        uri.getScheme()
            + "://"
            + uri.getRawAuthority()
            + path
            + "?"
            + query
            + (uri.getRawFragment() == null ? "" : "#" + uri.getRawFragment()));
  }
}
