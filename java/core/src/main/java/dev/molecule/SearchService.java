package dev.molecule;

import com.fasterxml.jackson.annotation.JsonInclude;
import java.io.IOException;
import java.util.*;

public final class SearchService extends RequiredBond<SearchService.Provider> {
  public record IndexSchema(
      Map<String, String> fields,
      List<String> searchableFields,
      List<String> filterableFields,
      List<String> sortableFields) {}

  public record IndexDocument(String id, Map<String, Object> document) {}

  public record BulkIndexResult(int indexed, int failed, Map<String, String> errors) {}

  public record SortField(String field, String direction) {}

  public record SearchQuery(
      String text,
      Map<String, Object> filters,
      List<String> facets,
      List<SortField> sort,
      Integer page,
      Integer perPage,
      Boolean highlight) {
    public SearchQuery(String text) {
      this(text, null, null, null, null, null, null);
    }
  }

  public record FacetCount(String value, long count) {}

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record SearchHit(
      String id,
      double score,
      Map<String, Object> document,
      Map<String, List<String>> highlights) {}

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record SearchResult(
      List<SearchHit> hits,
      long total,
      int page,
      int perPage,
      Map<String, List<FacetCount>> facets,
      long processingTimeMs) {}

  public record SuggestOptions(Integer limit, List<String> fields, Boolean fuzzy) {}

  public record Suggestion(String text, double score) {}

  public interface Provider {
    void createIndex(String name, IndexSchema schema) throws IOException;

    void deleteIndex(String name) throws IOException;

    void index(String name, String id, Map<String, Object> document) throws IOException;

    BulkIndexResult bulkIndex(String name, List<IndexDocument> documents) throws IOException;

    SearchResult search(String name, SearchQuery query) throws IOException;

    void delete(String name, String id) throws IOException;

    List<Suggestion> suggest(String name, String query, SuggestOptions options) throws IOException;

    Map<String, Object> getDocument(String name, String id) throws IOException;
  }

  public SearchService(BondRegistry registry) {
    super(
        registry,
        "search",
        Provider.class,
        "Search provider not configured. Bond one first using bond('search', provider).",
        true);
  }

  public void createIndex(String name, IndexSchema schema) throws IOException {
    getProvider().createIndex(name, schema);
  }

  public void deleteIndex(String name) throws IOException {
    getProvider().deleteIndex(name);
  }

  public void index(String name, String id, Map<String, Object> document) throws IOException {
    getProvider().index(name, id, document);
  }

  public BulkIndexResult bulkIndex(String name, List<IndexDocument> documents) throws IOException {
    return getProvider().bulkIndex(name, documents);
  }

  public SearchResult search(String name, SearchQuery query) throws IOException {
    return getProvider().search(name, query);
  }

  public void deleteDocument(String name, String id) throws IOException {
    getProvider().delete(name, id);
  }

  public List<Suggestion> suggest(String name, String query, SuggestOptions options)
      throws IOException {
    return getProvider().suggest(name, query, options);
  }

  public Map<String, Object> getDocument(String name, String id) throws IOException {
    return getProvider().getDocument(name, id);
  }
}
