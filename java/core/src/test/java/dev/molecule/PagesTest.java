package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import com.sun.net.httpserver.*;
import java.io.*;
import java.net.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class PagesTest {
  private final ObjectMapper json = new ObjectMapper();
  private final List<String> requests = Collections.synchronizedList(new ArrayList<>());

  private void reply(HttpExchange e) throws IOException {
    try (e) {
      var headers = e.getRequestHeaders();
      requests.add(
          e.getRequestURI()
              + " "
              + headers.getFirst("User-Agent")
              + " "
              + headers.getFirst("Accept"));
      String path = e.getRequestURI().getPath();
      var h = e.getResponseHeaders();
      h.set("Content-Type", "text/html; charset=UTF-8");
      int status = 200;
      String body =
          "<title>Page</title><link type='application/json+oembed' href='/result" + path + "'>";
      if (path.startsWith("/result")) {
        h.set("Content-Type", "application/json");
        body =
            switch (path) {
              case "/result/broken" -> "broken";
              case "/result/invalid" -> "{}";
              case "/result/empty" -> "[]";
              case "/result/type" -> "{\"type\":\"unknown\"}";
              default ->
                  "{\"type\":\"rich\",\"width\":\"0320\",\"html\":\"<div onclick='do()'>Hi</div>\",\"cache_age\":\"45\"}";
            };
      } else
        switch (path) {
          case "/go", "/cycle", "/noheader" -> {
            status = 302;
            if (!path.equals("/noheader"))
              h.set("Location", path.equals("/go") ? "/page" : "/cycle");
          }
          case "/none" -> body = "<title>no endpoint</title>";
          case "/big" -> body = ".".repeat(520) + body;
          case "/binary" -> h.set("Content-Type", "image/png");
          case "/missing" -> status = 404;
          default -> {}
        }
      byte[] bytes = body.getBytes(java.nio.charset.StandardCharsets.UTF_8);
      e.sendResponseHeaders(status, bytes.length);
      e.getResponseBody().write(bytes);
    }
  }

  @Test
  void publishedPages() throws Exception {
    var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.createContext("/", this::reply);
    server.start();
    try {
      String origin = "http://127.0.0.1:" + server.getAddress().getPort();
      var p =
          new ProcessBuilder("node", "../reference/pages.mjs", origin)
              .redirectError(ProcessBuilder.Redirect.INHERIT)
              .start();
      var suite = json.readTree(p.getInputStream());
      assertEquals(0, p.waitFor());
      var expected = List.copyOf(requests);
      requests.clear();
      String base = suite.required("base").textValue();
      assertEquals(256, suite.required("parsed").size());
      for (var item : suite.get("parsed")) {
        String html = item.get("html").textValue();
        assertEquals(item.get("preview"), json.valueToTree(LinkPreview.parseHtml(html, base)));
        assertEquals(item.required("endpoint").textValue(), OEmbed.discoverOembedUrl(html, base));
      }
      assertEquals(160, suite.required("providers").size());
      for (var item : suite.get("providers")) {
        var url = item.get("url").textValue();
        var provider = OEmbed.findProvider(url, null);
        assertEquals(item.get("name").textValue(), provider == null ? null : provider.name());
        if (provider != null)
          assertEquals(
              item.get("endpoint").textValue(),
              OEmbed.buildProviderEndpoint(
                  provider,
                  url,
                  item.has("width") ? item.get("width").intValue() : null,
                  item.has("height") ? item.get("height").intValue() : null));
      }
      for (var item : suite.required("sanitization"))
        assertEquals(
            item.get("clean").textValue(), OEmbed.sanitizeHtml(item.get("html").textValue()));
      assertEquals(38, suite.required("live").size());
      for (var item : suite.get("live")) {
        var opts =
            new PageFetch.Options(
                null, null, 512, 2, item.required("allowPrivateNetworks").booleanValue());
        String url = item.required("url").textValue();
        JsonNode result;
        try {
          result =
              item.required("embed").booleanValue()
                  ? new OEmbed().oembed(url, opts, null, 320, 240, null, null)
                  : json.valueToTree(new LinkPreview().getLinkPreview(url, opts, null, null));
        } catch (PageFetch.Failure f) {
          result =
              json.createObjectNode()
                  .put("code", f.code)
                  .put("message", f.getMessage())
                  .put("url", f.url);
        }
        assertEquals(item.required("result"), result, url);
      }
      assertFalse(expected.isEmpty());
      assertEquals(expected, requests);
      class Memory<T> implements PageFetch.Cache<T> {
        T value;
        String key;
        long ttl;

        public T get(String url) {
          return url.equals(key) ? value : null;
        }

        public void set(String url, T item, long millis) {
          value = item;
          ttl = millis;
          key = url;
        }
      }
      var preview = new LinkPreview();
      var embeds = new OEmbed();
      var settings = new PageFetch.Options(null, null, null, null, true);
      var first = new Memory<LinkPreview.Preview>();
      var second = new Memory<com.fasterxml.jackson.databind.node.ObjectNode>();
      String target = origin + "/page";
      var snapshot = preview.getLinkPreview(target, settings, first, null);
      var widget = embeds.oembed(target, settings, null, null, null, second, 7000L);
      int count = requests.size();
      assertSame(snapshot, preview.getLinkPreview(target, settings, first, null));
      assertSame(widget, embeds.oembed(target, settings, null, null, null, second, 7000L));
      assertEquals(600000L, first.ttl);
      assertEquals(7000L, second.ttl);
      assertEquals(count, requests.size());
    } finally {
      server.stop(0);
    }
  }
}
