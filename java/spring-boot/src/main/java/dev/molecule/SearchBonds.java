package dev.molecule;

import static dev.molecule.JsonService.segment;

import com.fasterxml.jackson.databind.JsonNode;
import java.io.IOException;
import java.net.URI;
import java.util.*;

public final class SearchBonds {
  private SearchBonds() {}

  private static Map<String, Object> document(String id, Map<String, Object> fields) {
    var result = new LinkedHashMap<String, Object>();
    result.put("id", id);
    result.putAll(fields);
    return result;
  }

  public static Search meili(URI url, String key) {
    return meili(url, key, 30000L);
  }

  public static Search meili(URI url, String key, long taskTimeoutMs) {
    var headers =
        key == null || key.isEmpty()
            ? Map.<String, String>of()
            : Map.of("Authorization", "Bearer " + key);
    var service = new JsonService(url, headers);
    return new SearchEngine(service, true, taskTimeoutMs) {
      public void createIndex(String name, List<String> fields) throws IOException {
        submit("POST", "indexes", Map.of("uid", name, "primaryKey", "id"));
      }

      public void index(String name, String id, Map<String, Object> fields) throws IOException {
        submit("POST", "indexes/" + segment(name) + "/documents", List.of(document(id, fields)));
      }

      public List<JsonNode> search(String name, String text, List<String> fields)
          throws IOException {
        var result =
            service.request(
                "POST",
                "indexes/" + segment(name) + "/search",
                Map.of("q", text.strip(), "attributesToSearchOn", fields));
        return result.required("hits").valueStream().toList();
      }

      public void delete(String name, String id) throws IOException {
        submit("DELETE", "indexes/" + segment(name) + "/documents/" + segment(id), null);
      }

      public void deleteIndex(String name) throws IOException {
        submit("DELETE", "indexes/" + segment(name), null);
      }
    };
  }

  public static Search typesense(URI url, String key) {
    var service = new JsonService(url, Map.of("X-TYPESENSE-API-KEY", key));
    return new SearchEngine(service, false) {
      public void createIndex(String name, List<String> fields) throws IOException {
        service.request(
            "POST",
            "collections",
            Map.of(
                "name",
                name,
                "fields",
                fields.stream().map(field -> Map.of("name", field, "type", "string")).toList()));
      }

      public void index(String name, String id, Map<String, Object> fields) throws IOException {
        service.request(
            "POST",
            "collections/" + segment(name) + "/documents?action=upsert",
            document(id, fields));
      }

      public List<JsonNode> search(String name, String text, List<String> fields)
          throws IOException {
        var result =
            service.request(
                "GET",
                "collections/"
                    + segment(name)
                    + "/documents/search?q="
                    + segment(text.isBlank() ? "*" : text)
                    + "&query_by="
                    + segment(String.join(",", fields)),
                null);
        return result
            .required("hits")
            .valueStream()
            .map(item -> item.required("document"))
            .toList();
      }

      public void delete(String name, String id) throws IOException {
        service.request(
            "DELETE", "collections/" + segment(name) + "/documents/" + segment(id), null);
      }

      public void deleteIndex(String name) throws IOException {
        service.request("DELETE", "collections/" + segment(name), null);
      }
    };
  }
}
