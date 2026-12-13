package dev.molecule;

import dev.molecule.Analytics.*;
import java.io.IOException;
import java.net.URI;
import java.time.Instant;
import java.util.*;
import org.springframework.core.env.Environment;

public final class AnalyticsTransport implements RemoteBonds.Analytics {
  public record MixpanelOptions(
      String token, String host, String protocol, boolean debug, String groupType) {
    public static MixpanelOptions defaults() {
      return new MixpanelOptions(null, null, null, false, null);
    }
  }

  public record PostHogOptions(
      String apiKey, String host, int flushAt, long flushIntervalMs, String groupType) {
    public static PostHogOptions defaults() {
      return new PostHogOptions(null, null, 20, 10_000L, null);
    }
  }

  private final boolean posthog;
  private final String groupType;
  private final RemoteBonds.Transport client;
  private final Environment env;
  private final String explicitCredential;
  private final String explicitHost;
  private final String explicitProtocol;
  private final int flushAt;
  private final List<Map<String, Object>> batchQueue = new ArrayList<>();

  AnalyticsTransport(String provider, Environment env, RemoteBonds.Transport client) {
    this.env = env;
    this.client = client;
    this.explicitCredential = null;
    this.explicitHost = null;
    this.explicitProtocol = null;
    this.flushAt = 1;
    posthog =
        switch (provider) {
          case "posthog" -> true;
          case "mixpanel" -> false;
          default -> throw new IllegalArgumentException("Unknown analytics bond");
        };
    groupType = env.getProperty(posthog ? "POSTHOG_GROUP_TYPE" : "MIXPANEL_GROUP_TYPE", "company");
  }

  private AnalyticsTransport(
      boolean posthog,
      String credential,
      String host,
      String protocol,
      int flushAt,
      String groupType,
      RemoteBonds.Transport client) {
    this.posthog = posthog;
    this.explicitCredential = credential;
    this.explicitHost = host;
    this.explicitProtocol = protocol;
    this.flushAt = Math.max(1, flushAt);
    this.groupType = groupType == null || groupType.isBlank() ? "company" : groupType;
    this.client = client;
    this.env = null;
  }

  public static AnalyticsTransport mixpanel(MixpanelOptions options, RemoteBonds.Transport client) {
    var o = options == null ? MixpanelOptions.defaults() : options;
    return new AnalyticsTransport(
        false,
        o.token() == null ? "" : o.token(),
        o.host() == null || o.host().isBlank() ? "api.mixpanel.com" : o.host(),
        o.protocol() == null || o.protocol().isBlank() ? "https" : o.protocol(),
        1,
        o.groupType(),
        client);
  }

  public static AnalyticsTransport posthog(PostHogOptions options, RemoteBonds.Transport client) {
    var o = options == null ? PostHogOptions.defaults() : options;
    return new AnalyticsTransport(
        true,
        o.apiKey() == null ? "" : o.apiKey(),
        o.host() == null || o.host().isBlank() ? "https://us.i.posthog.com" : o.host(),
        null,
        o.flushAt() > 0 ? o.flushAt() : 20,
        o.groupType(),
        client);
  }

  private String mixpanelToken() {
    if (explicitCredential != null) return explicitCredential;
    return env == null ? "" : env.getProperty("MIXPANEL_TOKEN", "");
  }

  private String posthogKey() {
    if (explicitCredential != null) return explicitCredential;
    return env == null ? "" : env.getProperty("POSTHOG_API_KEY", "");
  }

  private String posthogHost() {
    if (explicitHost != null) return explicitHost;
    return env == null
        ? "https://us.i.posthog.com"
        : env.getProperty("POSTHOG_HOST", "https://us.i.posthog.com");
  }

  private static Map<String, Object> fields(Map<String, Object> custom, Object... fields) {
    var data = new LinkedHashMap<String, Object>();
    for (int i = 0; i < fields.length; i += 2)
      if (fields[i + 1] != null) data.put((String) fields[i], fields[i + 1]);
    if (custom != null) data.putAll(custom);
    return data;
  }

  private void mix(String endpoint, Map<String, Object> body) throws IOException {
    if (mixpanelToken().isEmpty()) return;
    String scheme = explicitProtocol == null ? "https" : explicitProtocol;
    String host = explicitHost == null ? "api.mixpanel.com" : explicitHost;
    String base = host.contains("://") ? host : scheme + "://" + host;
    URI uri = URI.create(base.endsWith("/") ? base + endpoint : base + "/" + endpoint);
    var result = client.request(uri, null, List.of(body));
    if (result.asInt() != 1) throw new IOException("Mixpanel rejected event");
  }

  private void capture(String event, String user, Map<String, Object> props, Instant timestamp)
      throws IOException {
    String key = posthogKey();
    if (key.isEmpty()) return;
    var payload =
        fields(
            null,
            "api_key",
            key,
            "event",
            event,
            "distinct_id",
            user == null ? "anonymous" : user,
            "properties",
            props,
            "timestamp",
            timestamp == null ? null : timestamp.toString());
    if (flushAt <= 1) {
      URI uri = URI.create(posthogHost()).resolve("/capture/");
      client.request(uri, null, payload);
      return;
    }
    List<Map<String, Object>> toSend = null;
    synchronized (batchQueue) {
      batchQueue.add(payload);
      if (batchQueue.size() >= flushAt) {
        toSend = new ArrayList<>(batchQueue);
        batchQueue.clear();
      }
    }
    if (toSend != null) sendPostHogBatch(key, toSend);
  }

  private void sendPostHogBatch(String key, List<Map<String, Object>> events) throws IOException {
    if (events.isEmpty() || key.isEmpty()) return;
    URI uri = URI.create(posthogHost()).resolve("/batch/");
    client.request(uri, null, Map.of("api_key", key, "batch", events));
  }

  public void track(Event event) throws IOException {
    var user = event.userId() == null ? event.anonymousId() : event.userId();
    if (posthog) capture(event.name(), user, event.properties(), event.timestamp());
    else {
      String token = mixpanelToken();
      if (token.isEmpty()) return;
      var data =
          fields(
              event.properties(),
              "distinct_id",
              user,
              "time",
              event.timestamp() == null ? null : event.timestamp().getEpochSecond());
      data.put("token", token);
      mix("track", Map.of("event", event.name(), "properties", data));
    }
  }

  public void identify(User user) throws IOException {
    var attrs =
        fields(
            user.traits(),
            posthog ? "email" : "$email",
            user.email(),
            posthog ? "name" : "$name",
            user.name());
    if (posthog) capture("$identify", user.userId(), Map.of("$set", attrs), null);
    else {
      String token = mixpanelToken();
      if (token.isEmpty()) return;
      mix("engage", fields(null, "$token", token, "$distinct_id", user.userId(), "$set", attrs));
    }
  }

  public void page(Page page) throws IOException {
    var props =
        fields(
            page.properties(),
            "page_name",
            page.name(),
            "page_category",
            page.category(),
            posthog ? "$current_url" : "page_url",
            page.url(),
            posthog ? "$pathname" : "page_path",
            page.path(),
            posthog ? "$referrer" : "page_referrer",
            page.referrer());
    track(
        new Event(
            posthog ? "$pageview" : "Page View", props, null, page.userId(), page.anonymousId()));
  }

  public void group(String id, Map<String, Object> traits) throws IOException {
    var props = traits == null ? Map.of() : traits;
    if (posthog)
      capture(
          "$groupidentify",
          "$" + groupType + "_" + id,
          Map.of("$group_type", groupType, "$group_key", id, "$group_set", props),
          null);
    else {
      String token = mixpanelToken();
      if (token.isEmpty()) return;
      mix(
          "groups",
          fields(null, "$token", token, "$group_key", groupType, "$group_id", id, "$set", props));
    }
  }

  @Override
  public void flush() throws IOException {
    if (!posthog) return;
    List<Map<String, Object>> toSend;
    synchronized (batchQueue) {
      if (batchQueue.isEmpty()) return;
      toSend = new ArrayList<>(batchQueue);
      batchQueue.clear();
    }
    sendPostHogBatch(posthogKey(), toSend);
  }

  @Override
  public void reset() {
    // Server-side PostHog/Mixpanel reset is a no-op
  }

  public void shutdown() throws IOException {
    flush();
  }
}
