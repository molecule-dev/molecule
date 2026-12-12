package dev.molecule;

import jakarta.servlet.http.HttpServletRequest;
import java.util.*;
import org.springframework.core.env.Environment;
import org.springframework.http.*;
import org.springframework.web.bind.annotation.*;

@RestController
@org.springframework.boot.autoconfigure.condition.ConditionalOnProperty(
    name = "molecule.billing",
    havingValue = "true")
@RequestMapping("/api/billing")
public class BillingRoutes {
  private final Billing billing;
  private final UserRoutes auth;

  public BillingRoutes(
      Billing.Settings options, BondRegistry registry, UserRoutes auth, Environment environment) {
    this.auth = auth;
    Map<String, String> env = new HashMap<>();
    for (String key : List.of("PORT", "APP_ORIGIN", "ORIGIN"))
      env.put(key, environment.getProperty(key, ""));
    billing = new Billing(options, registry, env, java.time.Clock.systemUTC());
  }

  private String user(HttpServletRequest request) {
    var current = auth.current(request);
    return current == null ? null : current.profile().id();
  }

  private static ResponseEntity<?> send(Billing.Result result) {
    return ResponseEntity.status(result.status()).body(result.body());
  }

  @GetMapping("/tiers")
  public Map<String, Object> tiers() {
    return Map.of("data", billing.tiers());
  }

  @GetMapping("/status")
  public ResponseEntity<?> status(HttpServletRequest req) {
    return send(billing.status(user(req)));
  }

  @PostMapping("/checkout")
  public ResponseEntity<?> checkout(
      HttpServletRequest req, @RequestBody(required = false) Map<String, Object> body) {
    return send(billing.checkout(user(req), body == null ? null : body.get("priceId")));
  }

  @PostMapping("/cancel")
  public ResponseEntity<?> cancel(HttpServletRequest req) {
    return send(billing.cancel(user(req)));
  }

  @PostMapping("/portal")
  public ResponseEntity<?> portal(
      HttpServletRequest req, @RequestBody(required = false) Map<String, Object> body) {
    return send(
        billing.portal(
            user(req),
            body == null ? null : body.get("returnPath"),
            body == null ? null : body.get("returnUrl")));
  }
}
