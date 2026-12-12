package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import com.rabbitmq.client.ConnectionFactory;
import java.net.URI;
import java.util.*;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.springframework.core.env.*;

class ProviderTest {
  private static final ObjectMapper JSON = new ObjectMapper();

  private static void exercise(Cache cache) {
    try (cache) {
      var key = UUID.randomUUID().toString();
      assertFalse(cache.has(key));
      var value = JSON.createObjectNode().put("count", 42).put("title", "東京");
      cache.set(key, value, 31536000);
      assertEquals(value, cache.get(key).orElseThrow());
      cache.setMany(Map.of(key, value, "second", value), 30);
      assertEquals(
          Map.of(key, value, "second", value), cache.getMany(List.of(key, "second", "missing")));
      assertEquals(2, cache.deleteMany(List.of(key, "second", "missing")));
      assertFalse(cache.delete(key));
    }
  }

  @Test
  @EnabledIfEnvironmentVariable(named = "MOLECULE_JAVA_SERVICES", matches = "true")
  void liveCaches() throws Exception {
    var prefix = "molecule-java-" + UUID.randomUUID() + ":";
    exercise(Caches.redis(URI.create(System.getenv("REDIS_URL")), prefix));
    exercise(Caches.memcached(System.getenv("MEMCACHED_SERVERS"), prefix));
  }

  private static void deliveries(MessageQueue queue, String name) throws Exception {
    try (queue) {
      var body = JSON.createObjectNode().put("name", "café");
      var id = queue.send(name, body);
      assertEquals(1, queue.size(name));
      var first = queue.receive(name).orElseThrow();
      assertEquals(id, first.id());
      assertEquals(body, first.body());
      first.nack();
      first.ack();
      var retry = queue.receive(name).orElseThrow();
      assertEquals(first.id(), retry.id());
      retry.ack();
      assertTrue(queue.receive(name).isEmpty());
    }
  }

  @Test
  void localQueue() throws Exception {
    deliveries(Queues.memory(), "local");
  }

  @Test
  @EnabledIfEnvironmentVariable(named = "MOLECULE_JAVA_SERVICES", matches = "true")
  void rabbitRedelivery() throws Exception {
    var uri = URI.create(System.getenv("RABBITMQ_URL"));
    var name = "java-" + UUID.randomUUID();
    var factory = new ConnectionFactory();
    factory.setUri(uri);
    if ("/".equals(uri.getRawPath())) factory.setVirtualHost("/");
    try (var connection = factory.newConnection();
        var admin = connection.createChannel()) {
      admin.queueDeclare(name, true, false, false, Map.of());
      try {
        deliveries(Queues.rabbit(uri), name);
      } finally {
        admin.queueDelete(name);
      }
    }
  }

  @Test
  void providerRequests() throws Exception {
    var env = new StandardEnvironment();
    var marker = UUID.randomUUID().toString();
    var values = new HashMap<String, Object>();
    for (var key :
        List.of(
            "RESEND_API_KEY",
            "SENDGRID_API_KEY",
            "POSTHOG_API_KEY",
            "MIXPANEL_TOKEN",
            "DOPPLER_TOKEN")) values.put(key, marker);
    env.getPropertySources().addFirst(new MapPropertySource("test", values));
    var mail = new RemoteBonds.Email("from@example.test", "to@example.test", "subject", "body");
    for (var name : List.of("resend", "sendgrid")) {
      var provider =
          RemoteBonds.emails(
              name,
              env,
              (url, token, body) -> {
                assertEquals(marker, token);
                JsonNode data = JSON.valueToTree(body);
                assertEquals(mail.subject(), data.get("subject").asText());
                if (name.equals("resend")) {
                  assertEquals("https://api.resend.com/emails", url.toString());
                  assertEquals(mail.to(), data.get("to").asText());
                  return JSON.createObjectNode().put("id", "delivered");
                }
                assertEquals("https://api.sendgrid.com/v3/mail/send", url.toString());
                assertEquals(mail.to(), data.at("/personalizations/0/to/0/email").asText());
                return JSON.getNodeFactory().textNode("delivered");
              });
      assertEquals("delivered", provider.sendMail(mail));
    }
    for (var name : List.of("posthog", "mixpanel")) {
      List<JsonNode> requests = new ArrayList<>();
      var provider =
          RemoteBonds.analytics(
              name,
              env,
              (url, token, body) -> {
                assertNull(token);
                requests.add(JSON.valueToTree(body));
                return JSON.getNodeFactory().numberNode(1);
              });
      provider.track("signup", "one", Map.of("page", "home"));
      assertEquals(1, requests.size());
      var request = requests.getFirst();
      assertEquals("signup", request.at(name.equals("posthog") ? "/event" : "/0/event").asText());
      assertEquals(
          marker, request.at(name.equals("posthog") ? "/api_key" : "/0/properties/token").asText());
    }
    var secrets =
        RemoteBonds.secrets(
            "doppler",
            env,
            (url, token, body) -> {
              assertEquals(marker, token);
              assertNull(body);
              assertEquals("format=json", url.getQuery());
              return JSON.readTree("{\"EXAMPLE\":\"local\"}");
            });
    assertEquals("local", secrets.get("EXAMPLE").orElseThrow());
  }
}
