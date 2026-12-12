package dev.molecule;

import static java.nio.charset.StandardCharsets.UTF_8;
import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.*;
import java.net.URLDecoder;
import java.time.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class StripePaymentsTest {
  private static JsonNode wire(ObjectMapper json, Object value) throws Exception {
    return json.readTree(json.writeValueAsBytes(value));
  }

  @Test
  void publishedPayments() throws Exception {
    var p =
        new ProcessBuilder("node", "../reference/stripe.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var json = new ObjectMapper();
    var data = json.readTree(p.getInputStream());
    assertEquals(0, p.waitFor());
    var clock = Clock.fixed(Instant.ofEpochMilli(data.get("now").asLong()), ZoneOffset.UTC);
    var registry = new BondRegistry();
    var api =
        new StripePayments(
            registry,
            Map.of(
                "STRIPE_CONNECT_WEBHOOK_SECRET",
                "fixture-connect",
                "STRIPE_SECRET_KEY",
                "fixture",
                "STRIPE_WEBHOOK_SECRET",
                "fixture-signing",
                "APP_ORIGIN",
                "https://app.example.test"),
            clock);
    assertEquals(180, data.get("rows").size());
    var updates = json.copy().setSerializationInclusion(JsonInclude.Include.NON_NULL);
    for (var row : data.get("rows")) {
      var calls = row.get("calls").iterator();
      int i = row.get("i").asInt();
      registry.bond(
          "paymentRecords",
          new Payments.Records() {
            @Override
            public String subscriptionId(String user, String provider) {
              assertEquals("alice", user);
              assertEquals("stripe", provider);
              return row.get("stored").asBoolean() ? "sub_x" : null;
            }

            @Override
            public String customerId(String user, String provider) {
              return subscriptionId(user, provider) != null ? "cus_x" : null;
            }
          });
      new Http(registry)
          .setClient(
              (url, options) -> {
                var c = calls.next();
                assertEquals("manual", options.get("redirect"));
                assertEquals("https://api.stripe.com" + c.get("path").asText(), url);
                assertEquals(c.get("method").asText(), options.get("method"));
                var headers = (Map<?, ?>) options.get("headers");
                assertEquals(c.path("account").textValue(), headers.get("Stripe-Account"));
                assertEquals(c.get("version").asText(), headers.get("Stripe-Version"));
                assertEquals("Bearer fixture", headers.get("Authorization"));
                if (c.has("key"))
                  assertEquals(c.get("key").textValue(), headers.get("Idempotency-Key"));
                else if ("POST".equals(options.get("method")))
                  assertNotNull(headers.get("Idempotency-Key"));
                var body = options.getOrDefault("body", "").toString();
                var params = json.createObjectNode();
                if (!body.isEmpty())
                  for (var pair : body.split("&")) {
                    var kv = pair.split("=", 2);
                    params.put(URLDecoder.decode(kv[0], UTF_8), URLDecoder.decode(kv[1], UTF_8));
                  }
                assertEquals(c.get("params"), params);
                return new Http.Response(
                    200, "", Map.of(), c.get("response"), new Http.Request(url));
              });
      assertEquals(
          row.get("normalized"),
          wire(json, StripePayments.normalizeSubscription(api.getSubscription("sub_x"))));
      assertEquals(
          row.get("verify"), wire(json, api.verifySubscription(i % 2 == 1 ? "cs_x" : "sub_x")));
      assertEquals(
          row.get("update"),
          updates.valueToTree(api.updateSubscription("alice", "new", row.get("quantity").asInt())));
      assertEquals(row.get("cancel").asBoolean(), api.cancelSubscription("alice"));
      assertEquals(row.get("portal"), wire(json, api.portal("alice", null)));
      var metadata = Map.of("userId", "alice");
      assertEquals(
          row.get("setup"),
          wire(json, api.createSetupIntent(i % 3 == 0 ? null : "cus_x", metadata, "test_key")));
      assertEquals(row.get("card"), wire(json, api.getPaymentMethod("pm_x")));
      assertEquals(row.get("detach").asBoolean(), api.detachPaymentMethod("pm_x"));
      assertEquals(
          row.get("overage"),
          wire(
              json,
              api.reportUsageOverage(
                  new StripePayments.Amount("cus_x", 127.5, null, "new", metadata, "usage"),
                  "extra",
                  null)));
      assertEquals(
          row.get("charge"),
          wire(
              json,
              api.chargeOffSession(
                  new StripePayments.Amount("cus_x", 127.5, null, "new", metadata, "charge"),
                  i % 5 == 0 ? "pm_x" : null)));
      var payload = row.get("payload").asText();
      var headers = Map.of("Stripe-Signature", List.of(row.get("signature").asText()));
      assertEquals(
          row.get("event"), wire(json, api.handleWebhookEvent(payload.getBytes(UTF_8), headers)));
      assertNull(api.handleWebhookEvent((payload + " ").getBytes(UTF_8), headers));
      var profile =
          new StripePayments.BusinessProfile(
              "Alice", null, "example", "support@example.test", null, null);
      assertEquals(
          row.get("account"),
          wire(
              json,
              api.createConnectedAccount(
                  new StripePayments.AccountOptions(
                      "express", "US", "alice@example.test", profile, metadata, "test_key"))));
      assertEquals(
          row.get("link"),
          wire(
              json,
              api.createAccountLink("acct", "return", "refresh", "account_onboarding", "link")));
      assertEquals(
          row.get("transfer"),
          wire(
              json,
              api.createTransfer(
                  new StripePayments.TransferOptions(
                      101, "usd", "acct", "source", "group", metadata, "test_key"))));
      assertEquals(
          row.get("payout"),
          wire(
              json,
              api.createPayout(
                  new StripePayments.PayoutOptions(
                      "acct", 102, "usd", "standard", metadata, "test_key"))));
      assertEquals(row.get("status"), wire(json, api.getAccountStatus("acct")));
      var connectHeaders =
          json.convertValue(
              row.get("connectHeaders"),
              new com.fasterxml.jackson.core.type.TypeReference<Map<String, Object>>() {});
      var raw = row.get("connectPayload").asText().getBytes(UTF_8);
      assertEquals(row.get("connect"), wire(json, api.processConnectWebhook(connectHeaders, raw)));
      assertThrows(SecurityException.class, () -> api.processConnectWebhook(headers, raw));
      assertNull(api.handleWebhookEvent(raw, connectHeaders));
      assertFalse(calls.hasNext());
    }
  }
}
