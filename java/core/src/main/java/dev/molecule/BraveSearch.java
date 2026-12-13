package dev.molecule;

import com.fasterxml.jackson.databind.*;
import dev.molecule.WebSearch.*;
import java.io.*;
import java.util.*;

public final class BraveSearch implements WebSearch.Provider {
  public static final class Failure extends IllegalStateException {
    @Serial private static final long serialVersionUID = 1L;
    public final int status;

    private Failure(String message, int status) {
      super(message);
      this.status = status;
    }
  }

  private static final ObjectMapper JSON =
      new ObjectMapper().enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS);
  private final Http client;
  private final Options defaults;
  private final String baseUrl, key;
  private final int timeout;

  public BraveSearch(BondRegistry registry, String key) {
    this(registry, key, null, 15000, null);
  }

  public BraveSearch(
      BondRegistry registry, String key, String baseUrl, int timeout, Options defaults) {
    client = new Http(registry);
    this.key = key;
    this.baseUrl =
        baseUrl == null ? "https://api.search.brave.com" : baseUrl.replaceFirst("/+$", "");
    this.timeout = timeout;
    this.defaults = defaults == null ? new Options(null, null, null) : defaults;
  }

  @Override
  public String name() {
    return "brave";
  }

  private static String option(String value, String fallback) {
    String v = value == null ? fallback : value;
    return v == null || v.isEmpty() ? null : v;
  }

  @Override
  public Result search(String query, Options options) {
    if (query == null || query.matches("(?U)[\\s\\uFEFF]*"))
      throw new Failure("\"query\" must be non-empty text.", 0);
    if (query.length() > 400)
      throw new Failure("The query is " + query.length() + " characters; the limit is 400.", 0);
    if (key == null || key.isEmpty())
      throw new Failure(
          "BRAVE_SEARCH_API_KEY is not set. Create a subscription at https://brave.com/search/api/ and put the key in the API .env.",
          0);
    var o = options == null ? defaults : options;
    int count =
        Math.clamp(
            o.count() == null ? Objects.requireNonNullElse(defaults.count(), 5) : o.count(), 1, 20);
    String params =
        MarketHttp.params(
            "q",
            query,
            "count",
            Integer.toString(count),
            "country",
            option(o.country(), defaults.country()),
            "search_lang",
            option(o.searchLang(), defaults.searchLang()));
    Http.Response response;
    try {
      response =
          client.get(
              baseUrl + "/res/v1/web/search?" + params,
              Map.of(
                  "headers",
                  Map.of("Accept", "application/json", "X-Subscription-Token", key),
                  "timeout",
                  timeout,
                  "responseType",
                  "text",
                  "redirect",
                  "manual"));
    } catch (Http.Failure failure) {
      if (failure.response == null) throw new Failure(failure.getMessage(), 0);
      response = failure.response;
    } catch (IOException e) {
      throw new UncheckedIOException(e);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw new IllegalStateException(e);
    }
    int status = response.status();
    String raw = (String) response.data();
    if (status < 200 || status > 299)
      throw new Failure(
          "Brave web search failed ("
              + status
              + "): "
              + raw.substring(0, Math.min(200, raw.length())),
          status);
    try {
      JsonNode data = JSON.readValue(raw, JsonNode.class);
      var items = new ArrayList<Item>();
      for (var r : data.path("web").path("results"))
        items.add(
            new Item(
                r.path("title").asText(""),
                r.path("url").asText(""),
                option(r.path("description").textValue(), null)));
      return new Result(data.path("query").path("original").asText(query), items);
    } catch (IOException e) {
      throw new Failure("Brave returned " + status + " with a non-JSON body.", status);
    }
  }
}
