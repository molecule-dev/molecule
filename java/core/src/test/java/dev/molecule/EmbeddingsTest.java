package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import com.sun.net.httpserver.HttpServer;
import java.io.*;
import java.net.*;
import java.util.*;
import java.util.concurrent.*;
import org.junit.jupiter.api.Test;

class EmbeddingsTest {
  private static final ObjectMapper JSON = new ObjectMapper();
  private final List<Object> requests = new CopyOnWriteArrayList<>();
  private int retries;

  private void handle(com.sun.net.httpserver.HttpExchange exchange) throws IOException {
    try (exchange) {
      var data = JSON.readTree(exchange.getRequestBody());
      requests.add(
          List.of(
              exchange.getRequestURI().getPath(),
              exchange.getRequestMethod(),
              exchange.getRequestHeaders().getFirst("Authorization"),
              data));
      String text = data.at("/input/0").asText();
      int status =
          switch (text) {
            case "retry" -> retries++ % 2 == 0 ? 503 : 200;
            case "busy" -> 429;
            case "redirect" -> 302;
            case "unauthorized" -> 401;
            default -> 200;
          };
      var response = JSON.createObjectNode().put("model", "server");
      var rows = response.putArray("data");
      for (int i = data.get("input").size() - 1; i >= 0; i--) {
        if (text.equals("missing")) break;
        var row = rows.addObject().put("index", text.equals("index") ? 42 : i);
        var vector = row.putArray("embedding");
        if (!text.equals("invalid")) vector.add(i + .25).add(-.5);
      }
      response.putObject("usage").put("prompt_tokens", 3).put("total_tokens", 5);
      var body =
          switch (text) {
            case "array" -> new byte[] {91, 93};
            case "json" -> new byte[] {123};
            default -> JSON.writeValueAsBytes(response);
          };
      exchange.getResponseHeaders().set("Content-Type", "application/json");
      exchange.getResponseHeaders().set("Retry-After", "0");
      if (status == 302) exchange.getResponseHeaders().set("Location", "/v1/embeddings");
      exchange.sendResponseHeaders(status, body.length);
      exchange.getResponseBody().write(body);
    }
  }

  @Test
  void publishedEmbeddings() throws Exception {
    var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.createContext("/", this::handle);
    server.start();
    try {
      var base = "http://127.0.0.1:" + server.getAddress().getPort();
      var node =
          new ProcessBuilder("node", "../reference/embeddings.mjs", base)
              .redirectError(ProcessBuilder.Redirect.INHERIT)
              .start();
      var expected = JSON.readTree(node.getInputStream());
      assertEquals(0, node.waitFor());
      var calls = List.copyOf(requests);
      requests.clear();
      var p = new OpenAiEmbeddings(base + "/v1/", "fixture", null, null, 2);
      var out = new ArrayList<Object>();
      out.add(p.name());
      out.add(p.embed(new Embeddings.Params(List.of(), null, null, null, null)));
      out.add(p.embed(new Embeddings.Params(List.of("a", "b", "c"), "custom", 2, null, null)));
      out.add(p.embedQuery("q"));
      out.add(p.embedDocuments(List.of("d")));
      for (String text :
          List.of(
              "retry",
              "invalid",
              "index",
              "missing",
              "array",
              "json",
              "busy",
              "redirect",
              "unauthorized")) {
        try {
          out.add(p.embedQuery(text));
        } catch (IOException e) {
          out.add(
              List.of(
                  e.getMessage(),
                  e instanceof OpenAiEmbeddings.RequestError error ? error.status() : 0));
        }
      }
      out.add(
          assertThrows(
                  IllegalArgumentException.class,
                  () -> new OpenAiEmbeddings("ftp://example.test", "", null, null, 2))
              .getMessage());
      out.add(
          assertThrows(
                  IllegalArgumentException.class,
                  () -> new OpenAiEmbeddings(base, "", null, null, 0))
              .getMessage());
      out.add(
          assertThrows(
                  IOException.class,
                  () -> new OpenAiEmbeddings(null, "", null, null, 1).embedQuery("no-call"))
              .getMessage());
      assertEquals(expected, JSON.valueToTree(out));
      assertEquals(calls, requests);
    } finally {
      server.stop(0);
    }
  }
}
