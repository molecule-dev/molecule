package dev.molecule;

import java.util.*;

/** Application-scoped facade for @molecule/api-image. */
public final class Images extends RequiredBond<Images.Provider> {
  public record ResizeOptions(
      Double width, Double height, String fit, String background, Boolean withoutEnlargement) {}

  public record CropOptions(Double left, Double top, Double width, Double height) {}

  public record OptimizeOptions(
      String format, Double quality, Boolean stripMetadata, Boolean progressive) {}

  public record RotateOptions(Double angle, String background) {}

  public record ImageMetadata(
      Double width,
      Double height,
      String format,
      Double size,
      Boolean hasAlpha,
      Double channels,
      Double density,
      Double orientation) {}

  public interface Provider {
    byte[] resize(byte[] input, ResizeOptions options);

    byte[] crop(byte[] input, CropOptions options);

    byte[] convert(byte[] input, String format, Double quality);

    byte[] thumbnail(byte[] input, Double size);

    byte[] optimize(byte[] input, OptimizeOptions options);

    ImageMetadata getMetadata(byte[] input);

    default byte[] rotate(byte[] input, RotateOptions options) {
      throw new UnsupportedOperationException(
          "The bonded image provider does not support rotation.");
    }

    default byte[] flip(byte[] input) {
      throw new UnsupportedOperationException("The bonded image provider does not support flip.");
    }

    default byte[] flop(byte[] input) {
      throw new UnsupportedOperationException("The bonded image provider does not support flop.");
    }
  }

  public Images(BondRegistry registry) {
    super(
        registry,
        "image",
        Provider.class,
        "Image provider not configured. Call setProvider() first.",
        true);
  }

  public byte[] resize(byte[] input, ResizeOptions options) {
    return getProvider().resize(input, options);
  }

  public byte[] crop(byte[] input, CropOptions options) {
    return getProvider().crop(input, options);
  }

  public byte[] convert(byte[] input, String format, Double quality) {
    return getProvider().convert(input, format, quality);
  }

  public byte[] thumbnail(byte[] input, Double size) {
    return getProvider().thumbnail(input, size);
  }

  public byte[] optimize(byte[] input, OptimizeOptions options) {
    return getProvider().optimize(input, options);
  }

  public ImageMetadata getMetadata(byte[] input) {
    return getProvider().getMetadata(input);
  }

  public byte[] rotate(byte[] input, RotateOptions options) {
    return getProvider().rotate(input, options);
  }

  public byte[] flip(byte[] input) {
    return getProvider().flip(input);
  }

  public byte[] flop(byte[] input) {
    return getProvider().flop(input);
  }
}
