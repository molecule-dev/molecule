package dev.molecule;

import java.util.List;

public final class DocumentText extends RequiredBond<DocumentText.Extractor> {
  public record Options(Integer maxPages, Boolean includePages) {}

  public record Input(byte[] data, String password) {
    @Override
    public String toString() {
      return "Input[redacted]";
    }
  }

  public record Page(int pageNumber, String text) {}

  public record Info(
      String title, String author, String subject, String creator, String producer) {}

  public record Result(
      String text,
      List<Page> pages,
      int pageCount,
      boolean truncated,
      int pagesOmitted,
      Info info) {}

  public interface Extractor {
    Result extract(Input input, Options options);
  }

  public DocumentText(BondRegistry registry) {
    super(
        registry,
        "document-text",
        Extractor.class,
        "Document text provider not configured. Call setProvider() first.",
        true);
  }

  public Result extractDocumentText(Input input, Options options) {
    return getProvider().extract(input, options);
  }

  public Result extractDocumentText(Input input) {
    return extractDocumentText(input, null);
  }
}
