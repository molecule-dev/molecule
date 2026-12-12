package dev.molecule;

import java.util.*;
import java.util.regex.Pattern;
import okhttp3.HttpUrl;

public final class Cors extends Middleware.Binding<Cors.Factory> {
  public static final List<String> CAPACITOR_ORIGINS =
      List.of("capacitor://localhost", "https://localhost", "capacitor-electron://-");

  @FunctionalInterface
  public interface OriginPredicate {
    boolean allow(String origin);
  }

  public record Options(
      List<Object> origin,
      boolean credentials,
      String exposedHeaders,
      List<String> methods,
      List<String> allowedHeaders,
      Integer maxAge,
      Boolean preflightContinue,
      Integer optionsSuccessStatus,
      Object originSpec) {
    public Options(
        List<Object> origin,
        boolean credentials,
        String exposedHeaders,
        List<String> methods,
        List<String> allowedHeaders,
        Integer maxAge,
        Boolean preflightContinue,
        Integer optionsSuccessStatus) {
      this(
          origin,
          credentials,
          exposedHeaders,
          methods,
          allowedHeaders,
          maxAge,
          preflightContinue,
          optionsSuccessStatus,
          null);
    }

    public static Options withOrigin(
        Object originSpec,
        boolean credentials,
        Object exposedHeaders,
        Object methods,
        Object allowedHeaders,
        Integer maxAge,
        Boolean preflightContinue,
        Integer optionsSuccessStatus) {
      String exposed =
          exposedHeaders instanceof List<?> l
              ? String.join(",", l.stream().map(Object::toString).toList())
              : exposedHeaders == null ? null : exposedHeaders.toString();
      List<String> methodList =
          methods instanceof String s
              ? Arrays.stream(s.split(",")).map(String::strip).filter(v -> !v.isEmpty()).toList()
              : methods instanceof List<?> l ? l.stream().map(Object::toString).toList() : null;
      List<String> headerList =
          allowedHeaders instanceof String s
              ? Arrays.stream(s.split(",")).map(String::strip).filter(v -> !v.isEmpty()).toList()
              : allowedHeaders instanceof List<?> l
                  ? l.stream().map(Object::toString).toList()
                  : null;
      List<Object> list = originSpec instanceof List<?> l ? List.copyOf(l) : List.of();
      return new Options(
          list,
          credentials,
          exposed,
          methodList,
          headerList,
          maxAge,
          preflightContinue,
          optionsSuccessStatus,
          originSpec);
    }

    public boolean isWildcard() {
      if (originSpec == null) return origin == null;
      return "*".equals(originSpec);
    }

    public boolean isDisabled() {
      return Boolean.FALSE.equals(originSpec);
    }

    public boolean allows(String originValue) {
      if (originSpec != null) {
        if (Boolean.FALSE.equals(originSpec)) return false;
        if (Boolean.TRUE.equals(originSpec)) return originValue != null;
        if ("*".equals(originSpec)) return true;
        if (originSpec instanceof String s) return s.equals(originValue);
        if (originSpec instanceof Pattern p)
          return originValue != null && p.matcher(originValue).matches();
        if (originSpec instanceof OriginPredicate fn) return fn.allow(originValue);
      }
      if (originValue == null || origin == null) return false;
      return origin.stream()
          .anyMatch(
              x ->
                  x instanceof Pattern p
                      ? p.matcher(originValue).matches()
                      : originValue.equals(x));
    }
  }

  public interface Factory {
    Middleware create(Options options);
  }

  public Cors(BondRegistry registry) {
    super(registry, "cors", "CORS", "factory", "CORS", Factory.class);
  }

  public void setCors(Middleware handler) {
    set(handler);
  }

  public Middleware getCors() {
    return get();
  }

  public boolean hasCors() {
    return has();
  }

  public void setCorsFactory(Factory factory) {
    setFactory(factory);
  }

  public Optional<Factory> getCorsFactory() {
    return factory();
  }

  public Middleware createCorsMiddleware(Options options) {
    return requireFactory().create(options);
  }

  public void cors(Middleware.Request req, Middleware.Response res, Middleware.Next next) {
    get().handle(req, res, next);
  }

  public static Options createDefaultCorsOptions(Map<String, String> env) {
    var origins = new LinkedHashSet<Object>();
    origins.add("capacitor://localhost");
    origins.add("capacitor-electron://-");
    if (Set.of("development", "test").contains(env.getOrDefault("NODE_ENV", "")))
      origins.add(Pattern.compile("^https?://(localhost|127\\.0\\.0\\.1)(:\\d+)?$"));
    if (Set.of("1", "true").contains(env.getOrDefault("CAPACITOR_ANDROID", ""))) {
      String host = env.getOrDefault("CAPACITOR_ANDROID_HOSTNAME", "").strip();
      origins.add("https://" + (host.matches("[a-zA-Z0-9.-]+") ? host : "localhost"));
    }
    for (var key : List.of("APP_ORIGIN", "SITE_ORIGIN", "CORS_ORIGIN", "APP_URL")) {
      for (String value : env.getOrDefault(key, "").split(",")) {
        String raw = value.strip();
        if (raw.isEmpty()) continue;
        var url = HttpUrl.parse(raw);
        if (url == null) origins.add(raw);
        else
          origins.add(
              url.newBuilder()
                  .username("")
                  .password("")
                  .encodedPath("/")
                  .query(null)
                  .fragment(null)
                  .build()
                  .toString()
                  .replaceFirst("/$", ""));
      }
    }
    if (!env.getOrDefault("APP_URL_SCHEME", "").isEmpty())
      origins.add(env.get("APP_URL_SCHEME") + "://-");
    return new Options(
        List.copyOf(origins),
        true,
        "authorization, set-authorization",
        null,
        null,
        null,
        null,
        null);
  }
}
