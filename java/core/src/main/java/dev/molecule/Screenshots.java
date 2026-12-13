package dev.molecule;

public final class Screenshots extends RequiredBond<Screenshots.Capturer> {
  public enum Format {
    png,
    jpeg
  }

  public record Source(String url, String html) {}

  public record Options(
      Integer width,
      Integer height,
      Boolean fullPage,
      Format format,
      Integer quality,
      Double scale,
      Long delayMs) {}

  public interface Capturer {
    byte[] capture(Source source, Options options);
  }

  public Screenshots(BondRegistry registry) {
    super(
        registry,
        "screenshots",
        Capturer.class,
        "Screenshot provider not configured. Call setProvider() first.",
        true);
  }

  public byte[] capture(Source source, Options options) {
    return getProvider().capture(source, options);
  }

  public byte[] capture(Source source) {
    return capture(source, null);
  }
}
