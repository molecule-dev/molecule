package dev.molecule;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.*;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.function.Consumer;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

/**
 * Multi-framework HTTP middleware, default bonds, and server adapters covering Express, Hono,
 * Fastify, and NestJS contracts on top of Molecule's Java/Spring Boot runtime.
 */
public final class HttpFrameworkAdapters {
  private static final List<Consumer<Object>> SERVER_HOOKS = new CopyOnWriteArrayList<>();

  private HttpFrameworkAdapters() {}

  public record TaggedError(int statusCode, String errorKey, String message) {}

  public record ServerConfig(
      String framework, int port, boolean lifecycleEnabled, Map<String, String> securityHeaders) {}

  /** Express / Hono / Fastify / NestJS body-parser adapter factories. */
  public static final class BodyParserAdapters {
    private static final ExpressBodyParser DELEGATE = new ExpressBodyParser();

    public static Middleware honoProvider() {
      return DELEGATE.provider();
    }

    public static BodyParser.JsonFactory honoJsonFactory() {
      return DELEGATE;
    }

    public static Middleware fastifyProvider() {
      return DELEGATE.provider();
    }

    public static BodyParser.JsonFactory fastifyJsonFactory() {
      return DELEGATE;
    }

    public static Middleware nestjsProvider() {
      return DELEGATE.provider();
    }

    public static BodyParser.JsonFactory nestjsJsonFactory() {
      return DELEGATE;
    }
  }

  /** Express / Hono / Fastify / NestJS cookie-parser adapters with HMAC-SHA256 cookie signing. */
  public static final class CookieParserAdapters {
    private static final ExpressCookies DELEGATE = new ExpressCookies();

    public static String signCookie(String value, String secret) {
      if (secret == null || secret.isEmpty())
        throw new IllegalArgumentException("Cookie signing secrets must be nonempty.");
      try {
        var mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec(secret.getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
        String sig =
            Base64.getEncoder()
                .withoutPadding()
                .encodeToString(mac.doFinal(value.getBytes(StandardCharsets.UTF_8)));
        return "s:" + value + "." + sig;
      } catch (Exception e) {
        throw new IllegalStateException("Failed to sign cookie", e);
      }
    }

    public static boolean verifyCookie(String unsigned, String sig, String secret) {
      if (unsigned == null || sig == null || secret == null || secret.isEmpty()) return false;
      String expected = signCookie(unsigned, secret);
      String expectedSig = expected.substring(expected.lastIndexOf('.') + 1);
      return MessageDigest.isEqual(
          expectedSig.getBytes(StandardCharsets.UTF_8), sig.getBytes(StandardCharsets.UTF_8));
    }

    public static String serializeCookie(
        String name, String value, Map<String, Object> options, String secret) {
      String encodedVal = secret != null && !secret.isEmpty() ? signCookie(value, secret) : value;
      var sb = new StringBuilder();
      sb.append(name).append('=').append(encodedVal);
      if (options != null) {
        if (options.get("path") != null) sb.append("; Path=").append(options.get("path"));
        if (options.get("maxAge") instanceof Number n)
          sb.append("; Max-Age=").append(n.longValue());
        if (Boolean.TRUE.equals(options.get("httpOnly"))) sb.append("; HttpOnly");
        if (Boolean.TRUE.equals(options.get("secure"))) sb.append("; Secure");
        if (options.get("sameSite") != null)
          sb.append("; SameSite=").append(options.get("sameSite"));
      }
      return sb.toString();
    }

    public static CookieParser.Factory honoFactory() {
      return DELEGATE;
    }

    public static Middleware honoProvider() {
      return DELEGATE.create(null, null);
    }

    public static CookieParser.Factory fastifyFactory() {
      return DELEGATE;
    }

    public static Middleware fastifyProvider() {
      return DELEGATE.create(null, null);
    }

    public static CookieParser.Factory nestjsFactory() {
      return DELEGATE;
    }

    public static Middleware nestjsProvider() {
      return DELEGATE.create(null, null);
    }
  }

  /** Hono / Fastify / NestJS CORS middleware adapters. */
  public static final class CorsAdapters {
    private static final ExpressCors DELEGATE = new ExpressCors();

    public static Cors.Factory honoFactory() {
      return DELEGATE;
    }

    public static Middleware honoProvider() {
      return DELEGATE.create(null);
    }

    public static Cors.Factory fastifyFactory() {
      return DELEGATE;
    }

    public static Middleware fastifyProvider() {
      return DELEGATE.create(null);
    }

    public static Cors.Factory nestjsFactory() {
      return DELEGATE;
    }

    public static Middleware nestjsProvider() {
      return DELEGATE.create(null);
    }
  }

  /** Server default helpers (security headers, tagged error classification, lifecycle hooks). */
  public static final class ServerDefaults {
    public static Map<String, String> defaultSecurityHeaders(boolean production) {
      var headers = new LinkedHashMap<String, String>();
      headers.put("X-Content-Type-Options", "nosniff");
      headers.put("X-Frame-Options", "DENY");
      headers.put("Referrer-Policy", "strict-origin-when-cross-origin");
      if (production) {
        headers.put("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
      }
      return headers;
    }

    public static TaggedError classifyTaggedError(Throwable error) {
      if (error instanceof ExpressBodyParser.BodyParseException bpe) {
        return new TaggedError(bpe.statusCode(), bpe.errorKey(), bpe.getMessage());
      }
      if (error instanceof PasswordBonds.PasswordTooLongException ptl) {
        return new TaggedError(ptl.statusCode, ptl.errorKey, ptl.getMessage());
      }
      if (error instanceof Validation.ValidationException vex) {
        return new TaggedError(400, "resource.error.validationFailed", vex.getMessage());
      }
      if (error instanceof IllegalArgumentException iae) {
        return new TaggedError(400, "server.error.badRequest", iae.getMessage());
      }
      return new TaggedError(500, "server.error.internal", "Internal server error.");
    }

    public static void registerServerCreatedHook(Consumer<Object> hook) {
      if (hook != null) SERVER_HOOKS.add(hook);
    }

    public static void notifyServerCreated(Object server) {
      for (var hook : SERVER_HOOKS) hook.accept(server);
    }

    public static ServerConfig createServer(String framework, int port, boolean production) {
      var cfg = new ServerConfig(framework, port, true, defaultSecurityHeaders(production));
      notifyServerCreated(cfg);
      return cfg;
    }
  }

  /** Default bond wiring helper across Express, Hono, Fastify, and NestJS stacks. */
  public static final class DefaultBonds {
    public static void setupDefaultBonds(
        String framework, BondRegistry registry, Map<String, String> env) {
      var cors = new Cors(registry);
      var cookies = new CookieParser(registry);
      var bp = new BodyParser(registry);
      var jwt = new Jwt(registry, env == null ? Map.of() : env);
      var rl = new RateLimit(registry);
      var corsFactory =
          switch (framework) {
            case "hono" -> CorsAdapters.honoFactory();
            case "fastify" -> CorsAdapters.fastifyFactory();
            case "nestjs" -> CorsAdapters.nestjsFactory();
            default -> new ExpressCors();
          };
      cors.setCorsFactory(corsFactory);
      if (!cors.hasCors())
        cors.setCors(
            corsFactory.create(Cors.createDefaultCorsOptions(env == null ? Map.of() : env)));
      var cookieFactory =
          switch (framework) {
            case "hono" -> CookieParserAdapters.honoFactory();
            case "fastify" -> CookieParserAdapters.fastifyFactory();
            case "nestjs" -> CookieParserAdapters.nestjsFactory();
            default -> new ExpressCookies();
          };
      cookies.setCookieParserFactory(cookieFactory);
      if (!cookies.hasCookieParser()) cookies.setCookieParser(cookieFactory.create(null, null));
      var jsonFactory =
          switch (framework) {
            case "hono" -> BodyParserAdapters.honoJsonFactory();
            case "fastify" -> BodyParserAdapters.fastifyJsonFactory();
            case "nestjs" -> BodyParserAdapters.nestjsJsonFactory();
            default -> new ExpressBodyParser();
          };
      bp.setJsonParserFactory(jsonFactory);
      if (!bp.hasBodyParser()) bp.setBodyParser(BodyParserAdapters.honoProvider());
      if (!jwt.hasProvider()) jwt.setProvider(new JsonWebToken());
      if (!rl.hasProvider()) rl.setProvider(new MemoryRateLimit());
    }

    public static ResourceFramework.Response requireAuth(ResourceFramework.Request req) {
      String uid = ResourceFramework.getUserId(req.locals());
      return uid == null ? ResourceFramework.sendUnauthorized() : null;
    }

    public static ResourceFramework.Response requireOwnership(
        ResourceFramework.Request req, String ownerId) {
      String uid = ResourceFramework.getUserId(req.locals());
      if (uid == null) return ResourceFramework.sendUnauthorized();
      if (!uid.equals(ownerId)) return ResourceFramework.sendForbidden(null, null);
      return null;
    }
  }
}
