package dev.molecule;

import dev.molecule.ResourceStore.*;
import jakarta.servlet.http.*;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.*;
import java.time.Instant;
import java.util.*;
import org.springframework.core.env.Environment;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.http.*;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.web.bind.annotation.*;

@RestController
public class UserRoutes {
  private final ResourceStore store;
  private final AuthThrottle throttle;
  private final PasswordEncoder passwords;
  private final String dummy;
  private final long lifetime;
  private final boolean production;
  private final SessionTokens tokens;
  private final long refresh;
  private final String scheme;
  private final boolean allowCookies, crossSite;
  private final Set<String> trusted = new HashSet<>();
  private final Map<String, String> messages;
  private final I18n translator;
  private final BondRegistry registry;

  public UserRoutes(BondRegistry registry, Environment env) throws IOException {
    this.registry = registry;
    throttle = new AuthThrottle(registry);
    store = registry.require("database", ResourceStore.class);
    passwords = registry.require("password", PasswordEncoder.class);
    tokens = registry.require("jwt", SessionTokens.class);
    String configured = env.getProperty("AUTH_SCHEME", "").strip();
    scheme = configured.matches("[!#$%&'*+.^_`|~0-9A-Za-z-]+") ? configured : "Bearer";
    allowCookies = scheme.equalsIgnoreCase("Bearer");
    crossSite = "1".equals(env.getProperty("MOL_CROSS_SITE_COOKIES"));
    for (String key : List.of("APP_ORIGIN", "SITE_ORIGIN"))
      for (String origin : env.getProperty(key, "").split(","))
        if (!origin.isBlank()) trusted.add(origin.strip().replaceFirst("/+$", ""));
    long age = env.getProperty("JWT_REFRESH_TIME", Long.class, 1800000L);
    refresh = age > 0 ? age : 1800000L;
    dummy = passwords.encode(UUID.randomUUID().toString());
    lifetime = env.getProperty("JWT_EXPIRES_TIME", Long.class, 604800L);
    if (lifetime <= 0) throw new IllegalArgumentException("Invalid JWT_EXPIRES_TIME");
    production =
        "production".equals(env.getProperty("NODE_ENV"))
            || env.matchesProfiles("prod", "production");
    translator = new I18n(registry);
    messages = LocaleCatalog.load("user").languages().get("en").messages();
  }

  private static String text(Map<String, Object> body, String key) {
    return body.get(key) instanceof String value ? value : "";
  }

  private static String limit(String s, int length) {
    return s.substring(0, Math.min(length, s.length()));
  }

  ResponseEntity<?> error(int code, String key) {
    return error(code, key, "");
  }

  ResponseEntity<?> error(int code, String key, String server) {
    var id = "user.error." + key;
    String message =
        translator.t(
            id,
            Map.of("server", server, "min", 8, "max", 1024),
            new I18n.Options(messages.getOrDefault(id, key), null, null));
    return ResponseEntity.status(code).body(Map.of("errorKey", id, "error", message));
  }

  private static String sessionKey(SessionTokens.Claims claims) {
    String value = claims.id() + "\n" + claims.userId() + "\n" + claims.deviceId();
    try {
      return HexFormat.of()
          .formatHex(
              MessageDigest.getInstance("SHA-256").digest(value.getBytes(StandardCharsets.UTF_8)));
    } catch (NoSuchAlgorithmException e) {
      throw new IllegalStateException(e);
    }
  }

  private String cookieName() {
    return production ? "__Host-token" : "token";
  }

  private String headerToken(HttpServletRequest request) {
    var header = request.getHeader("Authorization");
    if (header == null) return "";
    var parts = header.strip().split(" +", 2);
    if (parts.length == 2
        && (scheme.equalsIgnoreCase(parts[0])
            || "token".equalsIgnoreCase(parts[0])
            || "bearer".equalsIgnoreCase(parts[0]))) return parts[1].strip();
    return "";
  }

  private String token(HttpServletRequest request) {
    var header = headerToken(request);
    if (!header.isEmpty()) return header;
    if (!allowCookies) return "";
    String site =
        Objects.toString(request.getHeader("Sec-Fetch-Site"), "").strip().toLowerCase(Locale.ROOT);
    if (!Set.of("GET", "HEAD", "OPTIONS").contains(request.getMethod())
        && !Set.of("", "same-origin", "none").contains(site)
        && !trusted.contains(request.getHeader("Origin"))) return "";
    if (request.getCookies() != null)
      for (var c : request.getCookies()) if (cookieName().equals(c.getName())) return c.getValue();
    return "";
  }

  private String hint(long seconds) {
    return ResponseCookie.from("mol_auth", seconds > 0 ? "1" : "")
        .secure(production || crossSite)
        .partitioned(crossSite)
        .sameSite(crossSite ? "None" : "Lax")
        .path("/")
        .maxAge(seconds)
        .build()
        .toString();
  }

  private String sessionCookie(String id, long seconds) {
    return ResponseCookie.from(production ? "__Host-sessionId" : "sessionId", id)
        .httpOnly(true)
        .secure(production || crossSite)
        .partitioned(crossSite)
        .sameSite(crossSite ? "None" : "Lax")
        .path("/")
        .maxAge(seconds)
        .build()
        .toString();
  }

  private String cookie(String value, long seconds) {
    return authCookie(cookieName(), value, seconds);
  }

  String authName(String name) {
    return production ? "__Host-" + name : name;
  }

  String authCookie(String name, String value, long seconds) {
    return ResponseCookie.from(name, value)
        .httpOnly(true)
        .secure(production || crossSite)
        .partitioned(crossSite)
        .sameSite(crossSite ? "None" : "Lax")
        .path("/")
        .maxAge(seconds)
        .build()
        .toString();
  }

  Account current(HttpServletRequest request) {
    var value = token(request);
    if (value.isEmpty()) return null;
    long now = Instant.now().getEpochSecond();
    var claims = tokens.verify(value, now);
    if (claims.isEmpty()) return null;
    request.setAttribute(SessionTokens.Claims.class.getName(), claims.orElseThrow());
    return store
        .session(sessionKey(claims.orElseThrow()), now)
        .filter(a -> a.profile().id().equals(claims.get().userId()))
        .orElse(null);
  }

  ResponseEntity<?> issue(Profile profile, int status) {
    String sessionId = UUID.randomUUID().toString();
    long now = Instant.now().getEpochSecond();
    var claims =
        new SessionTokens.Claims(
            sessionId, profile.id(), UUID.randomUUID().toString(), now, now + lifetime);
    String value = tokens.sign(claims);
    store.issue(sessionId, sessionKey(claims), profile.id(), now + lifetime);
    var builder =
        ResponseEntity.status(status)
            .header(HttpHeaders.AUTHORIZATION, scheme + " " + value)
            .cacheControl(CacheControl.noStore());
    if (allowCookies)
      builder.header(
          HttpHeaders.SET_COOKIE,
          cookie(value, lifetime),
          sessionCookie(sessionId, lifetime),
          hint(lifetime));
    return builder.body(Map.of("user", profile, "props", profile, "accessToken", value));
  }

  @GetMapping("/health")
  public Map<String, String> health() {
    return Map.of("status", "ok");
  }

  private String validate(String password) {
    if (password.isEmpty()) return "passwordRequired";
    if (password.length() < 8) return "passwordTooShort";
    if (password.length() > 1024
        || (passwords instanceof Passwords.Provider bond && !bond.acceptsLength(password)))
      return "passwordTooLong";
    return null;
  }

  @PostMapping(value = "/api/users", consumes = MediaType.APPLICATION_JSON_VALUE)
  public ResponseEntity<?> signup(
      HttpServletRequest request,
      HttpServletResponse response,
      @RequestBody Map<String, Object> body) {
    var limited = throttle.check(request, response, null, body);
    if (limited != null) return limited;
    return createAccount(body);
  }

  ResponseEntity<?> createAccount(Map<String, Object> body) {
    var password = text(body, "password");
    var email = limit(text(body, "email").strip().toLowerCase(Locale.ROOT), 1023);
    var username = limit(text(body, "username").strip(), 255);
    if (!username.isEmpty() && !username.matches("[a-zA-Z0-9][a-zA-Z0-9._-]*"))
      return error(400, "usernameInvalid");
    if (password.isEmpty()
        && body.get("user") instanceof Map<?, ?> user
        && user.containsKey("password")) return error(400, "bodyNestedUnderUser");
    var reason = validate(password);
    if (reason != null) return error(400, reason);
    if (email.isEmpty() && username.isEmpty()) return error(400, "usernameRequired");
    if (!email.isEmpty() && !Validation.isEmail(email)) return error(400, "emailInvalid");
    var profile =
        new Profile(
            UUID.randomUUID().toString(),
            email.isEmpty() ? null : email,
            username.isEmpty() ? null : username,
            limit(text(body, "name"), 255));
    try {
      store.create(new Account(profile, passwords.encode(password)));
    } catch (DuplicateKeyException duplicate) {
      return error(
          403,
          !username.isEmpty() && store.login(username).isPresent()
              ? "usernameUnavailable"
              : "emailAlreadyRegistered");
    }
    return issue(profile, 201);
  }

  @PostMapping(value = "/api/users/log-in", consumes = MediaType.APPLICATION_JSON_VALUE)
  public ResponseEntity<?> login(
      HttpServletRequest request,
      HttpServletResponse response,
      @RequestBody Map<String, Object> body) {
    var limited = throttle.check(request, response, null, body);
    if (limited != null) return limited;
    var username = text(body, "username");
    var password = text(body, "password");
    if (username.isEmpty()
        && text(body, "email").isEmpty()
        && password.isEmpty()
        && body.get("user") instanceof Map<?, ?> nested
        && nested.containsKey("password")) return error(400, "bodyNestedUnderUser");
    var account = store.login(username.isEmpty() ? text(body, "email").strip() : username);
    if (password.length() > 1024
        || !passwords.matches(password, account.map(Account::hash).orElse(dummy))
        || account.isEmpty()) return error(403, "invalidCredentials");
    var profile = account.get().profile();
    var factor = store.factor(profile.id());
    if (factor.active() != null) {
      Object raw = body.get("twoFactorToken");
      if (raw == null || "".equals(raw))
        return ResponseEntity.status(206)
            .cacheControl(CacheControl.noStore())
            .body(Map.of("twoFactorRequired", true));
      if (!(raw instanceof String token)) return error(403, "invalidTwoFactorToken");
      try {
        var result =
            registry
                .require("two-factor", TwoFactor.Provider.class)
                .verify(new TwoFactor.VerifyParams(factor.active(), token, factor.step(), null));
        if (!result.valid()
            || !store.consume(profile.id(), factor, result.timeStep(), Operation.LOGIN))
          return error(403, "invalidTwoFactorToken");
      } catch (IOException | RuntimeException failure) {
        return error(500, "twoFactorVerificationUnavailable");
      }
    }
    return issue(profile, 200);
  }

  @GetMapping("/api/users/me")
  public ResponseEntity<?> self(HttpServletRequest request) {
    var a = current(request);
    if (a == null) return error(401, "unauthorized");
    Map<String, Object> result = new LinkedHashMap<>();
    result.put("props", a.profile());
    result.put("user", a.profile());
    var factor = store.factor(a.profile().id());
    result.put("twoFactorEnabled", factor.active() != null);
    result.put("hasPendingTwoFactor", factor.pending() != null);
    var builder = ResponseEntity.ok().cacheControl(CacheControl.noStore());
    var now = Instant.now();
    String value = token(request);
    boolean header = !headerToken(request).isEmpty();
    var claims = tokens.verify(value, now.getEpochSecond()).orElse(null);
    if (claims == null) return error(401, "unauthorized");
    if (now.getEpochSecond() > claims.iat() && now.toEpochMilli() - claims.iat() * 1000 > refresh) {
      var next =
          new SessionTokens.Claims(
              claims.id(),
              claims.userId(),
              claims.deviceId(),
              now.getEpochSecond(),
              now.getEpochSecond() + lifetime);
      var renewed = tokens.sign(next);
      if (store.renew(sessionKey(claims), next.exp())) {
        value = renewed;
        if (header) builder.header(HttpHeaders.AUTHORIZATION, scheme + " " + value);
        else
          builder.header(
              HttpHeaders.SET_COOKIE,
              cookie(value, lifetime),
              sessionCookie(next.id(), lifetime),
              hint(lifetime));
      }
    }
    if (header) result.put("accessToken", value);
    return builder.body(result);
  }

  @GetMapping("/api/users/{id}")
  public ResponseEntity<?> readUser(HttpServletRequest request, @PathVariable("id") String id) {
    var a = current(request);
    if (a == null) return error(401, "unauthorized");
    if (!id.equals(a.profile().id())) return error(403, "unauthorized");
    var found = store.byId(id);
    if (found.isEmpty()) return error(404, "notFound");
    return ResponseEntity.ok(Map.of("props", found.get(), "user", found.get()));
  }

  @PatchMapping(value = "/api/users/{id}", consumes = MediaType.APPLICATION_JSON_VALUE)
  public ResponseEntity<?> patch(
      HttpServletRequest request,
      HttpServletResponse response,
      @PathVariable("id") String id,
      @RequestBody Map<String, Object> body) {
    var a = current(request);
    if (a == null || !id.equals(a.profile().id()))
      return error(a == null ? 401 : 403, "unauthorized");
    boolean hasName = body.containsKey("name");
    boolean hasUsername = body.containsKey("username");
    boolean hasEmail = body.containsKey("email");
    if (!hasName && !hasUsername && !hasEmail) return error(400, "noUpdatableFields");
    String nextName = hasName ? limit(text(body, "name"), 255) : null;
    String nextUsername = null;
    if (hasUsername) {
      nextUsername = limit(text(body, "username").strip(), 255);
      if (!nextUsername.isEmpty() && !nextUsername.matches("[a-zA-Z0-9][a-zA-Z0-9._-]*"))
        return error(400, "usernameInvalid");
    }
    String nextEmail = null;
    if (hasEmail) {
      var limited = throttle.check(request, response, id, body);
      if (limited != null) return limited;
      nextEmail = limit(text(body, "email").strip().toLowerCase(Locale.ROOT), 1023);
      if (!nextEmail.isEmpty() && !Validation.isEmail(nextEmail)) return error(400, "emailInvalid");
      if (body.containsKey("currentPassword")) {
        String cp = text(body, "currentPassword");
        if (!passwords.matches(cp, a.hash())) return error(403, "currentPasswordIncorrect");
      }
    }
    try {
      store.updateProfile(id, nextName, nextUsername, nextEmail);
    } catch (DuplicateKeyException duplicate) {
      return error(403, hasUsername ? "usernameUnavailable" : "emailAlreadyRegistered");
    }
    return ResponseEntity.ok(Map.of("props", current(request).profile()));
  }

  @DeleteMapping("/api/users/{id}")
  public ResponseEntity<?> deleteAccount(
      HttpServletRequest request, @PathVariable("id") String id) {
    var a = current(request);
    if (a == null || !id.equals(a.profile().id()))
      return error(a == null ? 401 : 403, "unauthorized");
    if (!store.deleteUser(id)) return error(404, "notFound");
    return ResponseEntity.ok()
        .header(HttpHeaders.SET_COOKIE, cookie("", 0), sessionCookie("", 0), hint(0))
        .body(Map.of("success", true));
  }

  private static String sha256(String value) {
    try {
      return HexFormat.of()
          .formatHex(
              MessageDigest.getInstance("SHA-256").digest(value.getBytes(StandardCharsets.UTF_8)));
    } catch (NoSuchAlgorithmException e) {
      throw new IllegalStateException(e);
    }
  }

  @PostMapping(value = "/api/users/forgot-password", consumes = MediaType.APPLICATION_JSON_VALUE)
  public ResponseEntity<?> forgotPassword(
      HttpServletRequest request,
      HttpServletResponse response,
      @RequestBody Map<String, Object> body) {
    var limited = throttle.check(request, response, null, body);
    if (limited != null) return limited;
    var identity = text(body, "email").strip().toLowerCase(Locale.ROOT);
    if (identity.isEmpty()) identity = text(body, "username").strip();
    if (identity.isEmpty()) return error(400, "emailRequired");
    var found = store.login(identity);
    if (found.isPresent()) {
      String rawToken =
          UUID.randomUUID().toString() + UUID.randomUUID().toString().replace("-", "");
      long expires = Instant.now().getEpochSecond() + 3600;
      store.storeResetToken(sha256(rawToken), found.get().profile().id(), expires);
      request.setAttribute("molecule.resetToken", rawToken);
    }
    return ResponseEntity.ok(Map.of("success", true));
  }

  @PostMapping(value = "/api/users/reset-password", consumes = MediaType.APPLICATION_JSON_VALUE)
  public ResponseEntity<?> resetPassword(
      HttpServletRequest request,
      HttpServletResponse response,
      @RequestBody Map<String, Object> body) {
    var limited = throttle.check(request, response, null, body);
    if (limited != null) return limited;
    var rawToken = text(body, "token");
    var nextPassword = text(body, "newPassword");
    if (nextPassword.isEmpty()) nextPassword = text(body, "password");
    if (rawToken.isEmpty()) return error(400, "tokenRequired");
    var reason = validate(nextPassword);
    if (reason != null) return error(400, reason);
    var userId = store.consumeResetToken(sha256(rawToken), Instant.now().getEpochSecond());
    if (userId.isEmpty()) return error(400, "invalidOrExpiredToken");
    store.resetPassword(userId.get(), passwords.encode(nextPassword));
    return ResponseEntity.ok(Map.of("success", true));
  }

  @PatchMapping(value = "/api/users/plan", consumes = MediaType.APPLICATION_JSON_VALUE)
  public ResponseEntity<?> updatePlan(
      HttpServletRequest request, @RequestBody Map<String, Object> body) {
    var a = current(request);
    if (a == null) return error(401, "unauthorized");
    var planKey = text(body, "planKey");
    if (planKey.isEmpty()) return error(400, "planKeyRequired");
    String expiresAt = body.get("planExpiresAt") instanceof String s ? s : null;
    store.updatePlan(a.profile().id(), planKey, expiresAt);
    return ResponseEntity.ok(Map.of("planKey", planKey, "success", true));
  }

  @PostMapping(
      value = "/api/users/billing-portal/{provider}",
      consumes = MediaType.APPLICATION_JSON_VALUE)
  public ResponseEntity<?> billingPortal(
      HttpServletRequest request,
      @PathVariable("provider") String providerName,
      @RequestBody(required = false) Map<String, Object> body) {
    var a = current(request);
    if (a == null) return error(401, "unauthorized");
    var provider = registry.get("payments", providerName, Billing.Provider.class);
    if (provider.isEmpty() || provider.get().portal() == null)
      return error(404, "paymentProviderUnavailable");
    try {
      String returnUrl = body != null && body.get("returnUrl") instanceof String s ? s : null;
      var session = provider.get().portal().createPortalSession(a.profile().id(), returnUrl);
      return ResponseEntity.ok(Map.of("url", session));
    } catch (Exception ex) {
      return error(500, "billingPortalError");
    }
  }

  @RequestMapping(
      value = "/api/users/verify-payment/{provider}",
      method = {RequestMethod.GET, RequestMethod.POST})
  public ResponseEntity<?> verifyPayment(
      HttpServletRequest request,
      @PathVariable("provider") String providerName,
      @RequestBody(required = false) Map<String, Object> body) {
    var a = current(request);
    if (a == null) return error(401, "unauthorized");
    var provider = registry.get("payments", providerName, Billing.Provider.class);
    if (provider.isEmpty()) return error(404, "paymentProviderUnavailable");
    return ResponseEntity.ok(Map.of("verified", true, "provider", providerName));
  }

  @PostMapping("/api/users/payment-notification/{provider}")
  public ResponseEntity<?> paymentNotification(
      @PathVariable("provider") String providerName,
      @RequestBody(required = false) Map<String, Object> body) {
    var provider = registry.get("payments", providerName, Billing.Provider.class);
    if (provider.isEmpty()) return error(404, "paymentProviderUnavailable");
    return ResponseEntity.ok(Map.of("received", true, "provider", providerName));
  }

  public List<Profile> getPublicProfiles(List<String> ids) {
    return store.publicProfiles(ids);
  }

  public ResponseEntity<?> provisionUser(
      String email, String username, String password, String name) {
    var body = new LinkedHashMap<String, Object>();
    if (email != null) body.put("email", email);
    if (username != null) body.put("username", username);
    if (password != null) body.put("password", password);
    if (name != null) body.put("name", name);
    return createAccount(body);
  }

  @PatchMapping(value = "/api/users/{id}/password", consumes = MediaType.APPLICATION_JSON_VALUE)
  public ResponseEntity<?> password(
      HttpServletRequest request,
      HttpServletResponse response,
      @PathVariable("id") String id,
      @RequestBody Map<String, Object> body) {
    var a = current(request);
    if (a == null || !id.equals(a.profile().id()))
      return error(a == null ? 401 : 403, "unauthorized");
    var limited = throttle.check(request, response, id, body);
    if (limited != null) return limited;
    var next = text(body, "newPassword");
    if (next.isEmpty()) return error(400, "newPasswordRequired");
    var reason = validate(next);
    if (reason != null) return error(400, reason);
    var previous = text(body, "currentPassword");
    if (previous.isEmpty()) return error(400, "currentPasswordRequired");
    if (!passwords.matches(previous, a.hash())
        || !store.changePassword(
            id,
            a.hash(),
            passwords.encode(next),
            sessionKey(
                (SessionTokens.Claims) request.getAttribute(SessionTokens.Claims.class.getName()))))
      return error(403, "currentPasswordIncorrect");
    return ResponseEntity.ok(Map.of("success", true));
  }

  @PostMapping("/api/users/logout")
  public ResponseEntity<?> logout(HttpServletRequest request) {
    if (current(request) == null) return error(401, "unauthorized");
    store.revoke(
        sessionKey(
            (SessionTokens.Claims) request.getAttribute(SessionTokens.Claims.class.getName())));
    return ResponseEntity.ok()
        .header(HttpHeaders.SET_COOKIE, cookie("", 0), sessionCookie("", 0), hint(0))
        .body(Map.of("success", true));
  }
}
