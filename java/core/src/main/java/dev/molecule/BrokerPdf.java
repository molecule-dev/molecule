package dev.molecule;

import static dev.molecule.Broker.*;

import dev.molecule.Pdf.*;
import java.io.*;
import java.time.Instant;
import java.util.*;

public final class BrokerPdf implements Pdf.Provider {
  public record Result(String data, String mimeType, int pageCount, int bytes) {}

  private final Broker broker;

  public BrokerPdf(Broker broker) {
    this.broker = broker;
  }

  private Result call(String path, Map<String, Object> payload) {
    return decode(broker.post("pdf", "pdf/" + path, payload, 60000), Result.class);
  }

  private static int max(String field) {
    return limit("pdf", field);
  }

  public Result render(String html, PDFOptions options) {
    if (html == null || html.isEmpty()) throw invalid("\"html\" must be non-empty text.");
    int max = max("maxHtmlChars");
    if (html.length() > max)
      throw large("The HTML is " + html.length() + " characters; the limit is " + max + ".");
    return call(
        "from-html",
        options == null ? Map.of("html", html) : Map.of("html", html, "options", options));
  }

  public byte[] fromHTML(String html, PDFOptions options) {
    return Base64.getDecoder().decode(render(html, options).data());
  }

  public byte[] fromTemplate(String template, Map<String, Object> data, PDFOptions options) {
    throw invalid(
        "The hosted PDF service does not serve template interpolation — build the HTML yourself (HTML-escape every interpolated value) and call fromHTML.");
  }

  public byte[] merge(List<byte[]> pdfs) {
    if (pdfs == null || pdfs.isEmpty())
      throw invalid("\"pdfs\" must be a non-empty array of PDF buffers.");
    int count = max("maxMergeInputs"),
        bytes = max("maxDocumentBytes"),
        limit = max("maxMergeTotalBytes");
    if (pdfs.size() > count)
      throw large(pdfs.size() + " documents is over the limit of " + count + ".");
    long total = 0;
    for (var pdf : pdfs) {
      if (pdf == null || pdf.length == 0)
        throw invalid("Every entry of \"pdfs\" must be non-empty PDF bytes.");
      if (pdf.length > bytes)
        throw large(
            "A document is " + pdf.length + " bytes; the per-document limit is " + bytes + ".");
      total += pdf.length;
    }
    if (total > limit)
      throw large("The merge totals " + total + " bytes; the limit is " + limit + ".");
    return Base64.getDecoder()
        .decode(
            call(
                    "merge",
                    Map.of("pdfs", pdfs.stream().map(Base64.getEncoder()::encodeToString).toList()))
                .data());
  }

  public byte[] addWatermark(byte[] pdf, String text, WatermarkOptions options) {
    int bytes = max("maxDocumentBytes"), length = max("maxWatermarkTextChars");
    if (pdf == null || pdf.length == 0) throw invalid("\"pdf\" must be non-empty PDF bytes.");
    if (pdf.length > bytes)
      throw large("The document is " + pdf.length + " bytes; the limit is " + bytes + ".");
    if (text == null || text.isBlank() || text.length() > length)
      throw invalid("\"text\" must be 1-" + length + " characters.");
    var body = new LinkedHashMap<String, Object>();
    body.put("pdf", Base64.getEncoder().encodeToString(pdf));
    body.put("text", text);
    if (options != null) body.put("options", options);
    return Base64.getDecoder().decode(call("watermark", body).data());
  }

  private static Instant instant(Calendar value) {
    return value == null ? null : value.toInstant();
  }

  public Double getPageCount(byte[] pdf) {
    return getMetadata(pdf).pageCount();
  }

  public PDFMetadata getMetadata(byte[] pdf) {
    try (var doc = org.apache.pdfbox.Loader.loadPDF(pdf)) {
      var info = doc.getDocumentInformation();
      return new PDFMetadata(
          (double) doc.getNumberOfPages(),
          info.getTitle(),
          info.getAuthor(),
          info.getSubject(),
          info.getCreator(),
          instant(info.getCreationDate()),
          instant(info.getModificationDate()));
    } catch (IOException e) {
      throw new UncheckedIOException(e);
    }
  }
}
