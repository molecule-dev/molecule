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
  private final PasswordEncoder passwords;
  private final String dummy;
  private final long lifetime;
  private final boolean production;
  private final SecureRandom random = new SecureRandom();
  private final Map<String, String> messages;

  public UserRoutes(BondRegistry registry, Environment env) throws IOException {
    store = registry.require("database", ResourceStore.class);
    passwords = registry.require("password", PasswordEncoder.class);
    dummy = passwords.encode(UUID.randomUUID().toString());
    lifetime = env.getProperty("JWT_EXPIRES_TIME", Long.class, 604800L);
    if (lifetime <= 0) throw new IllegalArgumentException("Invalid JWT_EXPIRES_TIME");
    production =
        "production".equals(env.getProperty("NODE_ENV"))
            || env.matchesProfiles("prod", "production");
    messages = LocaleCatalog.load("user").languages().get("en").messages();
  }

  private static String text(Map<String, Object> body, String key) {
    return body.get(key) instanceof String value ? value : "";
  }

  private static String limit(String s, int length) {
    return s.substring(0, Math.min(length, s.length()));
  }

  private ResponseEntity<?> error(int code, String key) {
    var id = "user.error." + key;
    var message = messages.getOrDefault(id, key).replace("{{min}}", "8").replace("{{max}}", "1024");
    return ResponseEntity.status(code).body(Map.of("errorKey", id, "error", message));
  }

  private static String digest(String value) {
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

  private String token(HttpServletRequest request) {
    var header = request.getHeader("Authorization");
    if (header != null) return header.startsWith("Bearer ") ? header.substring(7) : "";
    if (request.getCookies() != null)
      for (var c : request.getCookies()) if (cookieName().equals(c.getName())) return c.getValue();
    return "";
  }

  private String hint(long seconds) {
    return ResponseCookie.from("mol_auth", seconds > 0 ? "1" : "")
        .secure(production)
        .sameSite("Lax")
        .path("/")
        .maxAge(seconds)
        .build()
        .toString();
  }

  private String sessionCookie(String id, long seconds) {
    return ResponseCookie.from(production ? "__Host-sessionId" : "sessionId", id)
        .httpOnly(true)
        .secure(production)
        .sameSite("Lax")
        .path("/")
        .maxAge(seconds)
        .build()
        .toString();
  }

  private String cookie(String value, long seconds) {
    return ResponseCookie.from(cookieName(), value)
        .httpOnly(true)
        .secure(production)
        .sameSite("Lax")
        .path("/")
        .maxAge(seconds)
        .build()
        .toString();
  }

  Account current(HttpServletRequest request) {
    var value = token(request);
    if (value.isEmpty()) return null;
    return store.session(digest(value), Instant.now().getEpochSecond()).orElse(null);
  }

  private ResponseEntity<?> issue(Profile profile, int status) {
    var bytes = new byte[32];
    random.nextBytes(bytes);
    var value = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
    String sessionId = UUID.randomUUID().toString();
    store.issue(sessionId, digest(value), profile.id(), Instant.now().getEpochSecond() + lifetime);
    return ResponseEntity.status(status)
        .header(
            HttpHeaders.SET_COOKIE,
            cookie(value, lifetime),
            sessionCookie(sessionId, lifetime),
            hint(lifetime))
        .cacheControl(CacheControl.noStore())
        .body(Map.of("user", profile, "props", profile, "accessToken", value));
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
  public ResponseEntity<?> signup(@RequestBody Map<String, Object> body) {
    var password = text(body, "password");
    var reason = validate(password);
    if (reason != null) return error(400, reason);
    var email = limit(text(body, "email").strip().toLowerCase(Locale.ROOT), 1023);
    var username = limit(text(body, "username").strip(), 255);
    if (!username.isEmpty() && !username.matches("[a-zA-Z0-9._-]+"))
      return error(400, "usernameInvalid");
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
  public ResponseEntity<?> login(@RequestBody Map<String, Object> body) {
    var username = text(body, "username");
    var account = store.login(username.isEmpty() ? text(body, "email").strip() : username);
    var password = text(body, "password");
    if (password.length() > 1024
        || !passwords.matches(password, account.map(Account::hash).orElse(dummy))
        || account.isEmpty()) return error(403, "invalidCredentials");
    return issue(account.get().profile(), 200);
  }

  @GetMapping("/api/users/me")
  public ResponseEntity<?> self(HttpServletRequest request) {
    var a = current(request);
    if (a == null) return error(401, "unauthorized");
    Map<String, Object> result = new LinkedHashMap<>();
    result.put("props", a.profile());
    result.put("user", a.profile());
    result.put("twoFactorEnabled", false);
    result.put("hasPendingTwoFactor", false);
    if (request.getHeader("Authorization") != null) result.put("accessToken", token(request));
    return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(result);
  }

  @PatchMapping(value = "/api/users/{id}", consumes = MediaType.APPLICATION_JSON_VALUE)
  public ResponseEntity<?> patch(
      HttpServletRequest request,
      @PathVariable("id") String id,
      @RequestBody Map<String, Object> body) {
    var a = current(request);
    if (a == null || !id.equals(a.profile().id()))
      return error(a == null ? 401 : 403, "unauthorized");
    if (body.containsKey("name")) store.updateName(id, limit(text(body, "name"), 255));
    return ResponseEntity.ok(Map.of("props", current(request).profile()));
  }

  @PatchMapping(value = "/api/users/{id}/password", consumes = MediaType.APPLICATION_JSON_VALUE)
  public ResponseEntity<?> password(
      HttpServletRequest request,
      @PathVariable("id") String id,
      @RequestBody Map<String, Object> body) {
    var a = current(request);
    if (a == null || !id.equals(a.profile().id()))
      return error(a == null ? 401 : 403, "unauthorized");
    var next = text(body, "newPassword");
    if (next.isEmpty()) return error(400, "newPasswordRequired");
    var reason = validate(next);
    if (reason != null) return error(400, reason);
    var previous = text(body, "currentPassword");
    if (previous.isEmpty()) return error(400, "currentPasswordRequired");
    if (!passwords.matches(previous, a.hash())
        || !store.changePassword(id, a.hash(), passwords.encode(next), digest(token(request))))
      return error(403, "currentPasswordIncorrect");
    return ResponseEntity.ok(Map.of("success", true));
  }

  @PostMapping("/api/users/logout")
  public ResponseEntity<?> logout(HttpServletRequest request) {
    if (current(request) == null) return error(401, "unauthorized");
    store.revoke(digest(token(request)));
    return ResponseEntity.ok()
        .header(HttpHeaders.SET_COOKIE, cookie("", 0), sessionCookie("", 0), hint(0))
        .body(Map.of("success", true));
  }
}
