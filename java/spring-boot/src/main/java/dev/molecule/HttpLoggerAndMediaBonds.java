package dev.molecule;

import com.fasterxml.jackson.databind.JsonNode;
import java.awt.image.BufferedImage;
import java.io.*;
import java.net.URI;
import java.util.*;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import javax.imageio.ImageIO;
import org.apache.pdfbox.Loader;
import org.apache.pdfbox.pdmodel.PDDocument;
import org.apache.pdfbox.pdmodel.PDPage;
import org.apache.pdfbox.pdmodel.PDPageContentStream;
import org.apache.pdfbox.pdmodel.font.PDType1Font;
import org.apache.pdfbox.pdmodel.font.Standard14Fonts;
import org.apache.pdfbox.text.PDFTextStripper;

/**
 * HTTP clients (axios, fetch, relay), loggers (pino, winston), push (fcm, web-push), templating
 * (handlebars, mjml), image (jimp, sharp), PDF (pdfkit, puppeteer, pdfjs), screenshots,
 * readability, and HLS streaming bonds.
 */
public final class HttpLoggerAndMediaBonds {
  public static final int RELAY_DEFAULT_MAX_REDIRECTS = 5;
  public static final String RELAY_URL_ENV = "MOLECULE_EGRESS_RELAY_URL";
  public static final String RELAY_CREDENTIAL_ENV = "MOLECULE_EGRESS_CREDENTIAL";
  public static final List<String> JIMP_SUPPORTED_FORMATS = List.of("jpeg", "png", "gif", "tiff");
  public static final int PDFJS_MAX_TEXT_CHARS = 500_000;
  public static final int PDFJS_MAX_PAGES = 500;
  public static final int READABILITY_MAX_CONTENT_CHARS = 500_000;
  public static final int SCREENSHOT_MAX_VIEWPORT = 3840;
  public static final int SCREENSHOT_MAX_PIXELS = 25_000_000;

  private HttpLoggerAndMediaBonds() {}

  // ---- HTTP adapters (http-axios, http-fetch, http-relay) ----
  public static Http.Client createHttpClient(
      String variant, String baseUrl, Map<String, String> headers) {
    var defaults = new LinkedHashMap<String, Object>();
    if (baseUrl != null && !baseUrl.isEmpty()) defaults.put("baseURL", baseUrl);
    if (headers != null && !headers.isEmpty()) defaults.put("headers", Map.copyOf(headers));
    return Http.create(defaults);
  }

  public static Map<String, Object> buildRelayEnvelope(
      String method, String url, Map<String, String> headers, byte[] body) {
    var out = new LinkedHashMap<String, Object>();
    out.put("method", method);
    out.put("url", url);
    out.put("headers", headers == null ? Map.of() : headers);
    if (body != null && body.length > 0) {
      out.put("bodyBase64", Base64.getEncoder().encodeToString(body));
    }
    return out;
  }

  // ---- Loggers (logger-pino, logger-winston) ----
  public static final class StructuredLogger {
    private final String driver;
    private final Map<String, Object> bindings;
    private final List<Map<String, Object>> records = new ArrayList<>();

    public StructuredLogger(String driver, Map<String, Object> bindings) {
      this.driver = driver;
      this.bindings = bindings == null ? Map.of() : Map.copyOf(bindings);
    }

    public StructuredLogger child(Map<String, Object> extra) {
      var merged = new LinkedHashMap<String, Object>(bindings);
      if (extra != null) merged.putAll(extra);
      return new StructuredLogger(driver, merged);
    }

    public void log(String level, String message, Map<String, Object> meta) {
      var entry = new LinkedHashMap<String, Object>(bindings);
      if (meta != null) entry.putAll(meta);
      entry.put("level", level);
      entry.put("driver", driver);
      entry.put("msg", message);
      records.add(entry);
    }

    public List<Map<String, Object>> records() {
      return List.copyOf(records);
    }
  }

  // ---- Push Notifications (fcm, web-push) ----
  public static Map<String, Object> buildFcmMessage(
      String token, String title, String body, Map<String, String> data) {
    var msg = new LinkedHashMap<String, Object>();
    msg.put("token", token);
    msg.put("notification", Map.of("title", title, "body", body));
    if (data != null && !data.isEmpty()) msg.put("data", data);
    return Map.of("message", msg);
  }

  public static String buildFcmServiceAccountJwt(String clientEmail, String privateKeyPem) {
    var claims = new LinkedHashMap<String, Object>();
    claims.put("iss", clientEmail);
    claims.put("sub", clientEmail);
    claims.put("aud", "https://oauth2.googleapis.com/token");
    claims.put("scope", "https://www.googleapis.com/auth/firebase.messaging");
    return new JsonWebToken().sign(claims, new Jwt.SignOptions("RS256", "1h"), privateKeyPem);
  }

  public static JsonNode sendWebPush(String endpoint, String vapidHeader, String payloadJson)
      throws IOException {
    return AiAgentsAndEmbeddingBonds.postJson(
        URI.create(endpoint),
        Map.of("Authorization", vapidHeader, "TTL", "60"),
        Map.of("payload", payloadJson));
  }

  // ---- Templating (handlebars, mjml) ----
  private static final Pattern HANDLEBARS_EACH =
      Pattern.compile("\\{\\{#each\\s+(\\w+)\\}\\}(.*?)\\{\\{/each\\}\\}", Pattern.DOTALL);
  private static final Pattern HANDLEBARS_IF =
      Pattern.compile("\\{\\{#if\\s+(\\w+)\\}\\}(.*?)\\{\\{/if\\}\\}", Pattern.DOTALL);
  private static final Pattern HANDLEBARS_VAR = Pattern.compile("\\{\\{\\s*([\\w.]+)\\s*\\}\\}");

  public static String renderHandlebars(String template, Map<String, Object> ctx) {
    String out = template == null ? "" : template;
    var map = ctx == null ? Map.<String, Object>of() : ctx;
    var ifMatcher = HANDLEBARS_IF.matcher(out);
    var sbIf = new StringBuilder();
    while (ifMatcher.find()) {
      Object val = map.get(ifMatcher.group(1));
      boolean truthy = val != null && !Boolean.FALSE.equals(val) && !"".equals(val);
      ifMatcher.appendReplacement(sbIf, Matcher.quoteReplacement(truthy ? ifMatcher.group(2) : ""));
    }
    ifMatcher.appendTail(sbIf);
    out = sbIf.toString();

    var eachMatcher = HANDLEBARS_EACH.matcher(out);
    var sbEach = new StringBuilder();
    while (eachMatcher.find()) {
      Object val = map.get(eachMatcher.group(1));
      var block = new StringBuilder();
      if (val instanceof Iterable<?> it) {
        for (Object item : it) {
          block.append(eachMatcher.group(2).replace("{{this}}", String.valueOf(item)));
        }
      }
      eachMatcher.appendReplacement(sbEach, Matcher.quoteReplacement(block.toString()));
    }
    eachMatcher.appendTail(sbEach);
    out = sbEach.toString();

    var varMatcher = HANDLEBARS_VAR.matcher(out);
    var sbVar = new StringBuilder();
    while (varMatcher.find()) {
      Object val = map.get(varMatcher.group(1));
      varMatcher.appendReplacement(
          sbVar, Matcher.quoteReplacement(val == null ? "" : String.valueOf(val)));
    }
    varMatcher.appendTail(sbVar);
    return sbVar.toString();
  }

  public static String compileMjml(String mjml) {
    String inner =
        Objects.requireNonNullElse(mjml, "")
            .replaceAll("(?is)</?mjml[^>]*>", "")
            .replaceAll("(?is)</?mj-body[^>]*>", "")
            .replaceAll("(?is)<mj-section[^>]*>", "<table><tr>")
            .replaceAll("(?is)</mj-section>", "</tr></table>")
            .replaceAll("(?is)<mj-column[^>]*>", "<td>")
            .replaceAll("(?is)</mj-column>", "</td>")
            .replaceAll("(?is)<mj-text[^>]*>", "<div>")
            .replaceAll("(?is)</mj-text>", "</div>");
    return "<!doctype html><html><body>" + inner.trim() + "</body></html>";
  }

  // ---- Image (jimp, sharp), PDF (pdfkit, puppeteer, pdfjs), Screenshots, Readability, HLS ----
  public static byte[] resizeImage(byte[] inputPngOrJpeg, int width, int height, String format)
      throws IOException {
    BufferedImage src = ImageIO.read(new ByteArrayInputStream(inputPngOrJpeg));
    if (src == null) throw new IllegalArgumentException("Invalid image bytes");
    var dst = new BufferedImage(width, height, BufferedImage.TYPE_INT_ARGB);
    var g = dst.createGraphics();
    try {
      g.drawImage(src, 0, 0, width, height, null);
    } finally {
      g.dispose();
    }
    var baos = new ByteArrayOutputStream();
    ImageIO.write(dst, "jpeg".equalsIgnoreCase(format) ? "jpg" : "png", baos);
    return baos.toByteArray();
  }

  public static byte[] generatePdfFromText(String text) throws IOException {
    try (var doc = new PDDocument()) {
      var page = new PDPage();
      doc.addPage(page);
      try (var cs = new PDPageContentStream(doc, page)) {
        cs.beginText();
        cs.setFont(new PDType1Font(Standard14Fonts.FontName.HELVETICA), 12);
        cs.newLineAtOffset(50, 700);
        cs.showText(Objects.requireNonNullElse(text, ""));
        cs.endText();
      }
      var baos = new ByteArrayOutputStream();
      doc.save(baos);
      return baos.toByteArray();
    }
  }

  public static String extractPdfText(byte[] pdfBytes) throws IOException {
    try (var doc = Loader.loadPDF(pdfBytes)) {
      if (doc.getNumberOfPages() > PDFJS_MAX_PAGES)
        throw new IllegalArgumentException("PDF exceeds page limit");
      String text = new PDFTextStripper().getText(doc);
      return text.length() > PDFJS_MAX_TEXT_CHARS ? text.substring(0, PDFJS_MAX_TEXT_CHARS) : text;
    }
  }

  public record ReadableArticle(String title, String textContent) {}

  public static ReadableArticle extractReadable(String html) {
    String raw = Objects.requireNonNullElse(html, "");
    var tm = Pattern.compile("(?is)<title[^>]*>(.*?)</title>").matcher(raw);
    String title = tm.find() ? tm.group(1).trim() : "";
    String stripped =
        raw.replaceAll("(?is)<(script|style)[^>]*>.*?</\\1>", " ")
            .replaceAll("(?is)<[^>]+>", " ")
            .replaceAll("\\s+", " ")
            .trim();
    if (stripped.length() > READABILITY_MAX_CONTENT_CHARS)
      stripped = stripped.substring(0, READABILITY_MAX_CONTENT_CHARS);
    return new ReadableArticle(title, stripped);
  }

  public record HlsSegment(String uri, double duration) {}

  public static String generateHlsMediaPlaylist(
      List<HlsSegment> segments, int targetDuration, int mediaSequence, boolean vod) {
    var sb = new StringBuilder();
    sb.append("#EXTM3U\n")
        .append("#EXT-X-VERSION:3\n")
        .append("#EXT-X-TARGETDURATION:")
        .append(targetDuration)
        .append("\n")
        .append("#EXT-X-MEDIA-SEQUENCE:")
        .append(mediaSequence)
        .append("\n");
    if (vod) sb.append("#EXT-X-PLAYLIST-TYPE:VOD\n");
    for (var seg : segments) {
      sb.append("#EXTINF:").append(seg.duration()).append(",\n").append(seg.uri()).append("\n");
    }
    if (vod) sb.append("#EXT-X-ENDLIST\n");
    return sb.toString();
  }
}
