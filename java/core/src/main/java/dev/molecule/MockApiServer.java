package dev.molecule;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.nio.file.*;
import java.util.*;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.DoubleSupplier;
import java.util.regex.Pattern;

/** Deterministic fixture-based Mock API server (@molecule/api-mock-server). */
public final class MockApiServer {
  public static final int MAX_MOCK_DELAY_MS = 60_000;
  public static final Set<String> DEFAULT_STATES =
      Set.of("success", "empty", "error", "unauthorized", "notFound", "loading");
  private static final ObjectMapper JSON = new ObjectMapper();

  private MockApiServer() {}

  public record EndpointState(String state, Integer statusCode, Object body, Integer delayMs) {
    public EndpointState(String state) {
      this(state, null, null, null);
    }
  }

  public record CompiledRoute(
      String method, String pattern, Pattern regex, List<String> paramNames, Object fixture) {}

  public record RouteMatch(CompiledRoute route, Map<String, String> params) {}

  /** Mulberry32 deterministic PRNG matching published createSeededRandom(). */
  public static DoubleSupplier createSeededRandom(int initialSeed) {
    final int[] s = {initialSeed};
    return () -> {
      s[0] += 0x6D2B79F5;
      int t = s[0];
      t = (t ^ (t >>> 15)) * (t | 1);
      t ^= t + ((t ^ (t >>> 7)) * (t | 61));
      long unsigned = Integer.toUnsignedLong(t ^ (t >>> 14));
      return unsigned / 4294967296.0;
    };
  }

  public static int seedFromPath(String path) {
    int hash = 216613626;
    if (path != null) {
      for (int i = 0; i < path.length(); i++) {
        hash = ((hash << 5) - hash) + path.charAt(i);
      }
    }
    return hash;
  }

  public static String seededUUID(DoubleSupplier rand) {
    var sb = new StringBuilder(36);
    for (int i = 0; i < 36; i++) {
      if (i == 8 || i == 13 || i == 18 || i == 23) sb.append('-');
      else if (i == 14) sb.append('4');
      else {
        int r = (int) (rand.getAsDouble() * 16);
        sb.append(Integer.toHexString(r));
      }
    }
    return sb.toString();
  }

  public static String toApiPath(String rawPath) {
    if (rawPath == null || rawPath.isBlank()) return "/api";
    String p = rawPath.startsWith("/") ? rawPath : "/" + rawPath;
    return p.startsWith("/api/") || p.equals("/api") ? p : "/api" + p;
  }

  public static CompiledRoute compileRoutePath(String method, String routePath, Object fixture) {
    String normalized = toApiPath(routePath);
    var paramNames = new ArrayList<String>();
    var regex = new StringBuilder("^");
    for (String seg : normalized.split("/", -1)) {
      if (seg.isEmpty()) continue;
      regex.append('/');
      if (seg.startsWith(":")) {
        paramNames.add(seg.substring(1));
        regex.append("([^/]+)");
      } else {
        regex.append(Pattern.quote(seg));
      }
    }
    regex.append("$");
    return new CompiledRoute(
        method.toUpperCase(Locale.ROOT),
        normalized,
        Pattern.compile(regex.toString()),
        List.copyOf(paramNames),
        fixture);
  }

  public static Optional<RouteMatch> matchFixtureRoute(
      List<CompiledRoute> routes, String method, String path) {
    String normMethod = method.toUpperCase(Locale.ROOT);
    String normPath = toApiPath(path);
    for (var r : routes) {
      if (!r.method().equals(normMethod)) continue;
      var m = r.regex().matcher(normPath);
      if (m.matches()) {
        var params = new LinkedHashMap<String, String>();
        for (int i = 0; i < r.paramNames().size(); i++) {
          params.put(r.paramNames().get(i), m.group(i + 1));
        }
        return Optional.of(new RouteMatch(r, params));
      }
    }
    return Optional.empty();
  }

  public static int clampDelay(int delayMs) {
    return Math.max(0, Math.min(MAX_MOCK_DELAY_MS, delayMs));
  }

  public static List<CompiledRoute> loadFixturesFromDirectory(Path dir) throws IOException {
    var routes = new ArrayList<CompiledRoute>();
    if (!Files.isDirectory(dir)) return routes;
    try (var stream = Files.list(dir)) {
      for (Path p :
          stream.filter(f -> f.getFileName().toString().endsWith(".json")).sorted().toList()) {
        String base = p.getFileName().toString();
        String name = base.substring(0, base.length() - 5);
        JsonNode data = JSON.readTree(Files.readString(p));
        if (data.isArray()) {
          routes.add(compileRoutePath("GET", "/" + name, data));
          routes.add(
              compileRoutePath(
                  "GET", "/" + name + "/:id", data.isEmpty() ? Map.of() : data.get(0)));
          routes.add(
              compileRoutePath(
                  "POST", "/" + name, data.isEmpty() ? Map.of("ok", true) : data.get(0)));
          routes.add(
              compileRoutePath(
                  "PATCH", "/" + name + "/:id", data.isEmpty() ? Map.of("ok", true) : data.get(0)));
          routes.add(compileRoutePath("DELETE", "/" + name + "/:id", Map.of("deleted", true)));
        } else {
          routes.add(compileRoutePath("GET", "/" + name, data));
        }
      }
    }
    return routes;
  }

  public static final class Server implements AutoCloseable {
    private final HttpServer server;
    private final List<CompiledRoute> routes;
    private final Map<String, EndpointState> overrides = new ConcurrentHashMap<>();
    private volatile String defaultState = "success";

    private Server(HttpServer server, List<CompiledRoute> routes) {
      this.server = server;
      this.routes = List.copyOf(routes);
    }

    public URI baseUri() {
      return URI.create(
          "http://" + server.getAddress().getHostString() + ":" + server.getAddress().getPort());
    }

    public void setState(String key, EndpointState state) {
      overrides.put(normalizeKey(key), state);
    }

    public void clearState(String key) {
      overrides.remove(normalizeKey(key));
    }

    public void setDefaultState(String state) {
      this.defaultState = state;
    }

    private static String normalizeKey(String key) {
      String[] parts = key.trim().split("\\s+", 2);
      if (parts.length == 2) return parts[0].toUpperCase(Locale.ROOT) + " " + toApiPath(parts[1]);
      return key.trim();
    }

    @Override
    public void close() {
      server.stop(0);
    }
  }

  public static Server createMockServer(String host, int port, List<CompiledRoute> routes)
      throws IOException {
    String bindHost = (host == null || host.isBlank()) ? "127.0.0.1" : host;
    var http = HttpServer.create(new InetSocketAddress(bindHost, port), 0);
    var holder = new Server(http, routes);
    http.createContext(
        "/",
        ex -> {
          String method = ex.getRequestMethod().toUpperCase(Locale.ROOT);
          String path = ex.getRequestURI().getPath();
          String query = ex.getRequestURI().getRawQuery();
          ex.getResponseHeaders().set("Access-Control-Allow-Origin", "*");
          ex.getResponseHeaders().set("Access-Control-Allow-Headers", "*");
          ex.getResponseHeaders()
              .set("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
          if ("OPTIONS".equals(method)) {
            ex.sendResponseHeaders(204, -1);
            ex.close();
            return;
          }
          String key = method + " " + toApiPath(path);
          EndpointState override = holder.overrides.get(key);
          String state = holder.defaultState;
          Integer customStatus = null;
          Object customBody = null;
          if (override != null) {
            state = override.state();
            customStatus = override.statusCode();
            customBody = override.body();
          } else {
            String reqState = queryParam(query, "_state");
            if (reqState == null) reqState = ex.getRequestHeaders().getFirst("X-Mock-State");
            if (reqState != null && !reqState.isBlank()) {
              if (DEFAULT_STATES.contains(reqState)) state = reqState;
              else ex.getResponseHeaders().set("X-Mock-Invalid-State", reqState);
            }
          }

          int status;
          Object body;
          switch (state) {
            case "error" -> {
              status = customStatus != null ? customStatus : 500;
              body = customBody != null ? customBody : Map.of("error", "Mock server error");
            }
            case "unauthorized" -> {
              status = customStatus != null ? customStatus : 401;
              body = customBody != null ? customBody : Map.of("error", "Unauthorized");
            }
            case "notFound" -> {
              status = customStatus != null ? customStatus : 404;
              body = customBody != null ? customBody : Map.of("error", "Not found");
            }
            case "empty" -> {
              status = customStatus != null ? customStatus : 200;
              body = List.of();
            }
            default -> {
              var matched = matchFixtureRoute(holder.routes, method, path);
              if (matched.isPresent()) {
                status = customStatus != null ? customStatus : ("POST".equals(method) ? 201 : 200);
                body = customBody != null ? customBody : matched.get().route().fixture();
              } else {
                ex.getResponseHeaders().set("X-Mock-Unmatched", "true");
                status = 200;
                body = "GET".equals(method) ? List.of() : Map.of("ok", true);
              }
            }
          }
          byte[] bytes = JSON.writeValueAsBytes(body);
          ex.getResponseHeaders().set("Content-Type", "application/json");
          ex.sendResponseHeaders(status, bytes.length);
          ex.getResponseBody().write(bytes);
          ex.close();
        });
    http.start();
    return holder;
  }

  private static String queryParam(String rawQuery, String name) {
    if (rawQuery == null || rawQuery.isEmpty()) return null;
    for (String pair : rawQuery.split("&")) {
      int eq = pair.indexOf('=');
      String k = eq >= 0 ? pair.substring(0, eq) : pair;
      if (k.equals(name)) return eq >= 0 ? pair.substring(eq + 1) : "";
    }
    return null;
  }
}
