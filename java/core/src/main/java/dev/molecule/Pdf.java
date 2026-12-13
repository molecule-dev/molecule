package dev.molecule;

import java.util.*;

/** Application-scoped facade for @molecule/api-pdf. */
public final class Pdf extends RequiredBond<Pdf.Provider> {
  public record Margin(String top, String right, String bottom, String left) {}

  public record PDFOptions(
      String format,
      Boolean landscape,
      Margin margin,
      String headerTemplate,
      String footerTemplate,
      Boolean printBackground,
      String width,
      String height,
      String pageRanges,
      Double scale) {}

  public record WatermarkOptions(Double fontSize, String color, Double rotation, Double opacity) {}

  public record RenderOptions(String format, Double dpi, List<Double> pages, Double quality) {}

  public record PDFMetadata(
      Double pageCount,
      String title,
      String author,
      String subject,
      String creator,
      java.time.Instant creationDate,
      java.time.Instant modificationDate) {}

  public interface Provider {
    byte[] fromHTML(String html, PDFOptions options);

    byte[] fromTemplate(String template, Map<String, Object> data, PDFOptions options);

    byte[] merge(List<byte[]> pdfs);

    byte[] addWatermark(byte[] pdf, String text, WatermarkOptions options);

    Double getPageCount(byte[] pdf);

    default PDFMetadata getMetadata(byte[] pdf) {
      throw new UnsupportedOperationException(
          "The bonded PDF provider does not support metadata extraction.");
    }

    default List<byte[]> toImages(byte[] pdf, RenderOptions options) {
      throw new UnsupportedOperationException(
          "The bonded PDF provider does not support rendering to images.");
    }
  }

  public Pdf(BondRegistry registry) {
    super(
        registry,
        "pdf",
        Provider.class,
        "PDF provider not configured. Call setProvider() first.",
        true);
  }

  public byte[] fromHTML(String html, PDFOptions options) {
    return getProvider().fromHTML(html, options);
  }

  public byte[] fromTemplate(String template, Map<String, Object> data, PDFOptions options) {
    return getProvider().fromTemplate(template, data, options);
  }

  public byte[] merge(List<byte[]> pdfs) {
    return getProvider().merge(pdfs);
  }

  public byte[] addWatermark(byte[] pdf, String text, WatermarkOptions options) {
    return getProvider().addWatermark(pdf, text, options);
  }

  public Double getPageCount(byte[] pdf) {
    return getProvider().getPageCount(pdf);
  }

  public PDFMetadata getMetadata(byte[] pdf) {
    return getProvider().getMetadata(pdf);
  }

  public List<byte[]> toImages(byte[] pdf, RenderOptions options) {
    return getProvider().toImages(pdf, options);
  }
}
