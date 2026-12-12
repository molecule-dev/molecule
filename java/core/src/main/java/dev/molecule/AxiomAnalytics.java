package dev.molecule;

import java.time.*;
import java.util.*;

public final class AxiomAnalytics implements Analytics.Sink, AutoCloseable {
  private final AxiomIngester destination;
  private final Clock clock;

  public AxiomAnalytics(AxiomIngester destination, Clock clock) {
    this.destination = destination;
    this.clock = clock;
  }

  private static Map<String, Object> fields(Map<String, Object> base, Object... pairs) {
    var result = new LinkedHashMap<String, Object>();
    if (base != null) result.putAll(base);
    for (int i = 0; i < pairs.length; i += 2) {
      String name = (String) pairs[i];
      if (pairs[i + 1] == null) result.remove(name);
      else result.put(name, pairs[i + 1]);
    }
    result.values().removeIf(""::equals);
    return result;
  }

  private void emit(
      String kind,
      String event,
      Instant time,
      String user,
      String anon,
      String group,
      Map<String, Object> properties) {
    destination.ingest(
        fields(
            null,
            "_time",
            HttpAnalytics.iso(time == null ? clock.instant() : time),
            "kind",
            kind,
            "event",
            event,
            "userId",
            user,
            "anonymousId",
            anon,
            "groupId",
            group,
            "properties",
            properties));
  }

  @Override
  public void identify(Analytics.User user) {
    emit(
        "identify",
        "user.identified",
        null,
        user.userId(),
        null,
        null,
        fields(user.traits(), "email", user.email(), "name", user.name()));
  }

  @Override
  public void track(Analytics.Event event) {
    emit(
        "track",
        event.name(),
        event.timestamp(),
        event.userId(),
        event.anonymousId(),
        null,
        event.properties());
  }

  @Override
  public void page(Analytics.Page page) {
    emit(
        "page",
        "page.view",
        null,
        page.userId(),
        page.anonymousId(),
        null,
        fields(
            page.properties(),
            "name",
            page.name(),
            "category",
            page.category(),
            "url",
            page.url(),
            "path",
            page.path(),
            "referrer",
            page.referrer()));
  }

  @Override
  public void group(String id, Map<String, Object> traits) {
    emit("group", "group", null, null, null, id, traits);
  }

  @Override
  public void flush() {
    destination.flush();
  }

  public AxiomIngester.Stats stats() {
    return destination.stats();
  }

  public boolean enabled() {
    return destination.enabled();
  }

  public String dataset() {
    return destination.dataset();
  }

  @Override
  public void close() {
    destination.close();
  }
}
