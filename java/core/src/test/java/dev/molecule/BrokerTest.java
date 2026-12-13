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
    assertEquals(849, lines.size());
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
                  case "transform" -> 30000;
                  case "uptime" -> 45000;
                  case "screen", "render", "ocr", "pdf", "summary", "embed", "content" -> 60000;
                  default -> 15000;
                },
                options.get("timeout"));
            return new Http.Response(
                row.get("status").asInt(),
                "",
                Map.of("retry-after", "2.3"),
                row.get("response").asText(),
                new Http.Request(url));
          });
      Object result;
      var args = row.path("args");
      var a = args.path(0);
      var b = args.path(1);
      try {
        var broker =
            Set.of("ocr", "pdf", "summary", "embed").contains(row.get("id").asText())
                ? Broker.restricted(
                    http, row.path("apiKey").asText(), row.path("servicesUrl").asText(), null)
                : new Broker(
                    http, row.path("apiKey").asText(), row.path("servicesUrl").asText(), null);
        var push = new BrokerPush(broker);
        var pdf = new BrokerPdf(broker);
        var transform = new BrokerTransform(broker);
        byte[] image = row.get("id").asText().equals("transform") ? a.binaryValue() : null;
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
              case "embed" ->
                  new BrokerEmbeddings(broker, null, null)
                      .embed(JSON.treeToValue(a, Embeddings.Params.class));
              case "summarize" ->
                  new BrokerSummarization(broker)
                      .summarize(JSON.treeToValue(a, Summarization.Input.class));
              case "recognize" ->
                  new BrokerDocuments(broker)
                      .recognize(
                          JSON.treeToValue(a, Ocr.Input.class),
                          JSON.treeToValue(args.get(1), Ocr.Options.class));
              case "extractPdf" ->
                  new BrokerDocuments(broker)
                      .extract(
                          JSON.treeToValue(a, DocumentText.Input.class),
                          JSON.treeToValue(args.get(1), DocumentText.Options.class));
              case "render" ->
                  pdf.render(a.asText(), JSON.treeToValue(args.get(1), Pdf.PDFOptions.class));
              case "fromHTML" -> pdf.fromHTML(a.asText(), null);
              case "fromTemplate" -> pdf.fromTemplate(a.asText(), Map.of(), null);
              case "merge" -> pdf.merge(Arrays.asList(JSON.treeToValue(a, byte[][].class)));
              case "addWatermark" ->
                  pdf.addWatermark(
                      a.binaryValue(),
                      b.asText(),
                      JSON.treeToValue(args.get(2), Pdf.WatermarkOptions.class));
              case "transform" ->
                  transform.transform(
                      image,
                      JSON.convertValue(
                          b,
                          new com.fasterxml.jackson.core.type.TypeReference<
                              List<Map<String, Object>>>() {}));
              case "resize" ->
                  transform.resize(image, JSON.treeToValue(b, Images.ResizeOptions.class));
              case "crop" -> transform.crop(image, JSON.treeToValue(b, Images.CropOptions.class));
              case "rotate" ->
                  transform.rotate(image, JSON.treeToValue(b, Images.RotateOptions.class));
              case "flip" -> transform.flip(image);
              case "flop" -> transform.flop(image);
              case "getMetadata" -> transform.getMetadata(image);
              case "thumbnail" -> transform.thumbnail(image, b.asDouble());
              case "convert" ->
                  transform.convert(image, b.asText(), args.has(2) ? args.get(2).asDouble() : null);
              case "optimize" ->
                  transform.optimize(
                      image, JSON.treeToValue(args.get(1), Images.OptimizeOptions.class));
              case "capture", "captureWithMeta" -> {
                var screen = new BrokerScreenshots(broker);
                var src = JSON.treeToValue(a, Screenshots.Source.class);
                var options = JSON.treeToValue(args.get(1), Screenshots.Options.class);
                yield "capture".equals(row.get("method").asText())
                    ? screen.capture(src, options)
                    : screen.captureWithMeta(src, options);
              }
              case "probe" -> new BrokerUptime(broker).probeOptions(Broker.fields(a));
              case "scheduleMonitor" -> new BrokerUptime(broker).scheduleMonitor(Broker.fields(a));
              case "listMonitors" -> new BrokerUptime(broker).listMonitors();
              case "monitorHistory" ->
                  new BrokerUptime(broker)
                      .monitorHistory(a.asText(), args.has(1) ? b.asDouble() : null);
              case "removeMonitor" -> new BrokerUptime(broker).removeMonitor(a.asText());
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
        if (e.retryAfterSeconds != null) error.put("retryAfterSeconds", e.retryAfterSeconds);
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

  @Test
  void batchExchange() throws Exception {
    var server =
        com.sun.net.httpserver.HttpServer.create(new java.net.InetSocketAddress("127.0.0.1", 0), 0);
    var requests = new java.util.concurrent.CopyOnWriteArrayList<JsonNode>();
    server.createContext(
        "/embeddings/embed",
        exchange -> {
          try (exchange) {
            assertEquals("Bearer fixture", exchange.getRequestHeaders().getFirst("authorization"));
            assertEquals("POST", exchange.getRequestMethod());
            var body = JSON.readTree(exchange.getRequestBody());
            requests.add(body);
            var input = body.path("input");
            var result = JSON.createObjectNode().put("model", "served");
            int status = 200;
            switch (input.get(0).asText()) {
              case "oversized-error" -> {
                status = 429;
                result.put("errorKey", "broker.error.rateLimited").put("error", "x".repeat(9000));
                exchange.getResponseHeaders().set("retry-after", "9");
              }
              case "redirect" -> {
                status = 302;
                exchange.getResponseHeaders().set("location", "/unexpected");
              }
              default -> {
                var vectors = result.putArray("embeddings");
                for (var value : input)
                  vectors.addArray().add(value.asText().length()).add(0.5).add(0);
                result
                    .putObject("usage")
                    .put("promptTokens", input.size())
                    .put("totalTokens", input.size() + 1);
              }
            }
            byte[] bytes = JSON.writeValueAsBytes(result);
            exchange.sendResponseHeaders(status, bytes.length);
            exchange.getResponseBody().write(bytes);
          }
        });
    server.start();
    try {
      String url = "http://127.0.0.1:" + server.getAddress().getPort();
      var service =
          new BrokerEmbeddings(
              Broker.restricted(new Http(new BondRegistry()), "fixture", url, null), "default", 3);
      var rows = new ArrayList<Object>();
      for (var input :
          List.of(
              List.<String>of(),
              List.of("one"),
              java.util.stream.IntStream.range(0, 520).mapToObj(i -> "word" + i).toList(),
              Collections.nCopies(27, "x".repeat(32000)),
              List.of("oversized-error"),
              List.of("redirect"))) {
        try {
          rows.add(service.embed(new Embeddings.Params(input, null, null, null, null)));
        } catch (Broker.Failure error) {
          rows.add(
              Arrays.asList(
                  error.getMessage(), error.status, error.errorKey, error.retryAfterSeconds));
        }
      }
      var process =
          new ProcessBuilder("node", "../reference/broker-batches.mjs", url)
              .redirectError(ProcessBuilder.Redirect.INHERIT)
              .start();
      var expected = JSON.readTree(process.getInputStream());
      assertEquals(0, process.waitFor());
      assertEquals(18, requests.size());
      assertEquals(requests.subList(0, 9), requests.subList(9, 18));
      assertEquals(
          List.of(1, 256, 256, 8, 12, 12, 3, 1, 1),
          requests.subList(0, 9).stream().map(r -> r.path("input").size()).toList());
      assertTrue(
          equal(expected, JSON.valueToTree(rows)),
          () -> "Java " + rows.subList(4, 6) + " npm " + expected.get(4) + " " + expected.get(5));
    } finally {
      server.stop(0);
    }
  }
}
