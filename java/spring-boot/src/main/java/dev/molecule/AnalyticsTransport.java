package dev.molecule;

import dev.molecule.Analytics.*;
import java.io.IOException;
import java.net.URI;
import java.util.*;
import org.springframework.core.env.Environment;

final class AnalyticsTransport implements RemoteBonds.Analytics {
  private final boolean posthog;
  private final String groupType;
  private final RemoteBonds.Transport client;
  private final Environment env;

  AnalyticsTransport(String provider, Environment env, RemoteBonds.Transport client) {
    this.env = env;
    this.client = client;
    posthog =
        switch (provider) {
          case "posthog" -> true;
          case "mixpanel" -> false;
          default -> throw new IllegalArgumentException("Unknown analytics bond");
        };
    groupType = env.getProperty(posthog ? "POSTHOG_GROUP_TYPE" : "MIXPANEL_GROUP_TYPE", "company");
  }

  private static Map<String, Object> fields(Map<String, Object> custom, Object... fields) {
    var data = new LinkedHashMap<String, Object>();
    for (int i = 0; i < fields.length; i += 2)
      if (fields[i + 1] != null) data.put((String) fields[i], fields[i + 1]);
    if (custom != null) data.putAll(custom);
    return data;
  }

  private void mix(String endpoint, Map<String, Object> body) throws IOException {
    if (env.getProperty("MIXPANEL_TOKEN", "").isEmpty()) return;
    var result =
        client.request(URI.create("https://api.mixpanel.com/" + endpoint), null, List.of(body));
    if (result.asInt() != 1) throw new IOException("Mixpanel rejected event");
  }

  private void capture(
      String event, String user, Map<String, Object> props, java.time.Instant timestamp)
      throws IOException {
    var key = env.getRequiredProperty("POSTHOG_API_KEY");
    var uri =
        URI.create(env.getProperty("POSTHOG_HOST", "https://us.i.posthog.com"))
            .resolve("/capture/");
    client.request(
        uri,
        null,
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
            timestamp == null ? null : timestamp.toString()));
  }

  public void track(Event event) throws IOException {
    var user = event.userId() == null ? event.anonymousId() : event.userId();
    if (posthog) capture(event.name(), user, event.properties(), event.timestamp());
    else {
      var data =
          fields(
              event.properties(),
              "distinct_id",
              user,
              "time",
              event.timestamp() == null ? null : event.timestamp().getEpochSecond());
      data.put("token", env.getProperty("MIXPANEL_TOKEN"));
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
    else
      mix(
          "engage",
          fields(
              null,
              "$token",
              env.getProperty("MIXPANEL_TOKEN"),
              "$distinct_id",
              user.userId(),
              "$set",
              attrs));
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
    else
      mix(
          "groups",
          fields(
              null,
              "$token",
              env.getProperty("MIXPANEL_TOKEN"),
              "$group_key",
              groupType,
              "$group_id",
              id,
              "$set",
              props));
  }
}
