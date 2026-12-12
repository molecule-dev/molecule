package dev.molecule;

import static java.nio.charset.StandardCharsets.UTF_8;

import jakarta.servlet.http.*;
import java.net.*;
import java.security.*;
import java.util.*;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.core.env.Environment;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.http.*;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.web.bind.annotation.*;

@RestController
@ConditionalOnProperty(name = "molecule.oauth.enabled", havingValue = "true")
public class OAuthRoutes {
  private final UserRoutes users;
  private final ResourceStore store;
  private final PasswordEncoder passwords;
  private final AuthThrottle throttle;
  private final OAuth oauth;
  private final String origin;
  private final boolean requireState;
  private final SecureRandom random = new SecureRandom();

  public OAuthRoutes(UserRoutes users, BondRegistry registry, Environment env) {
    this.users = users;
    store = registry.require("database", ResourceStore.class);
    passwords = registry.require("password", PasswordEncoder.class);
    oauth = new OAuth(registry);
    throttle = new AuthThrottle(registry);
    origin = env.getProperty("APP_ORIGIN", "");
    requireState = !"false".equals(env.getProperty("OAUTH_REQUIRE_STATE"));
  }

  private String redirect(String path) {
    return origin.isEmpty() ? null : origin + safe(path);
  }

  private static String safe(String path) {
    return path != null && path.startsWith("/") && !path.startsWith("//") && !path.contains("\\")
        ? path
        : "";
  }

  private byte[] nonce() {
    var bytes = new byte[32];
    random.nextBytes(bytes);
    return bytes;
  }

  private static String base64(byte[] value) {
    return Base64.getUrlEncoder().withoutPadding().encodeToString(value);
  }

  private void set(HttpServletResponse res, String key, String value) {
    res.addHeader(HttpHeaders.SET_COOKIE, users.authCookie(users.authName(key), value, 300));
  }

  private String consume(HttpServletRequest req, HttpServletResponse res, String key) {
    String name = users.authName(key);
    res.addHeader(HttpHeaders.SET_COOKIE, users.authCookie(name, "", 0));
    res.addHeader(
        HttpHeaders.SET_COOKIE,
        ResponseCookie.from(key, "").path("/").maxAge(0).build().toString());
    if (req.getCookies() != null)
      for (var cookie : req.getCookies())
        if (cookie.getName().equals(name)) return cookie.getValue();
    return null;
  }

  @GetMapping("/api/users/oauth/{provider}")
  public ResponseEntity<?> authorize(
      @PathVariable("provider") String provider,
      HttpServletRequest request,
      HttpServletResponse response)
      throws GeneralSecurityException {
    var config = oauth.provider(provider).orElse(null);
    if (config == null || config.getAuthorizeUrl() == null)
      return users.error(404, "oauthServerNotConfigured", provider);
    String state = HexFormat.of().formatHex(nonce()), verifier = base64(nonce());
    String challenge =
        base64(MessageDigest.getInstance("SHA-256").digest(verifier.getBytes(UTF_8)));
    var paths = request.getParameterValues("redirect_to");
    String path = paths != null && paths.length == 1 ? safe(paths[0]) : "";
    set(response, "oauth_state", state);
    set(response, "oauth_verifier", verifier);
    set(response, "oauth_redirect", URLEncoder.encode(path, UTF_8).replace("+", "%20"));
    var url =
        config
            .getAuthorizeUrl()
            .getAuthorizeUrl(
                new OAuth.AuthorizeUrlParams(redirect(path), state, challenge, OAuth.Method.S256));
    if (url.isEmpty() || url.get().isEmpty())
      return users.error(503, "oauthServerNotConfigured", provider);
    return ResponseEntity.status(302).header(HttpHeaders.LOCATION, url.get()).build();
  }

  @PostMapping("/api/users/log-in/oauth")
  public ResponseEntity<?> login(
      HttpServletRequest req,
      HttpServletResponse res,
      @RequestBody(required = false) Object payload) {
    var body = new HashMap<String, Object>();
    if (payload instanceof Map<?, ?> raw) raw.forEach((k, v) -> body.put(k.toString(), v));
    var limited = throttle.check(req, res, null, body);
    if (limited != null) return limited;
    if (!(body.get("server") instanceof String server)
        || server.isEmpty()
        || !(body.get("code") instanceof String code)
        || code.isEmpty()) return users.error(400, "badRequest");
    if (requireState) {
      String expected = consume(req, res, "oauth_state");
      if (!(body.get("state") instanceof String state)
          || state.isEmpty()
          || expected == null
          || !MessageDigest.isEqual(expected.getBytes(UTF_8), state.getBytes(UTF_8)))
        return users.error(403, "oauthStateMismatch");
    }
    String verifier = consume(req, res, "oauth_verifier");
    if (verifier == null && body.get("codeVerifier") instanceof String supplied)
      verifier = supplied;
    var provider = oauth.provider(server).orElse(null);
    if (provider == null) return users.error(400, "oauthServerNotConfigured", server);
    try {
      String encoded = consume(req, res, "oauth_redirect");
      String path = encoded == null ? "" : URLDecoder.decode(encoded, UTF_8);
      var props = provider.verify().verify(code, verifier, redirect(path)).orElse(null);
      if (props == null
          || props.oauthId() == null
          || props.oauthId().isBlank()
          || !server.equals(props.oauthServer()))
        return users.error(403, "oauthVerificationFailed");
      // Never link accounts or grant password recovery on the strength of an unverified email.
      String email =
          Boolean.TRUE.equals(props.emailVerified())
                  && props.email() != null
                  && !props.email().isBlank()
              ? props.email().strip().toLowerCase(Locale.ROOT)
              : null;
      String id = UUID.randomUUID().toString();
      var candidate =
          new ResourceStore.Profile(
              id, email, "user_" + id.replace("-", "").substring(0, 20), props.name());
      var profile =
          store.oauth(
              server,
              props.oauthId(),
              new ResourceStore.Account(candidate, passwords.encode(base64(nonce()))));
      if (store.factor(profile.id()).active() != null) {
        var response = users.error(403, "twoFactorRequiresPassword");
        return ResponseEntity.status(403)
            .body(
                Map.of(
                    "errorKey",
                    "user.error.twoFactorRequiresPassword",
                    "twoFactorRequired",
                    true,
                    "error",
                    ((Map<?, ?>) response.getBody()).get("error")));
      }
      var issued = users.issue(profile, 200);
      return ResponseEntity.ok().headers(issued.getHeaders()).body(Map.of("props", profile));
    } catch (DuplicateKeyException e) {
      return users.error(409, "oauthEmailCollision");
    } catch (java.io.IOException | RuntimeException e) {
      return users.error(500, "oauthLoginFailed");
    }
  }
}
