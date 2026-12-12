package dev.molecule;

import static dev.molecule.Broker.*;

import dev.molecule.Screenshots.*;
import java.util.*;

public final class BrokerScreenshots implements Screenshots.Capturer {
  private final Broker broker;

  public BrokerScreenshots(Broker broker) {
    this.broker = broker;
  }

  public record Result(String data, String mimeType, int width, int height, int bytes) {}

  private static int max(String field) {
    return limit("screenshots", field);
  }

  private static void range(String key, Number value, int min, int max) {
    if (value != null && (value.longValue() < min || value.longValue() > max))
      throw invalid("\"options." + key + "\" must be an integer from " + min + " to " + max + ".");
  }

  public byte[] capture(Source source, Options options) {
    return Base64.getDecoder().decode(captureWithMeta(source, options).data());
  }

  public Result captureWithMeta(Source s, Options o) {
    if (s == null || (s.url() == null) == (s.html() == null))
      throw invalid("Pass exactly one of \"url\" or \"html\".");
    var body = new LinkedHashMap<String, Object>();
    if (s.url() != null) {
      int chars = max("maxUrlChars");
      if (s.url().isEmpty() || s.url().length() > chars)
        throw invalid("\"url\" must be 1-" + chars + " characters.");
      BrokerContent.url("url", s.url());
      body.put("url", s.url());
    } else {
      if (s.html().isEmpty()) throw invalid("\"html\" must be non-empty text.");
      int chars = max("maxHtmlChars");
      if (s.html().length() > chars)
        throw large(
            "\"html\" is " + s.html().length() + " characters; the limit is " + chars + ".");
      body.put("html", s.html());
    }
    if (o != null) {
      range("width", o.width(), max("minViewport"), max("maxViewport"));
      range("height", o.height(), max("minViewport"), max("maxViewport"));
      double scale = Objects.requireNonNullElse(o.scale(), 1d);
      if (!Double.isFinite(scale) || scale < 1 || scale > max("maxScale"))
        throw invalid("\"options.scale\" must be a number from 1 to " + max("maxScale") + ".");
      range("quality", o.quality(), 1, max("maxQuality"));
      range("delayMs", o.delayMs(), 0, max("maxDelayMs"));
      int width = Objects.requireNonNullElse(o.width(), 1280),
          height =
              Boolean.TRUE.equals(o.fullPage())
                  ? max("maxFullPageHeight")
                  : Objects.requireNonNullElse(o.height(), 800);
      int pixels = max("maxPixels");
      if (width * height * scale * scale > pixels)
        throw invalid(
            "The capture is "
                + width
                + "×"
                + height
                + " at scale "
                + java.math.BigDecimal.valueOf(scale).stripTrailingZeros().toPlainString()
                + " — over the "
                + pixels
                + "-pixel budget. Reduce the viewport or the scale.");
      body.put("options", o);
    }
    return decode(broker.post("screenshots", "screenshots/capture", body, 60000), Result.class);
  }
}
