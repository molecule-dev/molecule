package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import org.junit.jupiter.api.Test;

class FeedReaderTest {
  @Test
  void publishedReader() throws Exception {
    var p =
        new ProcessBuilder("node", "../reference/feed-reader.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var json = new ObjectMapper();
    var data = json.readTree(p.getInputStream());
    assertEquals(0, p.waitFor());
    var sut = new FeedReader();
    assertEquals(168, data.get("rows").size());
    for (var row : data.get("rows")) {
      var body = row.get("body").asText();
      var options = json.treeToValue(row.get("options"), FeedReader.Options.class);
      assertEquals(row.get("format").asText(), FeedReader.detectFeedFormat(body, null));
      var result = sut.parseFeed(body, options);
      assertEquals(row.get("result"), json.valueToTree(result));
    }
    for (var row : data.get("html"))
      assertEquals(row.get(1).asText(), FeedReader.sanitizeHtml(row.get(0).asText()));
    for (var row : data.get("errors"))
      assertEquals(
          row.get(1).asText(),
          assertThrows(
                  FeedReader.FeedParseError.class, () -> sut.parseFeed(row.get(0).asText(), null))
              .getMessage());
    assertThrows(
        FeedReader.FeedParseError.class,
        () -> sut.parseFeed("<!DOCTYPE rss><rss><channel/></rss>", null));
  }
}
