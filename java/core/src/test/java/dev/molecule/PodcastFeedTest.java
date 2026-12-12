package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import java.time.*;
import org.junit.jupiter.api.Test;

class PodcastFeedTest {
  @Test
  void publishedPodcast() throws Exception {
    var p =
        new ProcessBuilder("node", "../reference/podcast.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var json = new ObjectMapper();
    var data = json.readTree(p.getInputStream());
    assertEquals(0, p.waitFor());
    assertEquals(64, data.get("rows").size());
    var feed = new PodcastFeed();
    for (var row : data.get("rows")) {
      var podcast = json.treeToValue(row.get("data"), PodcastFeed.Podcast.class);
      var o = row.get("options");
      var options =
          new PodcastFeed.Options(
              o.get("includePodcastNamespace").asBoolean(),
              o.has("buildDate") ? Instant.parse(o.get("buildDate").asText()) : null);
      var handler = feed.createPodcastFeedHandler(id -> "ok".equals(id) ? podcast : null, options);
      assertEquals(row.get("ok"), json.valueToTree(handler.apply("ok")));
      assertEquals(row.get("missing"), json.valueToTree(handler.apply("missing")));
    }
    assertEquals(508, data.get("durations").size());
    for (var d : data.get("durations")) {
      double n = d.get(0).asDouble();
      if (d.size() == 3)
        assertEquals(
            d.get(2).asText(),
            assertThrows(IllegalArgumentException.class, () -> PodcastFeed.formatItunesDuration(n))
                .getMessage());
      else assertEquals(d.get(1).asText(), PodcastFeed.formatItunesDuration(n));
    }
    for (var d : data.get("dates")) {
      String value = d.get(0).asText();
      if (d.size() == 3)
        assertEquals(
            d.get(2).asText(),
            assertThrows(IllegalArgumentException.class, () -> PodcastFeed.formatRfc822(value))
                .getMessage());
      else assertEquals(d.get(1).asText(), PodcastFeed.formatRfc822(value));
    }
  }
}
