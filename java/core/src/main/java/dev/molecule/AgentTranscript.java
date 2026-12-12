package dev.molecule;

import java.util.List;

public final class AgentTranscript extends RequiredBond<AgentTranscript.Reader> {
  public enum Role {
    user,
    assistant
  }

  public enum Kind {
    create,
    edit
  }

  public record FileWrite(String path, Kind kind, String text, boolean complete) {}

  public record Turn(
      Role role, String text, String timestamp, String model, List<FileWrite> files) {}

  public record Session(
      String format,
      String harness,
      String harnessVersion,
      String model,
      String startedAt,
      List<Turn> turns) {}

  public record Input(String text, String fileName) {}

  public interface Reader {
    String format();

    String label();

    boolean detect(Input input);

    Session read(Input input);
  }

  public AgentTranscript(BondRegistry registry) {
    super(
        registry,
        "agent-transcript",
        Reader.class,
        "Agent transcript reader not configured. Call setProvider() first.",
        true);
  }

  public boolean canReadTranscript(Input input) {
    return getProvider().detect(input);
  }

  public Session readTranscript(Input input) {
    return getProvider().read(input);
  }
}
