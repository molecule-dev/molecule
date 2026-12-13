package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import java.util.*;
import org.junit.jupiter.api.*;

class ExpressTest {
  static JsonNode published;
  static final ObjectMapper JSON = new ObjectMapper();

  @BeforeAll
  static void load() throws Exception {
    var node =
        new ProcessBuilder("node", "../reference/express.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    published = JSON.readTree(node.getInputStream());
    assertEquals(0, node.waitFor());
  }

  record Req(String method, Map<String, String> headers, Map<String, Object> attributes)
      implements Middleware.Request {
    public String url() {
      return "/";
    }

    public String path() {
      return "/";
    }

    public String header(String name) {
      return headers.get(name);
    }
  }

  static final class Res implements ExpressCors.Headers {
    final Map<String, String> headers = new LinkedHashMap<>();
    Integer status;
    int calls;

    public int statusCode() {
      return status == null ? 0 : status;
    }

    public void onFinish(Runnable callback) {
      fail();
    }

    public String get(String key) {
      return headers.get(key);
    }

    public void set(String key, String value) {
      headers.put(key, value);
    }

    public void end(int code) {
      status = code;
    }
  }

  @Test
  void signedCookies() throws Exception {
    var keys =
        List.of(
            published.required("keys").get(0).asText(), published.required("keys").get(1).asText());
    var factory = new ExpressCookies();
    var output = new ArrayList<Object>();
    for (var value : published.required("raw"))
      for (int mode = 0; mode < 3; mode++) {
        var options =
            new CookieParser.Options(
                s -> {
                  if (s.equals("fail")) throw new IllegalArgumentException();
                  return s.toUpperCase(Locale.ROOT);
                });
        var middleware = factory.create(mode == 0 ? null : keys, mode == 2 ? options : null);
        var req = new Req("GET", Map.of("cookie", value.asText()), new HashMap<>());
        var res = new Res();
        Middleware.Next next =
            e -> {
              assertNull(e);
              res.calls++;
            };
        middleware.handle(req, res, next);
        Object saved = req.attributes.get("cookies");
        middleware.handle(req, res, next);
        assertSame(saved, req.attributes.get("cookies"));
        assertEquals(2, res.calls);
        assertEquals(mode == 0 ? null : keys.getFirst(), req.attributes.get("secret"));
        output.add(List.of(saved, req.attributes.get("signedCookies")));
      }
    assertEquals(published.required("cookies"), JSON.valueToTree(output));
    var invalid = new ArrayList<String>();
    for (var list : List.of(List.<String>of(), List.of(""), List.of("a", "")))
      invalid.add(
          assertThrows(IllegalArgumentException.class, () -> factory.create(list, null))
              .getMessage());
    assertEquals(published.required("invalid"), JSON.valueToTree(invalid));
  }

  @Test
  void preflightHeaders() {
    var base = Cors.createDefaultCorsOptions(Map.of("APP_ORIGIN", "https://demo.test/path"));
    var custom =
        new Cors.Options(
            base.origin(),
            true,
            base.exposedHeaders(),
            List.of("GET", "POST"),
            List.of("X-Test"),
            300,
            false,
            200);
    var output = new ArrayList<Object>();
    for (var options : List.of(base, custom))
      for (String method : List.of("GET", "OPTIONS"))
        for (String origin :
            Arrays.asList(null, "https://evil.test", "https://demo.test", "capacitor://localhost"))
          for (String requested : Arrays.asList(null, "x-one, x-two")) {
            var headers = new HashMap<String, String>();
            headers.put("origin", origin);
            headers.put("access-control-request-headers", requested);
            var req = new Req(method, headers, new HashMap<>());
            var res = new Res();
            new ExpressCors()
                .create(options)
                .handle(
                    req,
                    res,
                    e -> {
                      assertNull(e);
                      res.calls++;
                    });
            output.add(Arrays.asList(res.headers, res.status, res.calls));
          }
    assertEquals(published.required("cors"), JSON.valueToTree(output));
  }
}
