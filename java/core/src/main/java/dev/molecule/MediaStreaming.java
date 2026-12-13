package dev.molecule;

import java.util.*;

/** Application-scoped facade for @molecule/api-media-streaming. */
public final class MediaStreaming extends RequiredBond<MediaStreaming.Provider> {
  public record StreamSegment(Double index, Double duration, String uri) {}

  public record StreamOptions(Double segmentDuration, String protocol, String outputPath) {}

  public record StreamManifest(
      String id,
      String protocol,
      String manifestUri,
      Double duration,
      List<StreamSegment> segments) {}

  public record TranscodeProfile(
      String name,
      Double width,
      Double height,
      Double videoBitrate,
      Double audioBitrate,
      String codec) {}

  public record TranscodeVariant(
      String profile, String uri, Double width, Double height, Double bitrate) {}

  public record TranscodeResult(
      String id, String masterManifestUri, List<TranscodeVariant> variants) {}

  public record StreamingConfig(Double segmentDuration, String protocol, String outputBasePath) {}

  public interface Provider {
    StreamManifest createStream(Object input, StreamOptions options);

    TranscodeResult transcode(Object input, List<TranscodeProfile> profiles);

    String generateManifest(List<StreamSegment> segments, StreamOptions options);

    byte[] getSegment(String streamId, Double segmentIndex);
  }

  public MediaStreaming(BondRegistry registry) {
    super(
        registry,
        "media-streaming",
        Provider.class,
        "Media streaming provider not configured. Bond one first using bond('media-streaming', provider).",
        true);
  }

  public StreamManifest createStream(Object input, StreamOptions options) {
    return getProvider().createStream(input, options);
  }

  public TranscodeResult transcode(Object input, List<TranscodeProfile> profiles) {
    return getProvider().transcode(input, profiles);
  }

  public String generateManifest(List<StreamSegment> segments, StreamOptions options) {
    return getProvider().generateManifest(segments, options);
  }

  public byte[] getSegment(String streamId, Double segmentIndex) {
    return getProvider().getSegment(streamId, segmentIndex);
  }
}
