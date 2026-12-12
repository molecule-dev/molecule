package dev.molecule;

import static dev.molecule.Broker.*;

import dev.molecule.Images.*;
import java.util.*;

public final class BrokerTransform implements Images.Provider {
  private final Broker broker;

  public BrokerTransform(Broker broker) {
    this.broker = broker;
  }

  public record Result(
      String data, String mimeType, int width, int height, String format, int bytes) {}

  public Result transform(byte[] input, List<Map<String, Object>> ops) {
    int bytes = limit("image", "maxImageBytes"), max = limit("image", "maxOps");
    if (input.length == 0) throw invalid("The image is empty.");
    if (input.length > bytes)
      throw large("The image is " + input.length + " bytes; the limit is " + bytes + ".");
    if (ops == null || ops.isEmpty())
      throw invalid("\"ops\" must be a non-empty array of pipeline steps.");
    if (ops.size() > max) throw large(ops.size() + " ops is over the limit of " + max + ".");
    return decode(
        broker.post(
            "image",
            "image/transform",
            Map.of("image", Base64.getEncoder().encodeToString(input), "ops", ops),
            30000),
        Result.class);
  }

  private byte[] step(byte[] input, String op, Object options) {
    var fields = new LinkedHashMap<String, Object>();
    fields.put("op", op);
    if (options != null) fields.putAll(Broker.fields(options));
    return Base64.getDecoder().decode(transform(input, List.of(fields)).data());
  }

  public byte[] resize(byte[] input, ResizeOptions options) {
    return step(input, "resize", options);
  }

  public byte[] crop(byte[] input, CropOptions options) {
    return step(input, "crop", options);
  }

  public byte[] optimize(byte[] input, OptimizeOptions options) {
    return step(input, "optimize", options);
  }

  public byte[] rotate(byte[] input, RotateOptions options) {
    return step(input, "rotate", options);
  }

  public byte[] flip(byte[] input) {
    return step(input, "flip", null);
  }

  public byte[] flop(byte[] input) {
    return step(input, "flop", null);
  }

  public byte[] convert(byte[] input, String format, Double quality) {
    return step(
        input,
        "convert",
        quality == null ? Map.of("format", format) : Map.of("format", format, "quality", quality));
  }

  public byte[] thumbnail(byte[] input, Double size) {
    return step(input, "thumbnail", Map.of("size", size));
  }

  public ImageMetadata getMetadata(byte[] input) {
    throw invalid(
        "The hosted image service does not serve metadata-only reads — every transform() response carries the final image's width, height, format and bytes.");
  }
}
