package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.*;
import java.util.*;
import java.util.concurrent.atomic.*;
import org.junit.jupiter.api.*;

class MiddlewareTest {
  record Request(String method, String path, String url, Map<String, Object> attributes)
      implements Middleware.Request {}

  record Response(int statusCode, List<Runnable> listeners) implements Middleware.Response {
    public void onFinish(Runnable callback) {
      listeners.add(callback);
    }
  }

  static final ObjectMapper JSON = new ObjectMapper();
  static JsonNode published;

  @BeforeAll
  static void load() throws Exception {
    var node =
        new ProcessBuilder("node", "../reference/middleware.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    published = JSON.readTree(node.getInputStream());
    assertEquals(0, node.waitFor());
  }

  static void compare(String name, Object actual) throws Exception {
    assertEquals(published.required(name), JSON.readTree(JSON.writeValueAsBytes(actual)));
  }

  @Test
  void publishedOrigins() throws Exception {
    var out = new ArrayList<Object>();
    List<String> probes = JSON.convertValue(published.required("probes"), new TypeReference<>() {});
    for (var env : published.required("envs")) {
      var options = Cors.createDefaultCorsOptions(JSON.convertValue(env, new TypeReference<>() {}));
      out.add(
          List.of(
              options.credentials(),
              options.exposedHeaders(),
              options.origin().stream().filter(String.class::isInstance).toList(),
              probes.stream().map(options::allows).toList()));
    }
    compare("capacitor", Cors.CAPACITOR_ORIGINS);
    compare("origins", out);
  }

  @Test
  void publishedBindings() throws Exception {
    var registry = new BondRegistry();
    var out = new ArrayList<Object>();
    var req = new Request("GET", "/", "/", new HashMap<>());
    var res = new Response(200, new ArrayList<>());
    Middleware.Next next =
        e -> {
          assertNull(e);
          out.add("next");
        };
    Middleware handler =
        (a, b, c) -> {
          out.add(a == req);
          out.add(b == res);
          out.add(c == next);
          c.proceed();
        };
    var cors = new Cors(registry);
    var opts = Cors.createDefaultCorsOptions(Map.of());
    out.add(cors.hasCors());
    out.add(cors.getCorsFactory().isEmpty());
    out.add(assertThrows(IllegalStateException.class, cors::getCors).getMessage());
    out.add(
        assertThrows(IllegalStateException.class, () -> cors.createCorsMiddleware(opts))
            .getMessage());
    Cors.Factory cf =
        o -> {
          assertSame(opts, o);
          return handler;
        };
    cors.setCors(handler);
    cors.setCorsFactory(cf);
    assertSame(handler, registry.require("middleware:cors", Middleware.class));
    out.add(cors.hasCors());
    out.add(cors.getCors() == handler);
    out.add(cors.getCorsFactory().orElseThrow() == cf);
    out.add(cors.createCorsMiddleware(opts) == handler);
    cors.cors(req, res, next);
    var cookies = new CookieParser(registry);
    var secrets = List.of("a", "b");
    var options = new CookieParser.Options(null);
    out.add(cookies.hasCookieParser());
    out.add(cookies.getCookieParserFactory().isEmpty());
    out.add(assertThrows(IllegalStateException.class, cookies::getCookieParser).getMessage());
    out.add(
        assertThrows(
                IllegalStateException.class,
                () -> cookies.createCookieParserMiddleware(secrets, options))
            .getMessage());
    CookieParser.Factory cookieFactory =
        (s, o) -> {
          assertSame(options, o);
          assertSame(secrets, s);
          return handler;
        };
    cookies.setCookieParser(handler);
    cookies.setCookieParserFactory(cookieFactory);
    assertSame(handler, registry.require("middleware:cookie-parser", Middleware.class));
    out.add(cookies.hasCookieParser());
    out.add(cookies.getCookieParser() == handler);
    out.add(cookies.getCookieParserFactory().orElseThrow() == cookieFactory);
    out.add(cookies.createCookieParserMiddleware(secrets, options) == handler);
    cookies.cookieParser(req, res, next);
    var body = new BodyParser(registry);
    var json = new BodyParser.JsonOptions(null, null, null);
    out.add(body.hasBodyParser());
    out.add(body.getJsonParserFactory().isEmpty());
    out.add(assertThrows(IllegalStateException.class, body::getBodyParser).getMessage());
    out.add(
        assertThrows(IllegalStateException.class, () -> body.createJsonParser(json)).getMessage());
    BodyParser.JsonFactory jf =
        o -> {
          assertSame(json, o);
          return handler;
        };
    body.setBodyParser(handler);
    body.setJsonParserFactory(jf);
    assertSame(handler, registry.require("middleware:body-parser", Middleware.class));
    out.add(body.hasBodyParser());
    out.add(body.getBodyParser() == handler);
    out.add(body.getJsonParserFactory().orElseThrow() == jf);
    out.add(body.createJsonParser(json) == handler);
    body.bodyParser(req, res, next);
    compare("bindings", out);
  }

  @Test
  void publishedUploads() throws Exception {
    var body = new BodyParser(new BondRegistry());
    var req = new Request("POST", "/", "/", new HashMap<>());
    var out =
        new ArrayList<Object>(
            List.of(
                BodyParser.DEFAULT_MAX_FILE_BYTES,
                BodyParser.DEFAULT_MAX_FIELDS,
                BodyParser.DEFAULT_MAX_FIELD_BYTES,
                body.getUploadParserFactory().isEmpty()));
    var handler =
        body.createUploadParser(
            new BodyParser.UploadOptions("docs", null, null, null, null, null, null, null));
    Middleware.Next next = e -> out.add(e == null ? "ok" : e.getMessage());
    handler.handle(req, null, next);
    body.setUploadParserFactory(
        o -> {
          out.add(o.field());
          return (a, b, c) -> c.proceed();
        });
    handler.handle(req, null, next);
    body.setUploadParserFactory(
        o -> {
          throw new AssertionError("rebuilt");
        });
    handler.handle(req, null, next);
    int id = 0;
    for (var key : List.of("a", "b", "a"))
      BodyParser.setParsedUploads(
          req, key, List.of(new BodyParser.StoredUpload("" + (++id), null)));
    for (var key : Arrays.asList("a", "missing", null))
      out.add(
          BodyParser.getParsedUploads(req, key).stream().map(BodyParser.StoredUpload::id).toList());
    compare("uploads", out);
  }

  @Test
  void publishedFinishEvents() throws Exception {
    var logs = new ArrayList<Object>();
    var events = new ArrayList<Object>();
    var registry = new BondRegistry();
    registry.bond(
        "logger", (Logging.Logger) (level, args) -> logs.add(List.of(level, args[0], args[1])));
    registry.bond(
        "analytics",
        new Analytics.Sink() {
          public void identify(Analytics.User user) {
            fail();
          }

          public void page(Analytics.Page page) {
            fail();
          }

          public void track(Analytics.Event event) {
            events.add(Map.of("name", event.name(), "properties", event.properties()));
          }
        });
    var clock = new AtomicLong();
    var options =
        new Middleware.Options(
            null,
            Map.of("service", "demo"),
            (req, res) -> {
              if (res.statusCode() == 404) throw new IllegalStateException();
              return Map.of("service", "api");
            });
    int i = 0;
    for (var path : List.of("/health", "/ok", "/bad", "/down", "")) {
      var req = new Request(path.isEmpty() ? null : "POST", path, "/fallback", new HashMap<>());
      var res = new Response(List.of(200, 204, 404, 503, 0).get(i++), new ArrayList<>());
      var calls = new AtomicInteger();
      for (boolean track : List.of(false, true))
        Middleware.observe(registry, options, clock::get, track)
            .handle(
                req,
                res,
                e -> {
                  assertNull(e);
                  calls.incrementAndGet();
                });
      assertEquals(2, calls.get());
      clock.addAndGet(17);
      res.listeners.forEach(Runnable::run);
    }
    compare("logs", logs);
    compare("events", events);
  }
}
