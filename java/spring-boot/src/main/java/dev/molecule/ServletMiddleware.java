package dev.molecule;

import jakarta.servlet.*;
import jakarta.servlet.http.*;
import java.io.IOException;
import java.util.*;
import org.springframework.boot.autoconfigure.condition.ConditionalOnMissingBean;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.env.Environment;
import org.springframework.web.filter.OncePerRequestFilter;

@Configuration(proxyBeanMethods = false)
public class ServletMiddleware {
  @Bean
  @ConditionalOnMissingBean(Cors.Factory.class)
  ExpressCors corsFactory() {
    return new ExpressCors();
  }

  @Bean
  @ConditionalOnMissingBean(CookieParser.Factory.class)
  ExpressCookies cookieParserFactory() {
    return new ExpressCookies();
  }

  @Bean
  BondConfiguration.Registration parserRegistration(
      Cors.Factory cors, CookieParser.Factory cookies, Environment env) {
    var settings = new HashMap<String, String>();
    for (String key :
        List.of(
            "NODE_ENV",
            "APP_ORIGIN",
            "SITE_ORIGIN",
            "APP_URL",
            "APP_URL_SCHEME",
            "CORS_ORIGIN",
            "CAPACITOR_ANDROID",
            "CAPACITOR_ANDROID_HOSTNAME")) settings.put(key, env.getProperty(key, ""));
    return registry -> {
      var c = new Cors(registry);
      c.setCorsFactory(cors);
      if (!c.hasCors()) c.setCors(cors.create(Cors.createDefaultCorsOptions(settings)));
      var p = new CookieParser(registry);
      p.setCookieParserFactory(cookies);
      if (!p.hasCookieParser()) p.setCookieParser(cookies.create(null, null));
    };
  }

  record Incoming(HttpServletRequest request, Map<String, Object> attributes)
      implements Middleware.Request {
    public String method() {
      return request.getMethod();
    }

    public String path() {
      return request.getRequestURI();
    }

    public String url() {
      return request.getRequestURL().toString();
    }

    public String header(String name) {
      return request.getHeader(name);
    }
  }

  record Outgoing(HttpServletResponse response, List<Runnable> listeners)
      implements ExpressCors.Headers {
    public int statusCode() {
      return response.getStatus();
    }

    public void onFinish(Runnable callback) {
      listeners.add(callback);
    }

    public String get(String key) {
      return response.getHeader(key);
    }

    public void set(String key, String value) {
      response.setHeader(key, value);
    }

    public void end(int status) {
      response.setStatus(status);
    }
  }

  @Bean
  @ConditionalOnMissingBean(BodyParser.JsonFactory.class)
  ExpressBodyParser bodyParserFactory() {
    return new ExpressBodyParser();
  }

  @Bean
  @ConditionalOnMissingBean(BodyParser.UploadFactory.class)
  BodyParser.UploadFactory multipartParser() {
    return new MultipartUploads();
  }

  @Bean
  BondConfiguration.Registration multipartRegistration(
      BodyParser.UploadFactory factory, ExpressBodyParser jsonFactory) {
    return registry -> {
      var bp = new BodyParser(registry);
      bp.setUploadParserFactory(factory);
      bp.setJsonParserFactory(jsonFactory);
      if (!bp.hasBodyParser()) bp.setBodyParser(jsonFactory.provider());
    };
  }

  public record UploadRoute(
      String method, String path, BodyParser.UploadOptions options, boolean allowActiveTypes) {}

  @Bean
  OncePerRequestFilter moleculeHttpMiddleware(
      BondRegistry registry, Environment env, List<UploadRoute> routes) {
    var stages = new ArrayList<Middleware>();
    stages.add(new Cors(registry)::cors);
    stages.add(new CookieParser(registry)::cookieParser);
    var modules =
        Arrays.stream(env.getProperty("molecule.modules", "").split(","))
            .map(String::strip)
            .toList();
    if (modules.contains("@molecule/api-middleware-request-logging"))
      stages.add(new Middleware.RequestLogging(registry).createRequestLoggingMiddleware(null));
    if (modules.contains("@molecule/api-middleware-analytics"))
      stages.add(new Middleware.Tracking(registry).createAnalyticsMiddleware(null));
    for (var route : routes) {
      var parser = new Uploads(registry).receiveUploads(route.options(), route.allowActiveTypes());
      stages.add(
          (request, response, next) -> {
            if (route.method().equalsIgnoreCase(request.method())
                && route.path().equals(request.path())) parser.handle(request, response, next);
            else next.proceed();
          });
    }
    return new OncePerRequestFilter() {
      protected void doFilterInternal(
          HttpServletRequest req, HttpServletResponse res, FilterChain chain)
          throws IOException, ServletException {
        var input = new Incoming(req, new HashMap<>());
        var output = new Outgoing(res, new ArrayList<>());
        for (var handler : stages) {
          var passed = new java.util.concurrent.atomic.AtomicBoolean();
          handler.handle(
              input,
              output,
              error -> {
                if (error != null) throw new IllegalStateException(error);
                passed.set(true);
              });
          if (!passed.get()) return;
        }
        input.attributes.forEach(req::setAttribute);
        try {
          chain.doFilter(req, res);
        } catch (IOException | ServletException | RuntimeException ex) {
          input.attributes.put("upload.failure", true);
          output.listeners.forEach(Runnable::run);
          throw ex;
        }
        if (!req.isAsyncStarted()) output.listeners.forEach(Runnable::run);
        else
          req.getAsyncContext()
              .addListener(
                  new AsyncListener() {
                    public void onComplete(AsyncEvent event) {
                      output.listeners.forEach(Runnable::run);
                    }

                    public void onTimeout(AsyncEvent event) {}

                    public void onError(AsyncEvent event) {}

                    public void onStartAsync(AsyncEvent event) {
                      event.getAsyncContext().addListener(this);
                    }
                  });
      }
    };
  }
}
