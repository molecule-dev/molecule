package dev.molecule;

import static dev.molecule.Broker.*;

import dev.molecule.WebContent.*;
import java.net.URI;
import java.util.*;

public final class BrokerContent implements WebContent.Provider {
  private static final String NAME = "web-content";
  private final Broker broker;

  public BrokerContent(Broker broker) {
    this.broker = broker;
  }

  public String name() {
    return "molecule";
  }

  public WebContentResult fetch(WebContentSource source, WebContentOptions options) {
    return call(source, options, true);
  }

  public WebContentResult extract(WebContentSource source, WebContentOptions options) {
    return call(source, options, false);
  }

  static void url(String key, String value) {
    try {
      var uri = URI.create(value);
      if (uri.getHost() == null
          || !("http".equalsIgnoreCase(uri.getScheme())
              || "https".equalsIgnoreCase(uri.getScheme()))) throw new IllegalArgumentException();
    } catch (IllegalArgumentException ex) {
      throw invalid("\"" + key + "\" must be an absolute http(s) URL.");
    }
  }

  private WebContentResult call(WebContentSource s, WebContentOptions o, boolean fetch) {
    String message = "Pass exactly one of \"url\" or \"html\".";
    if (s == null || (s.url() == null) == (s.html() == null)) throw invalid(message);
    var body = new LinkedHashMap<String, Object>();
    if (s.url() != null) {
      int max = limit(NAME, "maxUrlChars");
      if (s.url().isEmpty() || s.url().length() > max)
        throw invalid("\"url\" must be 1-" + max + " characters.");
      url("url", s.url());
      body.put("url", s.url());
    } else {
      int max = limit(NAME, "maxHtmlChars");
      if (s.html().isEmpty()) throw invalid("\"html\" must be non-empty text.");
      if (s.html().length() > max)
        throw large("\"html\" is " + s.html().length() + " characters; the limit is " + max + ".");
      body.put("html", s.html());
    }
    if (s.baseUrl() != null) {
      url("baseUrl", s.baseUrl());
      if (!fetch) body.put("baseUrl", s.baseUrl());
    }
    if (o != null) {
      if (o.mode() != null && !Set.of("raw", "browser").contains(o.mode()))
        throw invalid("\"options.mode\" must be \"raw\" or \"browser\".");
      if (o.format() != null && !Set.of("markdown", "text").contains(o.format()))
        throw invalid("\"options.format\" must be \"markdown\" or \"text\".");
      int max = limit(NAME, "maxSettleMs");
      if (o.settleMs() != null
          && (o.settleMs() < 0 || o.settleMs() > max || o.settleMs() != o.settleMs().intValue()))
        throw invalid("\"options.settleMs\" must be an integer from 0 to " + max + ".");
      body.put("options", o);
    }
    if (fetch != (s.url() != null)) throw invalid(message);
    var res = broker.post(NAME, fetch ? "web-content/fetch" : "web-content/extract", body, 60000);
    if (!res.path("content").isTextual())
      throw new Failure(
          "molecule.dev returned no content.", 502, "hostedServices.error.upstreamFailed");
    return Broker.decode(res, WebContentResult.class);
  }
}
