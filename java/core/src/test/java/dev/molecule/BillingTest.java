package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import dev.molecule.Billing.*;
import java.time.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class BillingTest {
  private static final ObjectMapper JSON = new ObjectMapper();
  private static final List<Tier> ITEMS =
      List.of(
          new Tier("free", "Free", null, null, List.of(), null, null),
          new Tier("paid", "Plus", 1090L, null, List.of("export"), Map.of("n", 2), "plus"),
          new Tier("year", "Annual", null, 9900L, List.of(), null, "annual"));
  private static final Tiers TIERS = Billing.defineTiers(ITEMS);

  private static <T> T checked(String mode, T value) {
    if (mode.equals("throw")) throw new IllegalStateException("test failure");
    if (mode.equals("config")) throw new Billing.NotConfigured(503, "missing configuration");
    return value;
  }

  @Test
  void publishedBillingMatrix() throws Exception {
    var node =
        new ProcessBuilder("node", "../reference/billing.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var ref = JSON.readTree(node.getInputStream());
    assertEquals(0, node.waitFor());
    var access = new ArrayList<Object>();
    access.add(
        assertThrows(IllegalArgumentException.class, () -> Billing.defineTiers(List.of()))
            .getMessage());
    access.add(
        assertThrows(
                IllegalArgumentException.class,
                () -> Billing.defineTiers(List.of(ITEMS.getFirst(), ITEMS.getFirst())))
            .getMessage());
    access.add(
        assertThrows(IllegalArgumentException.class, () -> TIERS.requireTier("x")).getMessage());
    var ids = List.of("free", "paid", "year", "unknown");
    for (String a : ids) for (String b : ids) access.add(TIERS.tierAtLeast(a, b));
    assertEquals(ref.required("access"), JSON.valueToTree(access));
    assertEquals(100, ref.required("rows").size());
    for (var row : ref.required("rows")) {
      String mode = row.required("scenario").asText();
      var calls = new ArrayList<List<String>>();
      var registry = new BondRegistry();
      registry.bond(
          "logger", (Logging.Logger) (level, args) -> assertEquals(Logging.Level.warn, level));
      registry.bond(
          "datastore",
          (Users)
              (table, id) -> {
                calls.add(List.of(table, id));
                return new Membership("paid", mode.equals("expired") ? Instant.EPOCH : null);
              });
      boolean empty = mode.equals("empty");
      var provider =
          switch (row.required("prefix").asText()) {
            case "on" ->
                new Billing.Provider(
                    (user, price) -> {
                      calls.add(List.of(user, price));
                      return checked(
                          mode,
                          empty
                              ? new Update(null, false, null)
                              : price.equals("annual")
                                  ? new Update(null, true, Map.of("plan", "year"))
                                  : new Update("https://demo.test/checkout", false, null));
                    },
                    user -> {
                      calls.add(List.of(user));
                      return checked(mode, !empty);
                    },
                    (user, url) -> {
                      calls.add(List.of(user, url));
                      return checked(mode, empty ? null : "https://demo.test/session");
                    });
            case "limited" -> new Billing.Provider(null, null, null);
            default -> null;
          };
      var billing =
          new Billing(
              new Settings(TIERS, provider, null, null, null, null),
              registry,
              Map.of("APP_ORIGIN", "https://app.test///"),
              Clock.systemUTC());
      String user = mode.equals("anon") ? null : "reader";
      var body = row.required("body");
      var result =
          switch (row.required("op").asText()) {
            case "tiers" -> new Result(200, Map.of("data", billing.tiers()));
            case "status" -> billing.status(user);
            case "checkout" ->
                billing.checkout(user, JSON.convertValue(body.get("priceId"), Object.class));
            case "cancel" -> billing.cancel(user);
            case "portal" ->
                billing.portal(
                    user,
                    body.path("returnPath").asText(null),
                    body.path("returnUrl").asText(null));
            default -> throw new AssertionError(row);
          };
      assertEquals(row.required("status").asInt(), result.status(), row::toString);
      assertEquals(row.required("result"), JSON.valueToTree(result.body()), row::toString);
      assertEquals(row.required("calls"), JSON.valueToTree(calls), row::toString);
    }
  }
}
