package dev.molecule;

import java.util.*;
import java.util.function.*;

@FunctionalInterface
public interface Middleware {
  interface Request {
    String method();

    String path();

    String url();

    Map<String, Object> attributes();

    default String header(String name) {
      return null;
    }
  }

  interface Response {
    int statusCode();

    void onFinish(Runnable callback);
  }

  @FunctionalInterface
  interface Next {
    void proceed(Throwable error);

    default void proceed() {
      proceed(null);
    }
  }

  void handle(Request request, Response response, Next next);

  abstract class Binding<F> {
    protected final BondRegistry registry;
    private final String key, label, description, factoryKey, factoryName;
    private final Class<F> contract;

    protected Binding(
        BondRegistry registry,
        String key,
        String label,
        String factoryKey,
        String factoryName,
        Class<F> contract) {
      this.registry = registry;
      this.key = "middleware:" + key;
      this.label = label;
      this.factoryKey = this.key + ":" + factoryKey;
      this.factoryName = factoryName;
      this.contract = contract;
      this.description =
          " Install a " + label + " bond (e.g., @molecule/api-middleware-" + key + "-express).";
    }

    protected void set(Middleware handler) {
      registry.bond(key, handler);
    }

    protected Middleware get() {
      return registry
          .get(key, Middleware.class)
          .orElseThrow(
              () ->
                  new IllegalStateException(
                      "No " + label + " implementation has been bonded." + description));
    }

    protected boolean has() {
      return registry.get(key, Middleware.class).isPresent();
    }

    protected void setFactory(F factory) {
      registry.bond(factoryKey, factory);
    }

    protected Optional<F> factory() {
      return registry.get(factoryKey, contract);
    }

    protected F requireFactory() {
      return factory()
          .orElseThrow(
              () ->
                  new IllegalStateException(
                      "No " + factoryName + " factory has been bonded." + description));
    }
  }

  record Options(
      List<String> excludePaths,
      Map<String, Object> baseFields,
      BiFunction<Request, Response, Map<String, Object>> resolveFields) {}

  static Middleware observe(
      BondRegistry registry, Options options, LongSupplier clock, boolean analytics) {
    var sink = registry.getAnalytics();
    var logger = registry.getLogger();
    var excluded =
        options != null && options.excludePaths != null
            ? List.copyOf(options.excludePaths)
            : List.of("/health");
    return (req, res, next) -> {
      String path =
          req.path() == null || req.path().isEmpty() ? Objects.toString(req.url(), "") : req.path();
      if (!excluded.contains(path)) {
        long start = clock.getAsLong();
        res.onFinish(
            () -> {
              int status = res.statusCode();
              var fields = new LinkedHashMap<String, Object>();
              fields.put(
                  "method",
                  req.method() == null || req.method().isEmpty() ? "UNKNOWN" : req.method());
              fields.put("path", path);
              fields.put("status", status);
              fields.put("duration_ms", clock.getAsLong() - start);
              if (analytics) {
                try {
                  sink.track(new Analytics.Event("api.request", fields, null, null, null));
                } catch (java.io.IOException | RuntimeException failure) {
                  var info = new LinkedHashMap<String, Object>();
                  info.put("error", failure);
                  info.put("method", req.method());
                  info.put("path", path);
                  logger.debug("api.request analytics track failed", info);
                }
              } else {
                fields.put("event", "http.request");
                if (options != null && options.baseFields != null)
                  fields.putAll(options.baseFields);
                if (options != null && options.resolveFields != null) {
                  try {
                    fields.putAll(options.resolveFields.apply(req, res));
                  } catch (RuntimeException ignored) {
                    // The published handler always emits the base event on resolver failure.
                  }
                }
                logger.log(
                    status >= 500
                        ? Logging.Level.error
                        : status >= 400 ? Logging.Level.warn : Logging.Level.info,
                    "http.request",
                    fields);
              }
            });
      }
      next.proceed();
    };
  }

  final class RequestLogging {
    private final BondRegistry registry;

    public RequestLogging(BondRegistry registry) {
      this.registry = registry;
    }

    public Middleware createRequestLoggingMiddleware(Options options) {
      return observe(registry, options, System::currentTimeMillis, false);
    }
  }

  final class Tracking {
    private final BondRegistry registry;

    public Tracking(BondRegistry registry) {
      this.registry = registry;
    }

    public Middleware createAnalyticsMiddleware(List<String> excludePaths) {
      return observe(
          registry, new Options(excludePaths, null, null), System::currentTimeMillis, true);
    }
  }
}
