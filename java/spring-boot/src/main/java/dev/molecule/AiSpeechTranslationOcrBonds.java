package dev.molecule;

import com.fasterxml.jackson.databind.JsonNode;
import java.io.IOException;
import java.net.URI;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.*;
import java.util.regex.Pattern;

/**
 * AI speech (OpenAI, ElevenLabs, LLM, Audio8, Confucius4, NeMo, Whistle), translation (Amazon,
 * Bergamot, MADLAD), and OCR (TeleOCR, Tesseract, Textract) bonds.
 */
public final class AiSpeechTranslationOcrBonds {
  public static final int TARGET_SAMPLE_RATE = 16000;
  public static final String DEFAULT_AUDIO8_MODEL = "audio8-asr-infinite";
  public static final int CONFUCIUS4_CLOSE_BAD_SECRET_KEY = 4401;
  public static final String CONFUCIUS4_EOS = "YOUDAO_ONETIME_ASR_STREAM_EOS";
  public static final int NEMO_MAX_DIARIZATION_SPEAKERS = 8;
  public static final int WHISTLE_SAMPLE_RATE = 16000;
  public static final int WHISTLE_MAX_CLIP_SECONDS = 30;
  public static final int BERGAMOT_MAX_MODEL_MAJOR_VERSION = 2;
  public static final String DEFAULT_TELEOCR_MODEL = "StarDoc-AI/TeleOCR";
  public static final int DEFAULT_TELEOCR_MAX_OUTPUT_TOKENS = 4096;

  private AiSpeechTranslationOcrBonds() {}

  // ---- Shared WAV / PCM16 audio helpers ----
  public static boolean isWav(byte[] data) {
    return data != null
        && data.length >= 12
        && data[0] == 'R'
        && data[1] == 'I'
        && data[2] == 'F'
        && data[3] == 'F'
        && data[8] == 'W'
        && data[9] == 'A'
        && data[10] == 'V'
        && data[11] == 'E';
  }

  public static byte[] encodeWav(short[] pcm16, int sampleRate) {
    int dataBytes = pcm16.length * 2;
    var buf = ByteBuffer.allocate(44 + dataBytes).order(ByteOrder.LITTLE_ENDIAN);
    buf.put(new byte[] {'R', 'I', 'F', 'F'});
    buf.putInt(36 + dataBytes);
    buf.put(new byte[] {'W', 'A', 'V', 'E', 'f', 'm', 't', ' '});
    buf.putInt(16);
    buf.putShort((short) 1);
    buf.putShort((short) 1);
    buf.putInt(sampleRate);
    buf.putInt(sampleRate * 2);
    buf.putShort((short) 2);
    buf.putShort((short) 16);
    buf.put(new byte[] {'d', 'a', 't', 'a'});
    buf.putInt(dataBytes);
    for (short s : pcm16) buf.putShort(s);
    return buf.array();
  }

  public static short[] decodeWavPcm16(byte[] wav) {
    if (!isWav(wav) || wav.length < 44) throw new IllegalArgumentException("Invalid WAV");
    var buf = ByteBuffer.wrap(wav, 44, wav.length - 44).order(ByteOrder.LITTLE_ENDIAN);
    short[] out = new short[(wav.length - 44) / 2];
    for (int i = 0; i < out.length; i++) out[i] = buf.getShort();
    return out;
  }

  public static String toWebSocketUrl(String url) {
    if (url.startsWith("https://")) return "wss://" + url.substring("https://".length());
    if (url.startsWith("http://")) return "ws://" + url.substring("http://".length());
    return url;
  }

  // ---- Speech helpers & providers ----
  public static String audioMediaType(String format) {
    return switch (Objects.requireNonNullElse(format, "mp3").toLowerCase(Locale.ROOT)) {
      case "mp3", "mpeg" -> "audio/mpeg";
      case "wav" -> "audio/wav";
      case "ogg", "opus" -> "audio/ogg";
      case "flac" -> "audio/flac";
      case "m4a", "mp4" -> "audio/mp4";
      case "webm" -> "audio/webm";
      default -> "application/octet-stream";
    };
  }

  public record SpeechSegment(int id, double start, double end, String text, String speaker) {}

  public record ParsedTranscript(List<SpeechSegment> segments, String text) {}

  private static final Pattern SPEAKER_LINE =
      Pattern.compile(
          "^\\s*(?:Speaker\\s+(\\d+)|([A-Za-z0-9_ -]+?))\\s*:\\s*(.+)$", Pattern.CASE_INSENSITIVE);

  public static ParsedTranscript parseSpeakerLines(String raw) {
    var segments = new ArrayList<SpeechSegment>();
    var texts = new ArrayList<String>();
    if (raw != null) {
      int idx = 0;
      for (String line : raw.split("\\r?\\n")) {
        String trimmed = line.trim();
        if (trimmed.isEmpty()) continue;
        var m = SPEAKER_LINE.matcher(trimmed);
        if (m.matches()) {
          String speaker =
              m.group(1) != null
                  ? "speaker_" + m.group(1)
                  : m.group(2).trim().toLowerCase(Locale.ROOT).replace(' ', '_');
          String body = m.group(3).trim();
          segments.add(new SpeechSegment(idx++, 0, 0, body, speaker));
          texts.add(body);
        } else {
          segments.add(new SpeechSegment(idx++, 0, 0, trimmed, null));
          texts.add(trimmed);
        }
      }
    }
    return new ParsedTranscript(List.copyOf(segments), String.join("\n", texts));
  }

  public static String toAudio8Language(String bcp47) {
    if (bcp47 == null || bcp47.isBlank()) return "auto";
    return bcp47.split("[-_]", 2)[0].toLowerCase(Locale.ROOT);
  }

  public static String speakerLabel(int index) {
    return "speaker_" + index;
  }

  public static String normalizeKeywords(List<String> keywords) {
    if (keywords == null || keywords.isEmpty()) return "";
    return String.join("\n", keywords.stream().filter(k -> k != null && !k.isBlank()).toList());
  }

  public static JsonNode synthesizeOpenAiSpeech(
      String baseUrl, String apiKey, String model, String voice, String input) throws IOException {
    String base = baseUrl == null || baseUrl.isBlank() ? "https://api.openai.com" : baseUrl;
    return AiAgentsAndEmbeddingBonds.postJson(
        URI.create(base + "/v1/audio/speech"),
        Map.of("Authorization", "Bearer " + apiKey),
        Map.of(
            "model", Objects.requireNonNullElse(model, "tts-1"),
            "voice", Objects.requireNonNullElse(voice, "alloy"),
            "input", input));
  }

  public static JsonNode synthesizeElevenLabsSpeech(
      String baseUrl, String apiKey, String voiceId, String text) throws IOException {
    String base = baseUrl == null || baseUrl.isBlank() ? "https://api.elevenlabs.io" : baseUrl;
    return AiAgentsAndEmbeddingBonds.postJson(
        URI.create(base + "/v1/text-to-speech/" + voiceId),
        Map.of("xi-api-key", apiKey),
        Map.of("text", text, "model_id", "eleven_multilingual_v2"));
  }

  // ---- Translation helpers (Amazon, Bergamot, MADLAD) ----
  public static String resolveAwsRegion(Map<String, String> env) {
    if (env == null) return "us-east-1";
    String r = env.get("AWS_REGION");
    if (r == null || r.isBlank()) r = env.get("AWS_DEFAULT_REGION");
    return (r == null || r.isBlank()) ? "us-east-1" : r;
  }

  public static String toBergamotLanguage(String bcp47) {
    return toAudio8Language(bcp47);
  }

  public static String toMadladLanguage(String bcp47) {
    return toAudio8Language(bcp47);
  }

  public static boolean isTranslatable(String text) {
    return text != null && text.codePoints().anyMatch(Character::isLetter);
  }

  // ---- OCR helpers (TeleOCR, Tesseract, Textract) ----
  public static String convertOtslToHtml(String otsl) {
    if (otsl == null || otsl.isBlank()) return "<table></table>";
    var sb = new StringBuilder("<table>");
    for (String rawRow : otsl.split("<nl>")) {
      if (rawRow.isBlank()) continue;
      sb.append("<tr>");
      String[] cells = rawRow.split("<(?:fcel|ecel|lcel|ucel|xcel)>");
      for (int i = 1; i < cells.length; i++) {
        sb.append("<td>").append(cells[i]).append("</td>");
      }
      sb.append("</tr>");
    }
    sb.append("</table>");
    return sb.toString();
  }

  public static List<String> extractTextractLines(JsonNode response) {
    var lines = new ArrayList<String>();
    for (JsonNode block : response.path("Blocks")) {
      if ("LINE".equals(block.path("BlockType").asText())) {
        lines.add(block.path("Text").asText());
      }
    }
    return lines;
  }

  public static List<String> tesseractArgs(String inputPath, String language, Integer psm) {
    var args = new ArrayList<String>();
    args.add("tesseract");
    args.add(inputPath);
    args.add("stdout");
    if (language != null && !language.isBlank()) {
      args.add("-l");
      args.add(language);
    }
    if (psm != null) {
      args.add("--psm");
      args.add(String.valueOf(psm));
    }
    return args;
  }
}
