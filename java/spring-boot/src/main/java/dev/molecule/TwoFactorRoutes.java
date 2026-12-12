package dev.molecule;

import dev.molecule.ResourceStore.*;
import jakarta.servlet.http.*;
import java.util.*;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.core.env.Environment;
import org.springframework.http.*;
import org.springframework.web.bind.annotation.*;

@RestController
@ConditionalOnProperty(name = "molecule.two-factor")
final class TwoFactorRoutes {
  private final UserRoutes users;
  private final ResourceStore store;
  private final AuthThrottle throttle;
  private final TwoFactor.Provider provider;
  private final String app;

  TwoFactorRoutes(UserRoutes users, BondRegistry registry, Environment env) {
    this.users = users;
    store = registry.require("database", ResourceStore.class);
    throttle = new AuthThrottle(registry);
    provider = registry.require("two-factor", TwoFactor.Provider.class);
    app = env.getProperty("APP_NAME", "App");
  }

  @PostMapping("/api/users/{id}/verify-two-factor")
  ResponseEntity<?> manage(
      HttpServletRequest request,
      HttpServletResponse response,
      @PathVariable("id") String id,
      @RequestBody(required = false) Object raw) {
    var account = users.current(request);
    if (account == null || !id.equals(account.profile().id()))
      return users.error(account == null ? 401 : 403, "unauthorized");
    var limited = throttle.factor(request, response, id);
    if (limited != null) return limited;
    var body = raw instanceof Map<?, ?> m ? m : Map.of();
    var action = body.get("action");
    try {
      if ("setup".equals(action)) {
        var secret = provider.generateSecret();
        var username = account.profile().username();
        var urls =
            provider.getUrls(
                new TwoFactor.UrlParams(
                    username == null || username.isEmpty() ? id : username, app, secret));
        store.pending(id, secret);
        return ResponseEntity.ok()
            .cacheControl(CacheControl.noStore())
            .body(
                Map.of("secret", secret, "keyUrl", urls.keyUrl(), "QRImageUrl", urls.QRImageUrl()));
      }
      boolean enable = "enable".equals(action);
      if (!enable && !"disable".equals(action)) return users.error(400, "invalidAction");
      if (!(body.get("token") instanceof String token) || token.isEmpty())
        return users.error(400, "tokenRequired");
      var factor = store.factor(id);
      var secret = enable ? factor.pending() : factor.active();
      if (secret == null)
        return users.error(400, enable ? "noPendingTwoFactorSetup" : "twoFactorNotEnabled");
      var result = provider.verify(new TwoFactor.VerifyParams(secret, token, factor.step(), null));
      if (!result.valid()
          || !store.consume(
              id, factor, result.timeStep(), enable ? Operation.ENABLE : Operation.DISABLE))
        return users.error(403, "invalidToken");
      return ResponseEntity.ok(Map.of("twoFactorEnabled", enable));
    } catch (java.io.IOException | RuntimeException failure) {
      return users.error(500, "twoFactorOperationFailed");
    }
  }
}
