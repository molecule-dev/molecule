package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.*;
import java.time.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class PayPalTest {
  @Test
  void publishedPayments() throws Exception {
    var p =
        new ProcessBuilder("node", "../reference/paypal.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var json = new ObjectMapper();
    var data = json.readTree(p.getInputStream());
    assertEquals(0, p.waitFor());
    var clock = Clock.fixed(Instant.ofEpochMilli(data.get("now").asLong()), ZoneOffset.UTC);
    var registry = new BondRegistry();
    var api =
        new PayPal(
            registry,
            Map.of(
                "PAYPAL_CLIENT_ID",
                "test",
                "PAYPAL_CLIENT_SECRET",
                "fixture",
                "PAYPAL_WEBHOOK_ID",
                "example",
                "APP_ORIGIN",
                "https://app.example.test"),
            clock);
    assertEquals(196, data.get("rows").size());
    var headers =
        json.convertValue(
            data.get("headers"),
            new com.fasterxml.jackson.core.type.TypeReference<Map<String, Object>>() {});
    var updates = json.copy().setSerializationInclusion(JsonInclude.Include.NON_NULL);
    for (var row : data.get("rows")) {
      var calls = row.get("calls").iterator();
      var sub = row.get("subscription");
      var id = sub.get("id").asText();
      var plan = row.get("plan");
      var price = plan.get("id").asText();
      registry.bond(
          "paymentRecords",
          (Payments.Records)
              (user, provider) -> {
                assertEquals("alice", user);
                assertEquals("paypal", provider);
                return row.get("stored").asBoolean() ? id : null;
              });
      new Http(registry)
          .setClient(
              (url, options) -> {
                var c = calls.next();
                assertEquals("manual", options.get("redirect"));
                assertEquals(c.get("url").asText(), url);
                assertEquals(c.get("method").asText(), options.get("method"));
                assertEquals(c.get("headers"), json.valueToTree(options.get("headers")));
                if (!c.has("body")) assertNull(options.get("body"));
                else if (c.get("body").isTextual())
                  assertEquals(c.get("body").asText(), options.get("body"));
                else assertEquals(c.get("body"), json.readTree(options.get("body").toString()));
                return new Http.Response(
                    c.get("status").asInt(),
                    "",
                    Map.of(),
                    c.get("response"),
                    new Http.Request(url));
              });
      assertEquals(
          row.get("normalized"), json.valueToTree(PayPal.normalizeSubscription(sub, plan)));
      assertEquals(row.get("subscriptionResult"), json.valueToTree(api.verifySubscription(id)));
      assertEquals(
          row.get("orderResult"),
          json.valueToTree(api.verifySubscription(row.at("/order/id").asText())));
      assertNull(api.handleWebhookEvent(json.writeValueAsBytes(row.get("event")), Map.of()));
      assertNull(api.handleWebhookEvent(new byte[] {1}, headers));
      assertEquals(
          row.get("webhook"),
          json.valueToTree(
              api.handleWebhookEvent(json.writeValueAsBytes(row.get("event")), headers)));
      assertEquals(
          row.get("update"),
          updates.valueToTree(api.updateSubscription("alice", price, row.get("quantity").asInt())));
      assertEquals(row.get("cancel").asBoolean(), api.cancelSubscription("alice"));
      assertEquals(row.at("/created/id").asText(), api.createProduct("item", "new", null));
      if (row.has("planId"))
        assertEquals(
            row.at("/planId/id").asText(),
            api.createPlan(new PayPal.Plan("prod", "item", "MONTH", null, "12.00", null)));
      assertEquals(
          row.get("purchase"),
          json.valueToTree(
              api.createOrder(
                  "2.00",
                  null,
                  "sku",
                  new PayPal.Options("return", "cancel", "alice", "fixture"))));
      assertFalse(calls.hasNext());
    }
    var missing = new PayPal(registry, Map.of(), clock);
    assertThrows(Secrets.NotConfigured.class, () -> missing.verifySubscription("I-1"));
  }

  @Test
  void transportFailures() throws Exception {
    var server =
        com.sun.net.httpserver.HttpServer.create(new java.net.InetSocketAddress("127.0.0.1", 0), 0);
    var requests = new java.util.concurrent.atomic.AtomicInteger();
    server.createContext(
        "/",
        exchange -> {
          try (exchange) {
            boolean token = exchange.getRequestURI().getPath().endsWith("/token");
            var status = token ? (requests.incrementAndGet() == 1 ? 401 : 200) : 422;
            var response =
                switch (status) {
                  case 401 ->
                      Map.of("error", "invalid_client", "error_description", "Bad credentials");
                  case 200 -> Map.of("access_token", "demo");
                  default ->
                      Map.of("message", "Bad product", "name", "INVALID", "debug_id", "example");
                };
            var bytes = new ObjectMapper().writeValueAsBytes(response);
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            exchange.sendResponseHeaders(status, bytes.length);
            exchange.getResponseBody().write(bytes);
          }
        });
    server.start();
    try {
      var api =
          new PayPal(
              new BondRegistry(),
              Map.of(
                  "PAYPAL_CLIENT_ID",
                  "test",
                  "PAYPAL_CLIENT_SECRET",
                  "fixture",
                  "PAYPAL_BASE_URL",
                  "http://127.0.0.1:" + server.getAddress().getPort() + "///"),
              Clock.systemUTC());
      var auth = assertThrows(PayPal.ApiError.class, () -> api.getPlan("plan"));
      assertEquals(401, auth.status);
      assertEquals("invalid_client", auth.paypalName);
      assertEquals("PayPal OAuth token request failed (401): Bad credentials", auth.getMessage());
      for (int i = 0; i < 3; i++) {
        var bad = assertThrows(PayPal.ApiError.class, () -> api.getPlan("bad product"));
        assertEquals(
            "PayPal GET /v1/billing/plans/bad%20product failed (422): Bad product",
            bad.getMessage());
        assertEquals(422, bad.status);
        assertEquals("INVALID", bad.paypalName);
        assertEquals("example", bad.debugId);
      }
      assertEquals(2, requests.get());
    } finally {
      server.stop(0);
    }
  }
}
