package dev.molecule;

import static dev.molecule.JsonService.segment;

import com.fasterxml.jackson.databind.JsonNode;
import java.io.IOException;
import java.net.URI;
import java.util.*;

public final class SearchBonds {
  private SearchBonds() {}

  private static Map<String, Object> document(String id, Map<String, Object> fields) {
    var result = new LinkedHashMap<>(fields);
    result.put("id", id);
    return result;
  }

  public static Search meili(URI url, String key) {
    var service = new JsonService(url, Map.of("Authorization", "Bearer " + key));
    return new Search() {
      private void submit(String method, String path, Object body) throws IOException {
        var task = service.request(method, path, body).required("taskUid").asLong();
        for (int i = 0; i < 200; i++) {
          var status = service.request("GET", "tasks/" + task, null).required("status").asText();
          if (status.equals("succeeded")) return;
          if (status.equals("failed") || status.equals("canceled"))
            throw new IOException("Indexing task " + status);
          try {
            Thread.sleep(100);
          } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IOException(e);
          }
        }
        throw new IOException("Indexing timed out");
      }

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
    return new Search() {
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
