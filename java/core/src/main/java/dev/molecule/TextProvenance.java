package dev.molecule;

import java.util.List;

public final class TextProvenance extends RequiredBond<TextProvenance.Attributor> {
  public enum Origin {
    human,
    ai
  }

  public record Options(Double minAiShare) {}

  public record Input(
      List<String> paragraphs, List<AgentTranscript.Session> sessions, Options options) {}

  public record Source(int session, int turn) {}

  public record Paragraph(
      int index,
      Origin origin,
      int words,
      int aiWords,
      String prompt,
      String model,
      Source source) {}

  public record Attribution(
      List<Paragraph> paragraphs, int words, int aiWords, double aiShare, List<String> prompts) {}

  public interface Attributor {
    Attribution attribute(Input input);
  }

  public TextProvenance(BondRegistry registry) {
    super(
        registry,
        "text-provenance",
        Attributor.class,
        "Text provenance provider not configured. Bond one first using bond('text-provenance', provider).",
        true);
  }

  public Attribution attributeText(Input input) {
    return getProvider().attribute(input);
  }
}
