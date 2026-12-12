package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import com.sun.net.httpserver.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.util.*;
import org.junit.jupiter.api.Test;

class HttpTest {
  interface Call {
    Http.Response send() throws Exception;
  }

  @Test
  void publishedWireContract() throws Exception {
    var mapper = new ObjectMapper();
    var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.createContext(
        "/",
        x -> {
          try (x) {
            var uri = x.getRequestURI();
            x.getResponseHeaders().set("X-Custom", "yes");
            if (uri.getPath().equals("/slow")) {
              try {
                Thread.sleep(150);
              } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
              }
              return;
            }
            int status =
                switch (uri.getPath()) {
                  case "/empty" -> 204;
                  case "/error" -> 422;
                  case "/redirect" -> 302;
                  default -> 200;
                };
            if (status == 302) x.getResponseHeaders().set("Location", "/plain");
            byte[] data =
                uri.getPath().equals("/plain")
                    ? "hello".getBytes(StandardCharsets.UTF_8)
                    : mapper.writeValueAsBytes(
                        Arrays.asList(
                            x.getRequestMethod(),
                            uri.toString(),
                            x.getRequestHeaders().getFirst("Content-Type"),
                            new String(x.getRequestBody().readAllBytes(), StandardCharsets.UTF_8)));
            x.sendResponseHeaders(status, status == 204 ? -1 : data.length);
            if (status != 204) x.getResponseBody().write(data);
          }
        });
    server.start();
    try {
      var base = "http://127.0.0.1:" + server.getAddress().getPort();
      var node =
          new ProcessBuilder("node", "../reference/http.mjs", base)
              .redirectError(ProcessBuilder.Redirect.INHERIT)
              .start();
      var ref = mapper.readTree(node.getInputStream());
      assertEquals(0, node.waitFor());
      var http = new Http(new BondRegistry());
      var out = new ArrayList<Object>();
      out.add(http.hasClient());
      var query = new LinkedHashMap<String, Object>();
      query.put("q", "snow ☃!~");
      query.put("p", 5);
      for (var call :
          List.<Call>of(
              () -> http.get("/echo?tag=1", Map.of("baseURL", base, "params", query)),
              () -> http.post(base + "/echo", Map.of("msg", "hello"), null),
              () -> http.put(base + "/echo", "hello", null),
              () ->
                  http.patch(
                      base + "/echo",
                      List.of(1, 2),
                      Map.of("headers", Map.of("content-type", "application/patch+json"))),
              () -> http.del(base + "/echo", null),
              () -> http.request(base + "/plain", null),
              () -> http.get(base + "/plain", Map.of("responseType", "text")),
              () -> http.get(base + "/empty", null),
              () -> http.get(base + "/error", null),
              () -> http.get(base + "/redirect", null),
              () -> http.get(base + "/redirect", Map.of("redirect", "manual")),
              () -> http.get(base + "/slow", Map.of("timeout", 60)))) {
        try {
          var r = call.send();
          out.add(
              Arrays.asList(
                  r.status(),
                  r.statusText(),
                  r.headers().get("x-custom"),
                  r.data(),
                  r.request().url()));
        } catch (Http.Failure e) {
          out.add(
              Arrays.asList(
                  e.getMessage(),
                  e.isTimeout,
                  e.request.url(),
                  e.response == null ? null : e.response.data()));
        }
      }
      http.setClient(
          (url, options) ->
              new Http.Response(
                  200,
                  "OK",
                  Map.of(),
                  Map.of("url", url, "options", options),
                  new Http.Request(url)));
      out.add(http.hasClient());
      out.add(http.request("/bond", Map.of("method", "HEAD")).data());
      assertEquals(ref, mapper.valueToTree(out));
    } finally {
      server.stop(0);
    }
  }
}
