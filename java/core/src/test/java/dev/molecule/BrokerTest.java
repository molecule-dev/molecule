package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.*;
import dev.molecule.PushNotifications.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class BrokerTest {
  private static final ObjectMapper JSON =
      new ObjectMapper().setSerializationInclusion(JsonInclude.Include.NON_NULL);

  @Test
  void hostedServices() throws Exception {
    var process =
        new ProcessBuilder("node", "../reference/broker.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var lines = process.inputReader().lines().toList();
    assertEquals(0, process.waitFor());
    assertEquals(404, lines.size());
    int i = 0;
    for (var line : lines) {
      var row = JSON.readTree(line);
      var message = ++i + " " + row.get("id") + " " + row.get("method");
      var requests = JSON.createArrayNode();
      var registry = new BondRegistry();
      var http = new Http(registry);
      http.setClient(
          (url, options) -> {
            var headers = (Map<?, ?>) options.get("headers");
            requests.add(
                JSON.valueToTree(
                    List.of(
                        url,
                        options.get("method"),
                        headers.get("authorization"),
                        headers.get("content-type"),
                        options.get("body"))));
            assertEquals("manual", options.get("redirect"));
            assertEquals(
                switch (row.get("id").asText()) {
                  case "decide" -> 30000;
                  case "speech", "images" -> 120000;
                  case "content" -> 60000;
                  default -> 15000;
                },
                options.get("timeout"));
            return new Http.Response(
                row.get("status").asInt(),
                "",
                Map.of(),
                row.get("response").asText(),
                new Http.Request(url));
          });
      Object result;
      var args = row.path("args");
      var a = args.path(0);
      var b = args.path(1);
      try {
        var broker =
            new Broker(http, row.path("apiKey").asText(), row.path("servicesUrl").asText(), null);
        var push = new BrokerPush(broker);
        result =
            switch (row.path("method").asText()) {
              case "url" -> true;
              case "key" ->
                  Arrays.asList(
                      push.getPublicKey().orElse(null),
                      push.fetchPublicKey().orElseThrow(),
                      push.fetchPublicKey().orElseThrow(),
                      push.getPublicKey().orElseThrow());
              case "send" ->
                  push.send(
                      JSON.treeToValue(a, Subscription.class),
                      JSON.treeToValue(b, Payload.class),
                      JSON.treeToValue(args.get(2), Options.class));
              case "generateVapidKeys" -> push.generateVapidKeys();
              case "geocode" -> broker.geolocation().geocode(a.asText());
              case "reverseGeocode" ->
                  broker.geolocation().reverseGeocode(a.asDouble(), b.asDouble());
              case "distance" ->
                  broker
                      .geolocation()
                      .distance(
                          JSON.treeToValue(a, Geolocation.LatLng.class),
                          JSON.treeToValue(b, Geolocation.LatLng.class),
                          args.get(2).asText());
              case "decide" ->
                  broker.decisions().decide(JSON.treeToValue(a, Decisions.Input.class));
              case "synthesize" ->
                  new BrokerSpeech(broker, null, null)
                      .synthesize(JSON.treeToValue(a, Speech.Synthesis.class));
              case "transcribe" ->
                  new BrokerSpeech(broker, null, null)
                      .transcribe(JSON.treeToValue(a, Speech.Recording.class));
              case "generate" ->
                  new BrokerImages(broker)
                      .generate(JSON.treeToValue(a, BrokerImages.Request.class));
              case "fetch", "extract" -> {
                var content = new BrokerContent(broker);
                var src = JSON.treeToValue(a, WebContent.WebContentSource.class);
                var options = JSON.treeToValue(args.get(1), WebContent.WebContentOptions.class);
                yield "fetch".equals(row.get("method").asText())
                    ? content.fetch(src, options)
                    : content.extract(src, options);
              }
              case "search" -> {
                var service = new WebSearch(registry);
                service.setProvider(broker.webSearch());
                yield service.search(a.asText(), JSON.treeToValue(b, WebSearch.Options.class));
              }
              default -> throw new AssertionError(message);
            };
      } catch (Broker.Failure e) {
        var error = JSON.createObjectNode().put("status", e.status).put("message", e.getMessage());
        if (e.errorKey != null) error.put("errorKey", e.errorKey);
        result = error;
      } catch (BrokerPush.PushServiceError e) {
        result =
            Map.of(
                "message",
                e.getMessage(),
                "headers",
                e.headers,
                "statusCode",
                e.statusCode,
                "body",
                e.body);
      } catch (IllegalArgumentException e) {
        result = Map.of("message", e.getMessage());
      }
      var expected = row.get("result");
      if (result instanceof Double value) assertEquals(expected.asDouble(), value, 1e-9, message);
      else {
        JsonNode actual = JSON.readTree(JSON.writeValueAsBytes(result));
        assertTrue(
            equal(expected, actual),
            () -> message + " expected " + expected + " received " + actual);
      }
      assertTrue(
          equal(row.get("requests"), requests),
          () -> message + " expected " + row.get("requests") + " received " + requests);
    }
  }

  private static boolean equal(JsonNode a, JsonNode b) {
    return a.equals(
        (x, y) ->
            x.isNumber() && y.isNumber()
                ? x.decimalValue().compareTo(y.decimalValue())
                : x.equals(y) ? 0 : 1,
        b);
  }
}
