package dev.molecule;

import java.util.*;

/** Application-scoped facade for @molecule/api-import-export. */
public final class ImportExport extends RequiredBond<ImportExport.Provider> {
  public record Filter(String field, String operator, Object value) {}

  public record OrderBy(String field, String direction) {}

  public record ExportQuery(
      List<Filter> filters, List<String> columns, List<OrderBy> orderBy, Double limit) {}

  public record ImportOptions(
      Map<String, String> mapping,
      Boolean skipDuplicates,
      Double batchSize,
      java.util.function.Predicate<Map<String, Object>> validateRow,
      java.util.function.Consumer<ImportProgress> onProgress) {}

  public record ImportError(Double row, String field, String message) {}

  public record ImportProgress(Double processed, Double total, Double percentage) {}

  public record ImportResult(
      String jobId,
      Double totalRows,
      Double importedRows,
      Double skippedRows,
      List<ImportError> errors) {}

  public record JobStatus(
      String jobId, String status, ImportProgress progress, ImportResult result, String error) {}

  public interface Provider {
    ImportResult importCSV(String table, Object data, ImportOptions options);

    ImportResult importJSON(String table, List<Object> data, ImportOptions options);

    byte[] exportCSV(String table, ExportQuery query);

    List<Object> exportJSON(String table, ExportQuery query);

    byte[] exportExcel(String table, ExportQuery query);

    JobStatus getJobStatus(String jobId);
  }

  public ImportExport(BondRegistry registry) {
    super(
        registry,
        "import-export",
        Provider.class,
        "ImportExport provider not configured. Bond one first using bond('import-export', provider).",
        true);
  }

  public ImportResult importCSV(String table, Object data, ImportOptions options) {
    return getProvider().importCSV(table, data, options);
  }

  public ImportResult importJSON(String table, List<Object> data, ImportOptions options) {
    return getProvider().importJSON(table, data, options);
  }

  public byte[] exportCSV(String table, ExportQuery query) {
    return getProvider().exportCSV(table, query);
  }

  public List<Object> exportJSON(String table, ExportQuery query) {
    return getProvider().exportJSON(table, query);
  }

  public byte[] exportExcel(String table, ExportQuery query) {
    return getProvider().exportExcel(table, query);
  }

  public JobStatus getJobStatus(String jobId) {
    return getProvider().getJobStatus(jobId);
  }
}
