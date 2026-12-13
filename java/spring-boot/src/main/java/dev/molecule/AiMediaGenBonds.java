package dev.molecule;

import com.fasterxml.jackson.databind.JsonNode;
import java.io.IOException;
import java.net.URI;
import java.util.*;

/**
 * AI image and video generation bonds: openai, stability, minimax, vllm-omni (image); kandinsky,
 * ltx, minimax (video).
 */
public final class AiMediaGenBonds {
  private AiMediaGenBonds() {}

  // ---- Image generation constants & HTTP clients ----
  public static final String MINIMAX_IMAGE_BASE_URL = "https://api.minimax.io";
  public static final String MINIMAX_IMAGE_DEFAULT_MODEL = "MiniMax-H3-Image";
  public static final int MINIMAX_IMAGE_MAX_REFERENCE_IMAGES = 16;

  public static final String VLLM_MINIMAX_H3_MODEL = "MiniMaxAI/MiniMax-H3-Image";
  public static final String VLLM_QWEN_IMAGE_2_1_MODEL = "Qwen/Qwen-Image-2.1";

  public static JsonNode generateOpenAiImage(
      String baseUrl, String apiKey, String model, String prompt, String size) throws IOException {
    String base = baseUrl == null || baseUrl.isBlank() ? "https://api.openai.com" : baseUrl;
    return AiAgentsAndEmbeddingBonds.postJson(
        URI.create(base + "/v1/images/generations"),
        Map.of("Authorization", "Bearer " + apiKey),
        Map.of(
            "model", Objects.requireNonNullElse(model, "gpt-image-1"),
            "prompt", prompt,
            "size", Objects.requireNonNullElse(size, "1024x1024")));
  }

  public static JsonNode generateStabilityImage(
      String baseUrl, String apiKey, String prompt, String aspectRatio) throws IOException {
    String base = baseUrl == null || baseUrl.isBlank() ? "https://api.stability.ai" : baseUrl;
    return AiAgentsAndEmbeddingBonds.postJson(
        URI.create(base + "/v2beta/stable-image/generate/core"),
        Map.of("Authorization", "Bearer " + apiKey, "Accept", "application/json"),
        Map.of("prompt", prompt, "aspect_ratio", Objects.requireNonNullElse(aspectRatio, "1:1")));
  }

  public static JsonNode generateMinimaxImage(
      String baseUrl, String apiKey, String model, String prompt) throws IOException {
    String base = baseUrl == null || baseUrl.isBlank() ? MINIMAX_IMAGE_BASE_URL : baseUrl;
    return AiAgentsAndEmbeddingBonds.postJson(
        URI.create(base + "/v1/image_generation"),
        Map.of("Authorization", "Bearer " + apiKey),
        Map.of(
            "model",
            Objects.requireNonNullElse(model, MINIMAX_IMAGE_DEFAULT_MODEL),
            "prompt",
            prompt));
  }

  public static JsonNode generateVllmOmniImage(
      String baseUrl, String apiKey, String model, String prompt, String size) throws IOException {
    var headers =
        apiKey != null && !apiKey.isBlank()
            ? Map.of("Authorization", "Bearer " + apiKey)
            : Map.<String, String>of();
    return AiAgentsAndEmbeddingBonds.postJson(
        URI.create(baseUrl + "/v1/images/generations"),
        headers,
        Map.of(
            "model", Objects.requireNonNullElse(model, VLLM_QWEN_IMAGE_2_1_MODEL),
            "prompt", prompt,
            "size", Objects.requireNonNullElse(size, "1024x1024")));
  }

  // ---- Video generation constants, math & HTTP clients ----
  public static final String KANDINSKY_6_DEFAULT_SIZE = "864x480";
  public static final int KANDINSKY_6_FPS = 24;
  public static final int KANDINSKY_6_DIMENSION_MULTIPLE = 16;

  public static final String LTX_DEFAULT_BASE_URL = "https://api.ltx.io";
  public static final String LTX_DEFAULT_MODEL = "ltx-2-5-fast";
  public static final String LTX_DEFAULT_RESOLUTION = "1280x720";
  public static final List<String> LTX_CAMERA_MOTIONS =
      List.of(
          "dolly_in",
          "dolly_out",
          "dolly_left",
          "dolly_right",
          "jib_up",
          "jib_down",
          "static",
          "focus_shift");

  public static final String MINIMAX_VIDEO_BASE_URL = "https://api.minimax.io";
  public static final String MINIMAX_VIDEO_DEFAULT_MODEL = "MiniMax-H3";
  public static final int MINIMAX_VIDEO_DEFAULT_DURATION_SECONDS = 5;
  public static final String MINIMAX_VIDEO_DEFAULT_RATIO = "16:9";

  public static int kandinskyDimension(int value) {
    return Math.max(
        KANDINSKY_6_DIMENSION_MULTIPLE,
        Math.round((float) value / KANDINSKY_6_DIMENSION_MULTIPLE)
            * KANDINSKY_6_DIMENSION_MULTIPLE);
  }

  public static int framesForDuration(int durationSeconds) {
    return Math.max(1, durationSeconds) * KANDINSKY_6_FPS + 1;
  }

  public static JsonNode generateKandinskyVideo(
      String baseUrl, String apiKey, String prompt, int durationSeconds) throws IOException {
    var headers =
        apiKey != null && !apiKey.isBlank()
            ? Map.of("Authorization", "Bearer " + apiKey)
            : Map.<String, String>of();
    return AiAgentsAndEmbeddingBonds.postJson(
        URI.create(baseUrl + "/v1/videos/generations"),
        headers,
        Map.of(
            "prompt", prompt,
            "size", KANDINSKY_6_DEFAULT_SIZE,
            "num_frames", framesForDuration(durationSeconds)));
  }

  public static JsonNode generateLtxVideo(
      String baseUrl, String apiKey, String model, String prompt, String cameraMotion)
      throws IOException {
    String base = baseUrl == null || baseUrl.isBlank() ? LTX_DEFAULT_BASE_URL : baseUrl;
    var body = new LinkedHashMap<String, Object>();
    body.put("model", Objects.requireNonNullElse(model, LTX_DEFAULT_MODEL));
    body.put("prompt", prompt);
    body.put("resolution", LTX_DEFAULT_RESOLUTION);
    if (cameraMotion != null) {
      if (!LTX_CAMERA_MOTIONS.contains(cameraMotion))
        throw new IllegalArgumentException("Unsupported LTX camera motion: " + cameraMotion);
      body.put("camera_motion", cameraMotion);
    }
    return AiAgentsAndEmbeddingBonds.postJson(
        URI.create(base + "/v1/text-to-video"), Map.of("Authorization", "Bearer " + apiKey), body);
  }

  public static JsonNode generateMinimaxVideo(
      String baseUrl, String apiKey, String model, String prompt, Integer durationSec)
      throws IOException {
    String base = baseUrl == null || baseUrl.isBlank() ? MINIMAX_VIDEO_BASE_URL : baseUrl;
    return AiAgentsAndEmbeddingBonds.postJson(
        URI.create(base + "/v1/video_generation"),
        Map.of("Authorization", "Bearer " + apiKey),
        Map.of(
            "model",
            Objects.requireNonNullElse(model, MINIMAX_VIDEO_DEFAULT_MODEL),
            "prompt",
            prompt,
            "duration",
            durationSec != null ? durationSec : MINIMAX_VIDEO_DEFAULT_DURATION_SECONDS,
            "aspect_ratio",
            MINIMAX_VIDEO_DEFAULT_RATIO));
  }
}
