package dev.molecule;

import java.util.*;
import java.util.function.UnaryOperator;

public final class CookieParser extends Middleware.Binding<CookieParser.Factory> {
  public record Options(UnaryOperator<String> decode) {}

  public interface Factory {
    Middleware create(List<String> secrets, Options options);
  }

  public CookieParser(BondRegistry registry) {
    super(registry, "cookie-parser", "cookie parser", "factory", "cookie parser", Factory.class);
  }

  public void setCookieParser(Middleware handler) {
    set(handler);
  }

  public Middleware getCookieParser() {
    return get();
  }

  public boolean hasCookieParser() {
    return has();
  }

  public void setCookieParserFactory(Factory factory) {
    setFactory(factory);
  }

  public Optional<Factory> getCookieParserFactory() {
    return factory();
  }

  public Middleware createCookieParserMiddleware(List<String> secrets, Options options) {
    return requireFactory().create(secrets, options);
  }

  public void cookieParser(Middleware.Request req, Middleware.Response res, Middleware.Next next) {
    get().handle(req, res, next);
  }
}
