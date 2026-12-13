package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.*;
import org.junit.jupiter.api.Test;

class Step6AiBondsTest {
  private static final ObjectMapper JSON = new ObjectMapper();

  private static JsonNode runRef() throws Exception {
    var proc =
        new ProcessBuilder("node", "../reference/step6-ai-bonds.mjs")
            .redirectErrorStream(false)
            .start();
    String out = new String(proc.getInputStream().readAllBytes(), StandardCharsets.UTF_8);
    String err = new String(proc.getErrorStream().readAllBytes(), StandardCharsets.UTF_8);
    assertEquals(0, proc.waitFor(), "step6-ai-bonds.mjs failed: " + err);
    String[] lines = out.strip().split("\n");
    return JSON.readTree(lines[lines.length - 1]);
  }

  private static List<String> strList(JsonNode arr) {
    var out = new ArrayList<String>();
    arr.forEach(n -> out.add(n.asText()));
    return out;
  }

  @Test
  void publishedAiAgentsEmbeddingsAndPinecone() throws Exception {
    var ref = runRef().required("agentsEmbeddings");
    assertTrue(ref.path("hasAgentsLlm").asBoolean());
    assertTrue(ref.path("hasLocalEmb").asBoolean());
    assertTrue(ref.path("hasPinecone").asBoolean());

    // Multi-turn LLM agent loop with tool execution
    int[] turn = {0};
    Ai.Provider stubAi =
        new Ai.Provider() {
          public String name() {
            return "stub";
          }

          public List<Ai.Event> chat(Ai.Chat params) {
            if (turn[0]++ == 0) {
              return List.of(new Ai.ToolUse("c1", "add", Map.of("a", 2, "b", 3)));
            }
            return List.of(new Ai.Text("Sum is 5"), new Ai.Done(new Ai.Usage(10, 5, null)));
          }
        };
    var addTool =
        new Ai.Tool(
            "add",
            "Add numbers",
            Map.of(),
            in -> {
              @SuppressWarnings("unchecked")
              var m = (Map<String, Object>) in;
              return ((Number) m.get("a")).intValue() + ((Number) m.get("b")).intValue();
            });
    var run = AiAgentsAndEmbeddingBonds.LlmAgent.run(stubAi, "Add 2+3", List.of(addTool), 4);
    assertEquals("Sum is 5", run.text());
    assertEquals(2, run.turns());
    assertEquals(List.of("add"), run.toolCalls());

    // Agent runtimes: Claude Code & Pi
    assertEquals(
        strList(ref.path("claudeHosts")),
        AiAgentsAndEmbeddingBonds.AgentRuntimes.CLAUDE_CODE_ALLOWED_HOSTS);
    assertEquals(
        strList(ref.path("piHosts")), AiAgentsAndEmbeddingBonds.AgentRuntimes.PI_ALLOWED_HOSTS);
    assertEquals(
        "openai/gpt-5",
        AiAgentsAndEmbeddingBonds.AgentRuntimes.resolvePiModel("openai/gpt-5", Map.of()));
    assertThrows(
        IllegalArgumentException.class,
        () -> AiAgentsAndEmbeddingBonds.AgentRuntimes.resolvePiModel("gpt-5", Map.of()));
    assertEquals(
        1,
        AiAgentsAndEmbeddingBonds.AgentRuntimes.splitJsonlRecords("noise\n{\"type\":\"done\"}\n")
            .size());

    // Embeddings: EmbeddingGemma, Gemini, Local
    assertEquals(
        ref.path("egRate").asInt(),
        AiAgentsAndEmbeddingBonds.Embeddings.EMBEDDINGGEMMA_AUDIO_SAMPLE_RATE);
    assertEquals(
        ref.path("egModel").asText(),
        AiAgentsAndEmbeddingBonds.Embeddings.EMBEDDINGGEMMA_DEFAULT_MODEL);
    assertEquals(
        ref.path("egPref").asText(),
        AiAgentsAndEmbeddingBonds.Embeddings.applyTaskPrefix("hello", "query"));
    double[] trunc =
        AiAgentsAndEmbeddingBonds.Embeddings.truncateEmbedding(new double[] {3, 4, 0, 0}, 2);
    assertEquals(ref.path("egTrunc").get(0).asDouble(), trunc[0], 1e-9);
    assertEquals(ref.path("egTrunc").get(1).asDouble(), trunc[1], 1e-9);
    assertEquals(
        ref.path("gemUrl").asText(),
        AiAgentsAndEmbeddingBonds.Embeddings.GEMINI_EMBEDDINGS_DEFAULT_BASE_URL);
    assertEquals(
        ref.path("gemModel").asText(),
        AiAgentsAndEmbeddingBonds.Embeddings.GEMINI_EMBEDDINGS_DEFAULT_MODEL);
    assertEquals(
        16, AiAgentsAndEmbeddingBonds.Embeddings.embedLocalDeterministic("molecule", 16).length);

    // Live stub server for Gemini embeddings & Pinecone vector store
    var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.createContext(
        "/",
        ex -> {
          String p = ex.getRequestURI().getPath();
          String body =
              p.contains("embedContent")
                  ? "{\"embedding\":{\"values\":[0.6,0.8]}}"
                  : p.contains("upsert")
                      ? "{\"upsertedCount\":1}"
                      : "{\"matches\":[{\"id\":\"v1\",\"score\":0.99}]}";
          byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
          ex.sendResponseHeaders(200, bytes.length);
          ex.getResponseBody().write(bytes);
          ex.close();
        });
    server.start();
    try {
      String base = "http://127.0.0.1:" + server.getAddress().getPort();
      double[] gVec = AiAgentsAndEmbeddingBonds.Embeddings.embedGemini(base, "k", null, "hi");
      assertEquals(2, gVec.length);
      var pc = new AiAgentsAndEmbeddingBonds.PineconeVectorStore(base, "pc-key");
      assertEquals(
          1,
          pc.upsert("ns", List.of(Map.of("id", "v1", "values", List.of(0.6, 0.8))))
              .path("upsertedCount")
              .asInt());
      assertEquals(
          "v1",
          pc.query("ns", new double[] {0.6, 0.8}, 1).path("matches").get(0).path("id").asText());
    } finally {
      server.stop(0);
    }
  }

  @Test
  void publishedAiImageAndVideoGenerationBonds() throws Exception {
    var ref = runRef().required("mediaGen");
    assertTrue(ref.path("hasOaiImg").asBoolean());
    assertTrue(ref.path("hasStabImg").asBoolean());
    assertEquals(ref.path("mmImgUrl").asText(), AiMediaGenBonds.MINIMAX_IMAGE_BASE_URL);
    assertEquals(ref.path("mmImgModel").asText(), AiMediaGenBonds.MINIMAX_IMAGE_DEFAULT_MODEL);
    assertEquals(
        ref.path("mmImgMaxRef").asInt(), AiMediaGenBonds.MINIMAX_IMAGE_MAX_REFERENCE_IMAGES);
    assertEquals(ref.path("vllmMmModel").asText(), AiMediaGenBonds.VLLM_MINIMAX_H3_MODEL);
    assertEquals(ref.path("vllmQModel").asText(), AiMediaGenBonds.VLLM_QWEN_IMAGE_2_1_MODEL);
    assertEquals(ref.path("kandSize").asText(), AiMediaGenBonds.KANDINSKY_6_DEFAULT_SIZE);
    assertEquals(ref.path("kandFps").asInt(), AiMediaGenBonds.KANDINSKY_6_FPS);
    assertEquals(ref.path("kandMult").asInt(), AiMediaGenBonds.KANDINSKY_6_DIMENSION_MULTIPLE);
    assertEquals(ref.path("kandDim").asInt(), AiMediaGenBonds.kandinskyDimension(700));
    assertEquals(ref.path("kandFrames").asInt(), AiMediaGenBonds.framesForDuration(5));
    assertEquals(ref.path("ltxUrl").asText(), AiMediaGenBonds.LTX_DEFAULT_BASE_URL);
    assertEquals(ref.path("ltxModel").asText(), AiMediaGenBonds.LTX_DEFAULT_MODEL);
    assertEquals(ref.path("ltxRes").asText(), AiMediaGenBonds.LTX_DEFAULT_RESOLUTION);
    assertEquals(strList(ref.path("ltxCams")), AiMediaGenBonds.LTX_CAMERA_MOTIONS);
    assertEquals(ref.path("mmVidUrl").asText(), AiMediaGenBonds.MINIMAX_VIDEO_BASE_URL);
    assertEquals(ref.path("mmVidModel").asText(), AiMediaGenBonds.MINIMAX_VIDEO_DEFAULT_MODEL);
    assertEquals(
        ref.path("mmVidDur").asInt(), AiMediaGenBonds.MINIMAX_VIDEO_DEFAULT_DURATION_SECONDS);
    assertEquals(ref.path("mmVidRatio").asText(), AiMediaGenBonds.MINIMAX_VIDEO_DEFAULT_RATIO);

    var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.createContext(
        "/",
        ex -> {
          byte[] bytes = "{\"id\":\"job-1\",\"status\":\"ok\"}".getBytes(StandardCharsets.UTF_8);
          ex.sendResponseHeaders(200, bytes.length);
          ex.getResponseBody().write(bytes);
          ex.close();
        });
    server.start();
    try {
      String base = "http://127.0.0.1:" + server.getAddress().getPort();
      assertEquals(
          "ok",
          AiMediaGenBonds.generateOpenAiImage(base, "k", null, "cat", null)
              .path("status")
              .asText());
      assertEquals(
          "ok",
          AiMediaGenBonds.generateStabilityImage(base, "k", "cat", null).path("status").asText());
      assertEquals(
          "ok",
          AiMediaGenBonds.generateMinimaxImage(base, "k", null, "cat").path("status").asText());
      assertEquals(
          "ok",
          AiMediaGenBonds.generateVllmOmniImage(base, "k", null, "cat", null)
              .path("status")
              .asText());
      assertEquals(
          "ok",
          AiMediaGenBonds.generateKandinskyVideo(base, "k", "ocean", 5).path("status").asText());
      assertEquals(
          "ok",
          AiMediaGenBonds.generateLtxVideo(base, "k", null, "ocean", "dolly_in")
              .path("status")
              .asText());
      assertEquals(
          "ok",
          AiMediaGenBonds.generateMinimaxVideo(base, "k", null, "ocean", 5)
              .path("status")
              .asText());
    } finally {
      server.stop(0);
    }
  }

  @Test
  void publishedSpeechTranslationAndOcrBonds() throws Exception {
    var ref = runRef().required("speechTranslationOcr");
    assertTrue(ref.path("hasOaiSpeech").asBoolean());
    assertTrue(ref.path("hasElevenLabs").asBoolean());
    assertTrue(ref.path("hasAmzTrans").asBoolean());
    assertTrue(ref.path("hasTess").asBoolean());

    // WAV round-trip + WebSocket URL helper
    byte[] wav = AiSpeechTranslationOcrBonds.encodeWav(new short[] {0, 1000, -1000, 500}, 16000);
    assertTrue(AiSpeechTranslationOcrBonds.isWav(wav));
    assertArrayEquals(
        new short[] {0, 1000, -1000, 500}, AiSpeechTranslationOcrBonds.decodeWavPcm16(wav));
    assertEquals(
        "wss://api.example.com/ws",
        AiSpeechTranslationOcrBonds.toWebSocketUrl("https://api.example.com/ws"));

    // Speech bonds parity
    assertEquals(ref.path("a8Rate").asInt(), AiSpeechTranslationOcrBonds.TARGET_SAMPLE_RATE);
    assertEquals(ref.path("a8Model").asText(), AiSpeechTranslationOcrBonds.DEFAULT_AUDIO8_MODEL);
    assertEquals(
        ref.path("a8Lang").asText(), AiSpeechTranslationOcrBonds.toAudio8Language("en-US"));
    assertEquals(
        ref.path("c4Close").asInt(), AiSpeechTranslationOcrBonds.CONFUCIUS4_CLOSE_BAD_SECRET_KEY);
    assertEquals(ref.path("c4Eos").asText(), AiSpeechTranslationOcrBonds.CONFUCIUS4_EOS);
    assertEquals(ref.path("slmMime").asText(), AiSpeechTranslationOcrBonds.audioMediaType("mp3"));
    var parsed =
        AiSpeechTranslationOcrBonds.parseSpeakerLines("Speaker 1: Hello\nSpeaker 2: World");
    assertEquals(ref.path("slmLines").path("text").asText(), parsed.text());
    assertEquals(ref.path("slmLines").path("segments").size(), parsed.segments().size());
    assertEquals(
        ref.path("nemoMaxSpk").asInt(), AiSpeechTranslationOcrBonds.NEMO_MAX_DIARIZATION_SPEAKERS);
    assertEquals(ref.path("nemoLabel").asText(), AiSpeechTranslationOcrBonds.speakerLabel(0));
    assertEquals(ref.path("whRate").asInt(), AiSpeechTranslationOcrBonds.WHISTLE_SAMPLE_RATE);
    assertEquals(
        ref.path("whMaxSec").asInt(), AiSpeechTranslationOcrBonds.WHISTLE_MAX_CLIP_SECONDS);
    assertEquals(
        ref.path("whKw").asText(),
        AiSpeechTranslationOcrBonds.normalizeKeywords(List.of("  Alpha ", "alpha", "Beta")));

    // Translation & OCR parity
    assertEquals(
        ref.path("bergLang").asText(), AiSpeechTranslationOcrBonds.toBergamotLanguage("en-US"));
    assertEquals(
        ref.path("bergMaxVer").asInt(),
        AiSpeechTranslationOcrBonds.BERGAMOT_MAX_MODEL_MAJOR_VERSION);
    assertEquals(
        ref.path("madLang").asText(), AiSpeechTranslationOcrBonds.toMadladLanguage("zh-CN"));
    assertEquals(
        ref.path("madTrans").asBoolean(), AiSpeechTranslationOcrBonds.isTranslatable("Hello"));
    assertEquals(ref.path("teleModel").asText(), AiSpeechTranslationOcrBonds.DEFAULT_TELEOCR_MODEL);
    assertEquals(
        ref.path("teleMaxTok").asInt(),
        AiSpeechTranslationOcrBonds.DEFAULT_TELEOCR_MAX_OUTPUT_TOKENS);
    assertEquals(
        ref.path("teleHtml").asText(),
        AiSpeechTranslationOcrBonds.convertOtslToHtml("<fcel>A<fcel>B<nl><fcel>1<fcel>2<nl>"));
    assertEquals(
        ref.path("txRegion").asText(), AiSpeechTranslationOcrBonds.resolveAwsRegion(Map.of()));
    assertEquals(
        List.of("Line 1"),
        AiSpeechTranslationOcrBonds.extractTextractLines(
            JSON.readTree("{\"Blocks\":[{\"BlockType\":\"LINE\",\"Text\":\"Line 1\"}]}")));
    assertEquals(
        List.of("tesseract", "in.png", "stdout", "-l", "eng", "--psm", "6"),
        AiSpeechTranslationOcrBonds.tesseractArgs("in.png", "eng", 6));
  }
}
