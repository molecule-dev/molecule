package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import java.net.*;
import java.net.http.*;
import java.nio.file.Path;
import java.util.*;
import org.junit.jupiter.api.*;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext;
import org.springframework.context.annotation.Bean;

class BillingRoutesTest {
  @TempDir Path temp;

  static class Catalog {
    @Bean
    Billing.Settings settings() {
      return new Billing.Settings(
          Billing.defineTiers(
              List.of(
                  new Billing.Tier("free", "Free", null, null, List.of(), null, null),
                  new Billing.Tier(
                      "paid", "Plus", 1090L, null, List.of(), Map.of("n", 2), "plus"))));
    }
  }

  @Test
  void authenticatedRoutes() throws Exception {
    var mapper = new ObjectMapper();
    var application = new SpringApplication(BootTest.App.class, Catalog.class);
    try (var context =
            (ServletWebServerApplicationContext)
                application.run(
                    "--server.address=127.0.0.1",
                    "--server.port=0",
                    "--molecule.billing=true",
                    "--APP_ORIGIN=https://demo.test/",
                    "--SQLITE_PATH=" + temp.resolve("test.db"));
        var http = HttpClient.newHttpClient()) {
      var base = URI.create("http://127.0.0.1:" + context.getWebServer().getPort());
      class Client {
        JsonNode send(String path, Object body, String token, int expected) throws Exception {
          var builder =
              HttpRequest.newBuilder(base.resolve("/api/" + path))
                  .header("Content-Type", "application/json");
          if (body != null)
            builder.POST(HttpRequest.BodyPublishers.ofByteArray(mapper.writeValueAsBytes(body)));
          if (token != null) builder.header("Authorization", "Bearer " + token);
          var response = http.send(builder.build(), HttpResponse.BodyHandlers.ofString());
          assertEquals(expected, response.statusCode(), path);
          return mapper.readTree(response.body());
        }
      }
      var client = new Client();
      var price = Map.of("priceId", "plus");
      for (var route : List.of("checkout", "cancel", "portal", "status"))
        assertEquals(
            "auth.unauthorized",
            client
                .send("billing/" + route, route.equals("status") ? null : price, null, 401)
                .required("code")
                .asText());
      assertTrue(
          client
              .send("billing/tiers", null, null, 200)
              .at("/data/1/prices/0/stripePriceId")
              .isNull());
      var signup =
          client.send(
              "users",
              Map.of("email", "reader@example.invalid", "password", UUID.randomUUID().toString()),
              null,
              201);
      String token = signup.required("accessToken").asText();
      assertEquals(
          "free", client.send("billing/status", null, token, 200).required("planKey").asText());
      assertEquals(
          "billing.providerUnavailable",
          client.send("billing/checkout", price, token, 503).required("code").asText());
      var registry = context.getBean(BondRegistry.class);
      var database = new Database(registry);
      var account =
          database
              .findOne("users", List.of(new Database.Where("email", "=", "reader@example.invalid")))
              .orElseThrow();
      database.updateById("users", account.get("id"), Map.of("planKey", "paid"));
      assertEquals(
          "paid", client.send("billing/status", null, token, 200).required("planKey").asText());
      database.updateById(
          "users", account.get("id"), Map.of("planExpiresAt", "2000-01-01T00:00:00Z"));
      assertEquals(
          "free", client.send("billing/status", null, token, 200).required("planKey").asText());
      var calls = new ArrayList<String>();
      registry.bond(
          "payments",
          "fixture",
          new Billing.Provider(
              (user, item) -> {
                calls.add(user);
                return new Billing.Update("https://demo.test/" + item, false, null);
              },
              user -> {
                calls.add(user);
                return true;
              },
              (user, url) -> {
                calls.add(user);
                return url;
              }));
      assertEquals(
          "plus",
          client
              .send("billing/tiers", null, null, 200)
              .at("/data/1/prices/0/stripePriceId")
              .asText());
      assertEquals(
          "https://demo.test/plus",
          client.send("billing/checkout", price, token, 200).required("checkoutUrl").asText());
      assertEquals(
          "https://demo.test",
          client
              .send("billing/portal", Map.of("returnPath", "//evil.test"), token, 200)
              .required("url")
              .asText());
      assertTrue(
          client.send("billing/cancel", Map.of(), token, 200).required("canceled").asBoolean());
      assertEquals(3, calls.size());
      assertEquals(1, new HashSet<>(calls).size());
      assertFalse(calls.getFirst().isBlank());
    }
  }
}
