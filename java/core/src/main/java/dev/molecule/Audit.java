package dev.molecule;

import com.fasterxml.jackson.annotation.JsonInclude;
import java.io.IOException;
import java.time.Instant;
import java.util.*;

public final class Audit extends RequiredBond<Audit.Provider> {
  public record Entry(
      String actor,
      String action,
      String resource,
      String resourceId,
      Map<String, ?> details,
      String ip,
      String userAgent) {}

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record Event(
      String id,
      String actor,
      String action,
      String resource,
      String resourceId,
      Map<String, ?> details,
      String ip,
      String userAgent,
      String timestamp) {}

  public record Query(
      String actor,
      String action,
      String resource,
      String resourceId,
      Instant startDate,
      Instant endDate,
      Integer page,
      Integer perPage) {
    public static final Query ALL = new Query(null, null, null, null, null, null, null, null);
  }

  public record Page(List<Event> data, int total, int page, int perPage, Integer totalPages) {}

  public enum Format {
    csv,
    json
  }

  public interface Provider {
    void log(Entry entry) throws IOException;

    Page query(Query options) throws IOException;

    byte[] export(Query options, Format format) throws IOException;
  }

  public Audit(BondRegistry registry) {
    super(
        registry,
        "audit",
        Provider.class,
        "Audit provider not configured. Bond one first using bond('audit', provider).",
        true);
  }

  public void log(Entry entry) throws IOException {
    getProvider().log(entry);
  }

  public Page query(Query options) throws IOException {
    return getProvider().query(options);
  }

  public byte[] auditExport(Query options, Format format) throws IOException {
    return getProvider().export(options, format);
  }
}
