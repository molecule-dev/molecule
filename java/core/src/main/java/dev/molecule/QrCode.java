package dev.molecule;

import com.google.zxing.*;
import com.google.zxing.qrcode.QRCodeWriter;
import com.google.zxing.qrcode.decoder.ErrorCorrectionLevel;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.util.*;

public final class QrCode {
  public enum Format {
    svg,
    png,
    dataUrl
  }

  public record Options(
      Format format, int size, String errorCorrection, int margin, String fgColor, String bgColor) {
    public Options() {
      this(Format.svg, 200, "M", 2, "#000", "#fff");
    }
  }

  public record Matrix(int margin, com.google.zxing.common.BitMatrix bits) {
    public int moduleCount() {
      return bits.getWidth();
    }

    public boolean isDark(int row, int column) {
      return bits.get(column, row);
    }
  }

  public record Response(int status, Map<String, String> headers, byte[] body) {}

  public Matrix buildMatrix(String value, String ec, int margin) {
    if (value == null || value.isEmpty())
      throw new IllegalArgumentException("value must be a non-empty string");
    if (margin < 0)
      throw new IllegalArgumentException("margin must be a non-negative finite number");
    try {
      return new Matrix(
          margin,
          new QRCodeWriter()
              .encode(
                  value,
                  BarcodeFormat.QR_CODE,
                  0,
                  0,
                  Map.of(
                      EncodeHintType.MARGIN,
                      0,
                      EncodeHintType.ERROR_CORRECTION,
                      ErrorCorrectionLevel.valueOf(ec),
                      EncodeHintType.CHARACTER_SET,
                      "UTF-8")));
    } catch (WriterException ex) {
      throw new IllegalArgumentException(ex);
    }
  }

  public String buildSvgPath(Matrix matrix) {
    var result = new StringBuilder();
    int n = matrix.moduleCount(), margin = matrix.margin();
    for (int y = 0; y < n; y++) {
      for (int x = 0; x < n; ) {
        if (!matrix.isDark(y, x)) {
          x++;
          continue;
        }
        int begin = x;
        while (x < n && matrix.isDark(y, x)) x++;
        result
            .append("M")
            .append(begin + margin)
            .append(" ")
            .append(y + margin)
            .append("h")
            .append(x - begin)
            .append("v1h-")
            .append(x - begin)
            .append("z");
      }
    }
    return result.toString();
  }

  private static String escape(String text) {
    return text.replace("&", "&amp;")
        .replace("\"", "&quot;")
        .replace("<", "&lt;")
        .replace(">", "&gt;");
  }

  public String renderSvg(Matrix m, int size, String fg, String bg) {
    int total = Math.addExact(m.moduleCount(), Math.multiplyExact(m.margin(), 2));
    return "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\""
        + size
        + "\" height=\""
        + size
        + "\" viewBox=\"0 0 "
        + total
        + " "
        + total
        + "\" shape-rendering=\"crispEdges\"><rect x=\"0\" y=\"0\" width=\""
        + total
        + "\" height=\""
        + total
        + "\" fill=\""
        + escape(bg)
        + "\"/><path d=\""
        + buildSvgPath(m)
        + "\" fill=\""
        + escape(fg)
        + "\"/></svg>";
  }

  public static int parseColor(String text) {
    var color = text.strip();
    if (!color.matches("#?(?:[a-fA-F0-9]{3}|[a-fA-F0-9]{6})"))
      throw new IllegalArgumentException(
          "Unsupported color: " + text + ". Use 3- or 6-digit hex (e.g. \"#000\" or \"#ff0000\").");
    color = color.replace("#", "");
    if (color.length() == 3) color = color.replaceAll("(.)", "$1$1");
    return Integer.parseInt(color, 16);
  }

  public byte[] renderPng(Matrix m, int size, String fg, String bg) throws IOException {
    if (size <= 0) throw new IllegalArgumentException("size must be a positive finite number");
    int total = Math.addExact(m.moduleCount(), Math.multiplyExact(m.margin(), 2));
    int scale = Math.max(1, size / total),
        width = Math.max(size, total),
        offset = (width - scale * total) / 2 + m.margin() * scale;
    if (width > 4096) throw new IllegalArgumentException("PNG dimensions exceed 4096 pixels");
    int dark = parseColor(fg), light = parseColor(bg);
    var image =
        new java.awt.image.BufferedImage(width, width, java.awt.image.BufferedImage.TYPE_INT_RGB);
    for (int y = 0; y < width; y++)
      for (int x = 0; x < width; x++) {
        int row = Math.floorDiv(y - offset, scale), col = Math.floorDiv(x - offset, scale);
        image.setRGB(
            x,
            y,
            row >= 0
                    && col >= 0
                    && row < m.moduleCount()
                    && col < m.moduleCount()
                    && m.isDark(row, col)
                ? dark
                : light);
      }
    var buffer = new ByteArrayOutputStream();
    if (!javax.imageio.ImageIO.write(image, "png", buffer))
      throw new IOException("Missing PNG encoder");
    return buffer.toByteArray();
  }

  public byte[] generateQrCode(String value, Options options) throws IOException {
    var matrix = buildMatrix(value, options.errorCorrection(), options.margin());
    if (options.format() == Format.png)
      return renderPng(matrix, options.size(), options.fgColor(), options.bgColor());
    byte[] svg =
        renderSvg(matrix, options.size(), options.fgColor(), options.bgColor())
            .getBytes(StandardCharsets.UTF_8);
    return options.format() == Format.dataUrl
        ? ("data:image/svg+xml;base64," + Base64.getEncoder().encodeToString(svg))
            .getBytes(StandardCharsets.UTF_8)
        : svg;
  }

  private static Response bad(String message) throws IOException {
    return new Response(
        400,
        Map.of("Content-Type", "application/json"),
        new com.fasterxml.jackson.databind.ObjectMapper()
            .writeValueAsBytes(Map.of("error", message)));
  }

  private static String first(Map<String, ?> query, String key, String fallback) {
    Object item = query.get(key);
    if (item instanceof List<?> list && !list.isEmpty()) item = list.getFirst();
    return item instanceof String value ? value : fallback;
  }

  private static double number(String value) {
    try {
      return value.isBlank() ? 0 : Double.parseDouble(value);
    } catch (NumberFormatException e) {
      return Double.NaN;
    }
  }

  public Response handle(String raw, Map<String, ?> query) throws IOException {
    return handle(raw, query, Format.png, 200, 1024, value -> {});
  }

  public Response handle(
      String raw,
      Map<String, ?> query,
      Format defaultFormat,
      int defaultSize,
      int maxSize,
      java.util.function.Consumer<String> validator)
      throws IOException {
    if (raw == null || raw.isEmpty()) return bad("Missing path parameter `:value`.");
    String value;
    try {
      value = java.net.URLDecoder.decode(raw.replace("+", "%2B"), StandardCharsets.UTF_8);
    } catch (IllegalArgumentException ex) {
      value = raw;
    }
    try {
      validator.accept(value);
    } catch (IllegalArgumentException ex) {
      return bad(Objects.requireNonNullElse(ex.getMessage(), "Validation failed"));
    }
    String format = first(query, "format", defaultFormat.name());
    if (!Set.of("png", "svg", "dataUrl").contains(format))
      return bad("format must be one of: svg, png, dataUrl (got \"" + format + "\")");
    double size = number(first(query, "size", "" + defaultSize));
    if (!Double.isFinite(size) || size <= 0) return bad("size must be a positive number");
    if (size > maxSize) return bad("size must be ≤ " + maxSize);
    String ec = first(query, "errorCorrection", "M");
    if (!Set.of("L", "M", "Q", "H").contains(ec))
      return bad("errorCorrection must be one of: L, M, Q, H");
    double margin = number(first(query, "margin", "2"));
    if (!Double.isFinite(margin) || margin < 0) return bad("margin must be a non-negative number");
    if (margin > 2048) return bad("margin must be ≤ 2048");
    var options =
        new Options(
            Format.valueOf(format),
            (int) Math.ceil(size),
            ec,
            (int) margin,
            first(query, "fgColor", "#000"),
            first(query, "bgColor", "#fff"));
    byte[] bytes = generateQrCode(value, options);
    return new Response(
        200,
        switch (options.format()) {
          case svg -> Map.of("Content-Type", "image/svg+xml");
          case dataUrl -> Map.of("Content-Type", "text/plain; charset=utf-8");
          case png -> Map.of("Content-Type", "image/png", "Content-Length", "" + bytes.length);
        },
        bytes);
  }
}
