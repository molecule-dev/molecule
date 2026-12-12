package dev.molecule;

import java.util.*;
import java.util.regex.Pattern;
import okhttp3.HttpUrl;

public final class Cors extends Middleware.Binding<Cors.Factory> {
  public static final List<String> CAPACITOR_ORIGINS =
      List.of("capacitor://localhost", "https://localhost", "capacitor-electron://-");

  public record Options(
      List<Object> origin,
      boolean credentials,
      String exposedHeaders,
      List<String> methods,
      List<String> allowedHeaders,
      Integer maxAge,
      Boolean preflightContinue,
      Integer optionsSuccessStatus) {
    public boolean allows(String originValue) {
      if (originValue == null) return false;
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
