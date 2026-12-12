package dev.molecule;

import dev.molecule.OAuth.*;
import dev.molecule.OAuthAuthorization.Server;
import java.io.IOException;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.time.OffsetDateTime;
import java.time.format.DateTimeParseException;
import java.util.*;

/** Authorization-code exchanges never follow redirects or include credentials in failures. */
public final class OAuthExchange implements Verifier {
  private record Endpoints(String token, String user) {}

  private final Server server;
  private final Http http;
  private final String client, secret, origin, tokenUrl, userUrl, emailsUrl;

  public OAuthExchange(Server server, Map<String, String> env, Http http) {
    this.server = server;
    this.http = http;
    var urls =
        switch (server) {
          case github ->
              new Endpoints(
                  "https://github.com/login/oauth/access_token", "https://api.github.com/user");
          case gitlab ->
              new Endpoints("https://gitlab.com/oauth/token", "https://gitlab.com/api/v4/user");
          case google ->
              new Endpoints(
                  "https://www.googleapis.com/oauth2/v4/token",
                  "https://www.googleapis.com/oauth2/v3/userinfo");
          case discord ->
              new Endpoints(
                  "https://discord.com/api/oauth2/token", "https://discord.com/api/users/@me");
          case slack ->
              new Endpoints(
                  "https://slack.com/api/openid.connect.token",
                  "https://slack.com/api/openid.connect.userInfo");
          case facebook ->
              new Endpoints(
                  "https://graph.facebook.com/oauth/access_token",
                  "https://graph.facebook.com/me?fields=id,name,email,picture.type(large)");
          case twitter ->
              new Endpoints(
                  "https://api.twitter.com/2/oauth2/token", "https://api.twitter.com/2/users/me");
          case microsoft ->
              new Endpoints(
                  "https://login.microsoftonline.com/"
                      + path(first(env.get("OAUTH_MICROSOFT_TENANT_ID"), "common"))
                      + "/oauth2/v2.0/token",
                  "https://graph.microsoft.com/v1.0/me");
          case linkedin ->
              new Endpoints(
                  "https://www.linkedin.com/oauth/v2/accessToken",
                  "https://api.linkedin.com/v2/userinfo");
          default ->
              throw new IllegalArgumentException("Dedicated identity-token verification required");
        };
    String prefix = "OAUTH_" + server.name().toUpperCase(Locale.ROOT) + "_";
    client = env.get(prefix + "CLIENT_ID");
    secret = env.get(prefix + "CLIENT_SECRET");
    origin = env.get("APP_ORIGIN");
    tokenUrl = first(env.get(prefix + "TOKEN_URL"), urls.token);
    userUrl = first(env.get(prefix + "USER_URL"), urls.user);
    emailsUrl = first(env.get(prefix + "EMAILS_URL"), "https://api.github.com/user/emails");
  }

  public static ProviderConfig provider(Server server, Map<String, String> env, Http http) {
    return new ProviderConfig(
        server.name(),
        server == Server.apple
            ? new AppleOAuth(env, http, java.time.Clock.systemUTC())
            : new OAuthExchange(server, env, http),
        new OAuthAuthorization(server, env));
  }

  private static String first(String... values) {
    for (String value : values) if (value != null && !value.isEmpty()) return value;
    return null;
  }

  private static String text(Map<?, ?> data, String key) {
    return data.get(key) instanceof String value ? first(value) : null;
  }

  private static String encode(String text) {
    return URLEncoder.encode(text, StandardCharsets.UTF_8);
  }

  private static String path(String text) {
    return encode(text)
        .replace("+", "%20")
        .replace("%7E", "~")
        .replace("%21", "!")
        .replace("%27", "'")
        .replace("%28", "(")
        .replace("%29", ")");
  }

  private static void add(StringJoiner body, String key, String value) {
    if (first(value) != null) body.add(key + "=" + encode(value));
  }

  private String form(String code, String proof, String redirect) {
    var body = new StringJoiner("&");
    if (server == Server.linkedin) {
      add(body, "grant_type", "authorization_code");
      add(body, "code", code);
      add(body, "redirect_uri", first(redirect, origin));
      add(body, "client_id", client);
      add(body, "client_secret", secret);
    } else {
      add(body, "client_id", client);
      if (server != Server.twitter) add(body, "client_secret", secret);
      add(body, "code", code);
      if (server != Server.facebook) {
        add(body, "code_verifier", proof);
        add(body, "grant_type", "authorization_code");
      }
      add(body, "redirect_uri", first(redirect, origin));
    }
    return body.toString();
  }

  private static Map<String, Object> options(Map<String, String> headers) {
    return Map.of("headers", headers, "timeout", 15000, "redirect", "error");
  }

  private static Map<String, Object> object(Object payload) throws IOException {
    if (!(payload instanceof Map<?, ?> map)) throw new IOException("Malformed OAuth response");
    Map<String, Object> result = new LinkedHashMap<>();
    for (var entry : map.entrySet())
      if (entry.getKey() instanceof String key) result.put(key, entry.getValue());
    return result;
  }

  public Optional<UserProps> verify(String code, String proof, String redirect) throws IOException {
    if (first(client) == null || first(secret) == null)
      throw new IOException("The OAuth client ID and secret are required");
    try {
      var headers = new LinkedHashMap<String, String>();
      headers.put("accept", "application/json");
      headers.put("content-type", "application/x-www-form-urlencoded");
      if (server == Server.twitter)
        headers.put(
            "Authorization",
            "Basic "
                + Base64.getEncoder()
                    .encodeToString((client + ":" + secret).getBytes(StandardCharsets.UTF_8)));
      Http.Response tokenResp;
      try {
        tokenResp = http.post(tokenUrl, form(code, proof, redirect), options(headers));
      } catch (Http.Failure failure) {
        if (isGrantRejection(failure)) return Optional.empty();
        throw failure;
      }
      var response = object(tokenResp.data());
      String token = text(response, "access_token");
      if (server == Server.microsoft && (token == null || token.isEmpty() || token.contains(" ")))
        throw new IOException("Missing token");
      if (token == null
          || token.isBlank()
          || server == Server.slack && Boolean.FALSE.equals(response.get("ok")))
        return Optional.empty();
      if (token.chars().anyMatch(c -> c < 33 || c > 126)) throw new IOException("Invalid token");
      var opts = options(Map.of("accept", "application/json", "authorization", "Bearer " + token));
      String url = userUrl;
      if (server == Server.twitter && !url.contains("user.fields="))
        url += (url.contains("?") ? "&" : "?") + "user.fields=description%2Cprofile_image_url";
      var profile = object(http.get(url, opts).data());
      if (server == Server.twitter) profile = object(profile.get("data"));
      if (server == Server.slack && Boolean.FALSE.equals(profile.get("ok")))
        throw new IOException("Profile unavailable");
      return Optional.of(map(profile, opts));
    } catch (InterruptedException ex) {
      Thread.currentThread().interrupt();
      throw new IOException("OAuth verification interrupted");
    } catch (IOException | RuntimeException failure) {
      throw new IOException("OAuth verification failed for " + server.name());
    }
  }

  private boolean isGrantRejection(Http.Failure failure) {
    if (failure.response == null || failure.response.status() != 400) return false;
    if (!(failure.response.data() instanceof Map<?, ?> body)) return false;
    Object err = body.get("error");
    if ("invalid_grant".equals(err)) return true;
    if (server == Server.slack && ("invalid_code".equals(err) || "code_already_used".equals(err)))
      return true;
    if (server == Server.twitter
        && "invalid_request".equals(err)
        && body.get("error_description") instanceof String desc
        && desc.toLowerCase(Locale.ROOT).contains("authorization code")) return true;
    if (server == Server.facebook && err instanceof Map<?, ?> fb) {
      Object type = fb.get("type");
      Object codeObj = fb.get("code");
      Object subObj = fb.get("error_subcode");
      if ("OAuthException".equals(type)
          && codeObj instanceof Number n
          && n.intValue() == 100
          && subObj instanceof Number sub
          && Set.of(36007, 36008, 36009).contains(sub.intValue())) return true;
    }
    return false;
  }

  public Map<String, Object> exchangeCodeForTokens(String code, String proof, String redirect)
      throws IOException {
    if (first(client) == null || first(secret) == null)
      throw new IOException("The OAuth client ID and secret are required");
    try {
      var headers = new LinkedHashMap<String, String>();
      headers.put("accept", "application/json");
      headers.put("content-type", "application/x-www-form-urlencoded");
      if (server == Server.twitter)
        headers.put(
            "Authorization",
            "Basic "
                + Base64.getEncoder()
                    .encodeToString((client + ":" + secret).getBytes(StandardCharsets.UTF_8)));
      return object(http.post(tokenUrl, form(code, proof, redirect), options(headers)).data());
    } catch (InterruptedException ex) {
      Thread.currentThread().interrupt();
      throw new IOException("OAuth token exchange interrupted");
    }
  }

  public Map<String, Object> refreshAccessToken(String refreshToken) throws IOException {
    if (first(client) == null || first(secret) == null)
      throw new IOException("The OAuth client ID and secret are required");
    var body = new StringJoiner("&");
    add(body, "grant_type", "refresh_token");
    add(body, "refresh_token", refreshToken);
    add(body, "client_id", client);
    if (server != Server.twitter) add(body, "client_secret", secret);
    try {
      var headers = new LinkedHashMap<String, String>();
      headers.put("accept", "application/json");
      headers.put("content-type", "application/x-www-form-urlencoded");
      return object(http.post(tokenUrl, body.toString(), options(headers)).data());
    } catch (InterruptedException ex) {
      Thread.currentThread().interrupt();
      throw new IOException("OAuth refresh interrupted");
    }
  }

  public UserProps getUserInfo(String accessToken) throws IOException {
    if (accessToken == null || accessToken.chars().anyMatch(c -> c < 33 || c > 126))
      throw new IOException("Invalid token");
    try {
      var opts =
          options(Map.of("accept", "application/json", "authorization", "Bearer " + accessToken));
      String url = userUrl;
      if (server == Server.twitter && !url.contains("user.fields="))
        url += (url.contains("?") ? "&" : "?") + "user.fields=description%2Cprofile_image_url";
      var profile = object(http.get(url, opts).data());
      if (server == Server.twitter) profile = object(profile.get("data"));
      return map(profile, opts);
    } catch (InterruptedException ex) {
      Thread.currentThread().interrupt();
      throw new IOException("OAuth userinfo interrupted");
    }
  }

  public static String microsoftJwksUrl(String tenantId) {
    String tenant = first(tenantId, "common");
    return "https://login.microsoftonline.com/" + path(tenant) + "/discovery/v2.0/keys";
  }

  public static List<String> microsoftAllowedIssuers(String tenantId) {
    String tenant = first(tenantId, "common");
    return List.of(
        "https://login.microsoftonline.com/" + tenant + "/v2.0",
        "https://sts.windows.net/" + tenant + "/");
  }

  private static boolean confirmed(String value) {
    if (value == null
        || value.startsWith("0000-")
        || !value.matches(
            "\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?(?:Z|[+-]\\d{2}:\\d{2})"))
      return false;
    try {
      OffsetDateTime.parse(value);
      return true;
    } catch (DateTimeParseException bad) {
      return false;
    }
  }

  private UserProps map(Map<String, Object> data, Map<String, Object> opts)
      throws IOException, InterruptedException {
    var key =
        switch (server) {
          case google, slack, linkedin -> "sub";
          default -> "id";
        };
    String id = text(data, key);
    if ((server == Server.github || server == Server.gitlab)
        && data.get(key) instanceof Number number
        && number.doubleValue() == number.longValue()
        && number.longValue() > 0
        && number.longValue() <= 9007199254740991L) id = Long.toString(number.longValue());
    if (id == null || id.isBlank()) throw new IOException("Missing subject");
    String handle = id,
        name = text(data, "name"),
        bio = null,
        avatar = null,
        email = text(data, "email");
    boolean verified = false;
    switch (server) {
      case github -> {
        handle = first(text(data, "login"), id);
        bio = text(data, "bio");
        avatar = text(data, "avatar_url");
        try {
          var values = http.get(emailsUrl, opts).data();
          if (values instanceof List<?> entries)
            for (var candidate : entries) {
              if (!(candidate instanceof Map<?, ?> item)
                  || !Boolean.TRUE.equals(item.get("verified"))
                  || text(item, "email") == null) continue;
              boolean primary = Boolean.TRUE.equals(item.get("primary"));
              if (!verified || primary) email = text(item, "email");
              verified = true;
              if (primary) break;
            }
        } catch (IOException unavailable) {
          System.getLogger(OAuthExchange.class.getName())
              .log(System.Logger.Level.WARNING, "GitHub verified email lookup failed");
        }
        verified = email != null;
      }
      case microsoft -> {
        email = first(text(data, "mail"), text(data, "userPrincipalName"));
        name =
            first(
                text(data, "displayName"),
                (Objects.toString(text(data, "givenName"), "")
                        + " "
                        + Objects.toString(text(data, "surname"), ""))
                    .strip());
        handle = first(email, id);
        var normalized = new LinkedHashMap<String, Object>();
        normalized.put("id", id);
        if (email != null) normalized.put("email", email);
        if (name != null) normalized.put("name", name);
        return new UserProps(
            handle + "@microsoft", name, null, null, email, false, "microsoft", id, normalized);
      }
      case gitlab -> {
        handle = first(text(data, "username"), id);
        bio = text(data, "bio");
        avatar = text(data, "avatar_url");
        verified = email != null && confirmed(text(data, "confirmed_at"));
      }
      case discord -> {
        handle = first(text(data, "username"), id);
        name = first(text(data, "global_name"), text(data, "username"));
        String hash = text(data, "avatar");
        if (hash != null)
          avatar = "https://cdn.discordapp.com/avatars/" + path(id) + "/" + path(hash) + ".png";
        verified = email != null && Boolean.TRUE.equals(data.get("verified"));
      }
      case twitter -> {
        handle = first(text(data, "username"), id);
        bio = text(data, "description");
        String image = text(data, "profile_image_url");
        if (image != null) avatar = image.replaceFirst("_normal", "_400x400");
      }
      case facebook -> {
        handle = first(email, id);
        if (data.get("picture") instanceof Map<?, ?> pic
            && pic.get("data") instanceof Map<?, ?> nested
            && !Boolean.TRUE.equals(nested.get("is_silhouette"))) avatar = text(nested, "url");
      }
      case google, linkedin, slack -> {
        String full =
            (Objects.toString(text(data, "given_name"), "")
                    + " "
                    + Objects.toString(text(data, "family_name"), ""))
                .strip();
        name = first(server == Server.slack && name != null && name.isBlank() ? null : name, full);
        avatar =
            first(
                text(data, "picture"),
                server == Server.slack ? text(data, "https://slack.com/user_image_512") : null);
        handle = first(email, server == Server.slack ? name : null, id);
        verified =
            email != null
                && (Boolean.TRUE.equals(data.get("email_verified"))
                    || server == Server.google && Boolean.TRUE.equals(data.get("verified_email")));
      }
      default -> throw new IOException("Unsupported provider");
    }
    return new UserProps(
        handle + "@" + server, name, bio, avatar, email, verified, server.name(), id, data);
  }
}
