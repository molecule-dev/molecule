package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import dev.molecule.Syndication.*;
import java.time.*;
import java.util.*;
import java.util.concurrent.atomic.*;
import org.junit.jupiter.api.Test;

class SyndicationTest {
  private static class Time extends Clock {
    long now;

    public Instant instant() {
      return Instant.ofEpochMilli(now);
    }

    public ZoneId getZone() {
      return ZoneOffset.UTC;
    }

    public Clock withZone(ZoneId zone) {
      return Clock.fixed(instant(), zone);
    }
  }

  @Test
  void publishedFeeds() throws Exception {
    var p =
        new ProcessBuilder("node", "../reference/syndication.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var json = new ObjectMapper();
    var data = json.readTree(p.getInputStream());
    assertEquals(0, p.waitFor());
    var clock = new Time();
    clock.now = data.get("now").asLong();
    var sut = new Syndication(clock);
    assertEquals(36, data.get("rows").size());
    for (var row : data.get("rows")) {
      var feed = json.treeToValue(row.get("data"), Feed.class);
      var options = json.treeToValue(row.get("options"), Options.class);
      assertEquals(row.get("rss").asText(), sut.serializeRss2(feed, options));
      assertEquals(row.get("atom").asText(), sut.serializeAtom1(feed, options));
      assertEquals(row.get("json").asText(), sut.serializeJsonFeed(feed, options));
    }
    assertEquals(24, data.get("errors").size());
    for (var row : data.get("errors")) {
      var feed = json.treeToValue(row.get("data"), Feed.class);
      var format =
          Arrays.stream(Format.values())
              .filter(f -> f.id.equals(row.get("format").asText()))
              .findFirst()
              .orElseThrow();
      var error = assertThrows(FeedSerializeError.class, () -> sut.serializeFeed(feed, format));
      assertEquals(row.get("message").asText(), error.getMessage());
      assertEquals(format, error.format);
    }
    var feed = json.treeToValue(data.get("rows").get(1).get("data"), Feed.class);
    for (var row : data.get("handlers")) {
      var loads = new AtomicInteger();
      var failures = new AtomicInteger();
      var handle =
          sut.createFeedHandler(
              () -> {
                if (loads.incrementAndGet() == 3) throw new IllegalStateException();
                return feed;
              },
              row.has("ttl") ? row.get("ttl").asLong() : null,
              Map.of("xml", Format.RSS),
              e -> failures.incrementAndGet());
      for (var call : row.get("calls")) {
        clock.now = call.get("time").asLong();
        var response = handle.apply(json.treeToValue(call.get("req"), Request.class));
        assertEquals(call.get("result"), json.valueToTree(response));
        assertEquals(call.get("loads").asInt(), loads.get());
        assertEquals(call.get("failures").asInt(), failures.get());
      }
    }
  }
}
