package dev.molecule;

import com.fasterxml.jackson.databind.ObjectMapper;
import java.awt.*;
import java.awt.image.BufferedImage;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.*;
import java.util.List;
import java.util.zip.CRC32;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;
import javax.imageio.ImageIO;
import org.apache.pdfbox.pdmodel.PDDocument;
import org.apache.pdfbox.pdmodel.PDPage;
import org.apache.pdfbox.pdmodel.PDPageContentStream;
import org.apache.pdfbox.pdmodel.common.PDRectangle;
import org.apache.pdfbox.pdmodel.font.PDType1Font;
import org.apache.pdfbox.pdmodel.font.Standard14Fonts;

/**
 * Document, presentation, canvas, and wallet pass utilities (export-pptx, wallet-pass,
 * canvas-render).
 */
public final class DocumentAndPassUtilities {
  private static final ObjectMapper JSON = new ObjectMapper();

  private DocumentAndPassUtilities() {}

  // ---- @molecule/api-export-pptx ----
  public static final class ExportPptx {
    public static final String PPTX_CONTENT_TYPE =
        "application/vnd.openxmlformats-officedocument.presentationml.presentation";

    public record Slide(String title, String body) {}

    public static String sanitizeFilename(String name) {
      if (name == null || name.isBlank()) return "presentation.pptx";
      String cleaned = name.replaceAll("[/\\\\:*?\"<>|]", " ").replaceAll("\\s+", " ").trim();
      return cleaned.isEmpty() ? "presentation.pptx" : cleaned;
    }

    public static String sniffImageMime(byte[] bytes) {
      if (bytes == null || bytes.length < 4) return null;
      if (bytes.length >= 8
          && (bytes[0] & 0xff) == 0x89
          && bytes[1] == 0x50
          && bytes[2] == 0x4E
          && bytes[3] == 0x47) return "image/png";
      if ((bytes[0] & 0xff) == 0xFF && (bytes[1] & 0xff) == 0xD8 && (bytes[2] & 0xff) == 0xFF)
        return "image/jpeg";
      if (bytes[0] == 'G' && bytes[1] == 'I' && bytes[2] == 'F' && bytes[3] == '8')
        return "image/gif";
      if (bytes.length >= 12
          && bytes[0] == 'R'
          && bytes[1] == 'I'
          && bytes[2] == 'F'
          && bytes[3] == 'F'
          && bytes[8] == 'W'
          && bytes[9] == 'E'
          && bytes[10] == 'B'
          && bytes[11] == 'P') return "image/webp";
      String head =
          new String(bytes, 0, Math.min(bytes.length, 64), StandardCharsets.UTF_8)
              .trim()
              .toLowerCase(Locale.ROOT);
      if (head.startsWith("<svg") || head.startsWith("<?xml")) return "image/svg+xml";
      return null;
    }

    public static void assertSafeImageFormat(byte[] bytes) {
      String mime = sniffImageMime(bytes);
      if (mime == null || "image/svg+xml".equals(mime)) {
        throw new IllegalArgumentException("Blocked or unsupported PPTX image format: " + mime);
      }
    }

    public static byte[] exportPptx(String title, List<Slide> slides) throws IOException {
      var entries = new LinkedHashMap<String, byte[]>();
      var slideRels = new StringBuilder();
      var slideIdList = new StringBuilder();
      var contentTypes = new StringBuilder();
      contentTypes.append(
          "<?xml version=\"1.0\" encoding=\"UTF-8\"?><Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\">"
              + "<Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/>"
              + "<Default Extension=\"xml\" ContentType=\"application/xml\"/>"
              + "<Override PartName=\"/ppt/presentation.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml\"/>");
      int idx = 1;
      for (var slide :
          slides == null || slides.isEmpty() ? List.of(new Slide(title, "")) : slides) {
        String path = "ppt/slides/slide" + idx + ".xml";
        contentTypes.append(
            "<Override PartName=\"/"
                + path
                + "\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.slide+xml\"/>");
        slideRels.append(
            "<Relationship Id=\"rId"
                + idx
                + "\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide\" Target=\"slides/slide"
                + idx
                + ".xml\"/>");
        slideIdList.append("<p:sldId id=\"" + (255 + idx) + "\" r:id=\"rId" + idx + "\"/>");
        String xml =
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?><p:sld xmlns:p=\"http://schemas.openxmlformats.org/presentationml/2006/main\" xmlns:a=\"http://schemas.openxmlformats.org/drawingml/2006/main\"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>"
                + escapeXml(slide.title())
                + "</a:t></a:r></a:p><a:p><a:r><a:t>"
                + escapeXml(slide.body())
                + "</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>";
        entries.put(path, xml.getBytes(StandardCharsets.UTF_8));
        idx++;
      }
      contentTypes.append("</Types>");
      entries.put("[Content_Types].xml", contentTypes.toString().getBytes(StandardCharsets.UTF_8));
      entries.put(
          "_rels/.rels",
          ("<?xml version=\"1.0\" encoding=\"UTF-8\"?><Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">"
                  + "<Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" Target=\"ppt/presentation.xml\"/></Relationships>")
              .getBytes(StandardCharsets.UTF_8));
      entries.put(
          "ppt/presentation.xml",
          ("<?xml version=\"1.0\" encoding=\"UTF-8\"?><p:presentation xmlns:p=\"http://schemas.openxmlformats.org/presentationml/2006/main\" xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\"><p:sldIdLst>"
                  + slideIdList
                  + "</p:sldIdLst></p:presentation>")
              .getBytes(StandardCharsets.UTF_8));
      entries.put(
          "ppt/_rels/presentation.xml.rels",
          ("<?xml version=\"1.0\" encoding=\"UTF-8\"?><Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">"
                  + slideRels
                  + "</Relationships>")
              .getBytes(StandardCharsets.UTF_8));
      return WalletPass.buildZipBuffer(entries);
    }

    private static String escapeXml(String s) {
      if (s == null) return "";
      return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;");
    }
  }

  // ---- @molecule/api-wallet-pass ----
  public static final class WalletPass {
    public static final String PKPASS_CONTENT_TYPE = "application/vnd.apple.pkpass";

    public static long crc32(byte[] data) {
      var crc = new CRC32();
      crc.update(data);
      return crc.getValue();
    }

    public static String sha1Hex(byte[] data) {
      try {
        return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-1").digest(data));
      } catch (Exception e) {
        throw new IllegalStateException(e);
      }
    }

    public static byte[] buildZipBuffer(Map<String, byte[]> files) throws IOException {
      var baos = new ByteArrayOutputStream();
      try (var zos = new ZipOutputStream(baos)) {
        for (var entry : files.entrySet()) {
          zos.putNextEntry(new ZipEntry(entry.getKey()));
          zos.write(entry.getValue());
          zos.closeEntry();
        }
      }
      return baos.toByteArray();
    }

    public static byte[] createApplePass(Map<String, Object> passJson, Map<String, byte[]> assets)
        throws IOException {
      var files = new LinkedHashMap<String, byte[]>();
      byte[] passBytes = JSON.writeValueAsBytes(passJson);
      files.put("pass.json", passBytes);
      if (assets != null) files.putAll(assets);
      var manifest = new LinkedHashMap<String, String>();
      for (var e : files.entrySet()) manifest.put(e.getKey(), sha1Hex(e.getValue()));
      files.put("manifest.json", JSON.writeValueAsBytes(manifest));
      return buildZipBuffer(files);
    }

    public static String createGoogleWalletJwt(
        String issuerEmail, Map<String, Object> payload, String privateKeyPem) {
      var claims = new LinkedHashMap<String, Object>();
      claims.put("iss", issuerEmail);
      claims.put("aud", "google");
      claims.put("typ", "savetowallet");
      claims.put("payload", payload);
      return new JsonWebToken().sign(claims, new Jwt.SignOptions("RS256", "1h"), privateKeyPem);
    }
  }

  // ---- @molecule/api-canvas-render ----
  public static final class CanvasRender {
    public static final String PNG_CONTENT_TYPE = "image/png";
    public static final String SVG_CONTENT_TYPE = "image/svg+xml";
    public static final String PDF_CONTENT_TYPE = "application/pdf";

    public record Element(
        String type, double x, double y, double width, double height, String fill, String text) {}

    public record Document(int width, int height, String background, List<Element> elements) {}

    public static String renderSvg(Document doc) {
      var sb = new StringBuilder();
      sb.append("<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"")
          .append(doc.width())
          .append("\" height=\"")
          .append(doc.height())
          .append("\">");
      if (doc.background() != null) {
        sb.append("<rect width=\"100%\" height=\"100%\" fill=\"")
            .append(doc.background())
            .append("\"/>");
      }
      for (var el : doc.elements() == null ? List.<Element>of() : doc.elements()) {
        if ("rect".equals(el.type())) {
          sb.append("<rect x=\"")
              .append(el.x())
              .append("\" y=\"")
              .append(el.y())
              .append("\" width=\"")
              .append(el.width())
              .append("\" height=\"")
              .append(el.height())
              .append("\" fill=\"")
              .append(Objects.requireNonNullElse(el.fill(), "#000000"))
              .append("\"/>");
        } else if ("text".equals(el.type())) {
          sb.append("<text x=\"")
              .append(el.x())
              .append("\" y=\"")
              .append(el.y())
              .append("\" fill=\"")
              .append(Objects.requireNonNullElse(el.fill(), "#000000"))
              .append("\">")
              .append(Objects.requireNonNullElse(el.text(), ""))
              .append("</text>");
        }
      }
      sb.append("</svg>");
      return sb.toString();
    }

    public static byte[] renderPng(Document doc) throws IOException {
      var img =
          new BufferedImage(
              Math.max(1, doc.width()), Math.max(1, doc.height()), BufferedImage.TYPE_INT_ARGB);
      Graphics2D g = img.createGraphics();
      try {
        if (doc.background() != null) {
          var bg = MediaRenderUtilities.ImageCompositor.parseCssColor(doc.background());
          g.setColor(new Color(bg.r(), bg.g(), bg.b(), bg.a()));
          g.fillRect(0, 0, doc.width(), doc.height());
        }
        for (var el : doc.elements() == null ? List.<Element>of() : doc.elements()) {
          var c =
              MediaRenderUtilities.ImageCompositor.parseCssColor(
                  Objects.requireNonNullElse(el.fill(), "#000000"));
          g.setColor(new Color(c.r(), c.g(), c.b(), c.a()));
          if ("rect".equals(el.type())) {
            g.fillRect((int) el.x(), (int) el.y(), (int) el.width(), (int) el.height());
          } else if ("text".equals(el.type()) && el.text() != null) {
            g.drawString(el.text(), (float) el.x(), (float) el.y());
          }
        }
      } finally {
        g.dispose();
      }
      var baos = new ByteArrayOutputStream();
      ImageIO.write(img, "png", baos);
      return baos.toByteArray();
    }

    public static byte[] renderPdf(Document doc) throws IOException {
      try (var pdf = new PDDocument()) {
        var page = new PDPage(new PDRectangle(doc.width(), doc.height()));
        pdf.addPage(page);
        try (var cs = new PDPageContentStream(pdf, page)) {
          for (var el : doc.elements() == null ? List.<Element>of() : doc.elements()) {
            if ("text".equals(el.type()) && el.text() != null) {
              cs.beginText();
              cs.setFont(new PDType1Font(Standard14Fonts.FontName.HELVETICA), 12);
              cs.newLineAtOffset((float) el.x(), (float) (doc.height() - el.y()));
              cs.showText(el.text());
              cs.endText();
            }
          }
        }
        var baos = new ByteArrayOutputStream();
        pdf.save(baos);
        return baos.toByteArray();
      }
    }
  }
}
