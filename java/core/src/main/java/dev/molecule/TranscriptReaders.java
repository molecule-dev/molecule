package dev.molecule;

import dev.molecule.AgentTranscript.*;
import java.util.*;
import java.util.stream.Collectors;

public final class TranscriptReaders {
  private TranscriptReaders() {}

  public static final List<Reader> HARNESS_READERS =
      List.of(
          ClaudeTranscript.CLAUDE,
          CodexTranscript.CODEX,
          ChatTranscripts.MOLECULE,
          GeminiTranscript.GEMINI,
          SessionTranscripts.CLINE,
          JsonTranscripts.OPENCODE,
          SessionTranscripts.PI,
          JsonTranscripts.COPILOT,
          ChatTranscripts.CURSOR,
          ChatTranscripts.AIDER);
  public static final Reader AUTO;

  static {
    var readers = new ArrayList<>(HARNESS_READERS);
    readers.add(ChatTranscripts.MARKDOWN);
    AUTO = createReader(readers);
  }

  public static Reader createReader(List<Reader> choices) {
    var readers = List.copyOf(choices);
    return new Reader() {
      public String format() {
        return "autodetect";
      }

      public String label() {
        return readers.stream().map(Reader::label).collect(Collectors.joining(", "));
      }

      private Optional<Reader> pick(Input in) {
        return readers.stream().filter(r -> r.detect(in)).findFirst();
      }

      public boolean detect(Input in) {
        return pick(in).isPresent();
      }

      public Session read(Input in) {
        return pick(in)
            .orElseThrow(
                () ->
                    new IllegalArgumentException(
                        "No transcript reader recognizes "
                            + Objects.requireNonNullElse(in.fileName(), "this file")
                            + ". Readers tried: "
                            + label()
                            + "."))
            .read(in);
      }
    };
  }
}
