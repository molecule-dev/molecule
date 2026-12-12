package dev.molecule;

import jakarta.servlet.http.*;
import java.util.*;
import org.springframework.http.ResponseEntity;

final class AuthThrottle {
  private final RateLimit limits;

  AuthThrottle(BondRegistry registry) {
    limits = new RateLimit(registry);
  }

  ResponseEntity<?> check(
      HttpServletRequest request,
      HttpServletResponse response,
      String id,
      Map<String, Object> body) {
    return check(
        request, response, id, body, id == null ? "auth:auth:" : "auth:credential-change:", 10L);
  }

  ResponseEntity<?> factor(HttpServletRequest request, HttpServletResponse response, String id) {
    return check(request, response, id, Map.of(), "auth:2fa:", 5L);
  }

  private ResponseEntity<?> check(
      HttpServletRequest request,
      HttpServletResponse response,
      String id,
      Map<String, Object> body,
      String prefix,
      long max) {
    var buckets = new ArrayList<String>();
    buckets.add(prefix + "ip:" + Objects.requireNonNullElse(request.getRemoteAddr(), "unknown"));
    var accounts = new LinkedHashSet<String>();
    if (id != null) accounts.add(id);
    else {
      if (body.get("username") instanceof String username && !username.isBlank())
        accounts.add(username.strip());
      if (body.get("email") instanceof String email && !email.isBlank())
        accounts.add(email.strip().toLowerCase(Locale.ROOT));
    }
    accounts.forEach(value -> buckets.add(prefix + "acct:" + value.toLowerCase(Locale.ROOT)));
    RateLimit.Result tightest = null;
    long retry = 0;
    try {
      for (int i = 0; i < buckets.size(); i++) {
        var result =
            limits.consume(buckets.get(i), 1, new RateLimit.Limits(900000L, i == 0 ? 60L : max));
        if (tightest == null || result.remaining() < tightest.remaining()) tightest = result;
        if (!result.allowed())
          retry = Math.max(retry, Objects.requireNonNullElse(result.retryAfter(), 1L));
      }
    } catch (RuntimeException failure) {
      System.getLogger(AuthThrottle.class.getName())
          .log(System.Logger.Level.ERROR, "Authentication rate limit failed", failure);
      return null;
    }
    if (tightest != null) tightest.headers().forEach(response::setHeader);
    if (retry == 0) return null;
    response.setHeader("Retry-After", Long.toString(retry));
    return ResponseEntity.status(429)
        .body(
            Map.of(
                "error",
                "Too many attempts. Please wait and try again.",
                "errorKey",
                "user.error.tooManyRequests"));
  }
}
