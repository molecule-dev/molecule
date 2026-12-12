package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.*;
import dev.molecule.AgentTranscript.*;
import org.junit.jupiter.api.*;

class TranscriptTest {
  private static final ObjectMapper JSON =
      new ObjectMapper().setSerializationInclusion(JsonInclude.Include.NON_NULL);
  private static JsonNode data;

  @BeforeAll
  static void load() throws Exception {
    var proc =
        new ProcessBuilder("node", "../reference/transcripts.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    data = JSON.readTree(proc.getInputStream());
    assertEquals(0, proc.waitFor());
  }

  @Test
  void markdown() {
    compare(ChatTranscripts.MARKDOWN);
  }

  @Test
  void cursor() {
    compare(ChatTranscripts.CURSOR);
  }

  @Test
  void molecule() {
    compare(ChatTranscripts.MOLECULE);
  }

  @Test
  void aider() {
    compare(ChatTranscripts.AIDER);
  }

  @Test
  void opencode() {
    compare(JsonTranscripts.OPENCODE);
  }

  @Test
  void copilot() {
    compare(JsonTranscripts.COPILOT);
  }

  @Test
  void pi() {
    compare(SessionTranscripts.PI);
  }

  @Test
  void cline() {
    compare(SessionTranscripts.CLINE);
  }

  @Test
  void codex() {
    compare(CodexTranscript.CODEX);
  }

  @Test
  void geminicli() {
    compare(GeminiTranscript.GEMINI);
  }

  @Test
  void claudecode() {
    compare(ClaudeTranscript.CLAUDE);
  }

  @Test
  void autodetect() {
    compare(TranscriptReaders.AUTO);
  }

  private static void compare(Reader reader) {
    var registry = new BondRegistry();
    var core = new AgentTranscript(registry);
    core.setProvider(reader);
    var reference = data.get("outputs").get(reader.format());
    assertEquals(reader.label(), reference.get("label").asText());
    assertEquals(reader.format(), reference.get("format").asText());
    int i = 0, accepted = 0, rejected = 0;
    for (var row : reference.get("rows")) {
      var input = new Input(data.get("inputs").get(i).asText(), i % 2 == 1 ? "session.md" : null);
      assertEquals(row.get("detect").asBoolean(), core.canReadTranscript(input), input.text());
      if (row.has("error")) {
        rejected++;
        assertEquals(
            row.get("error").asText(),
            assertThrows(IllegalArgumentException.class, () -> core.readTranscript(input))
                .getMessage(),
            input.text());
      } else {
        accepted++;
        assertEquals(
            row.get("session"), JSON.valueToTree(core.readTranscript(input)), input.text());
      }
      i++;
    }
    assertTrue(accepted > 0 && rejected > 0);
    assertEquals(data.get("inputs").size(), i);
  }
}
