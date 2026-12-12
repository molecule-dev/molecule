package dev.molecule;

import java.io.IOException;
import java.net.URI;
import java.util.*;

public final class Chroma {
  private final JsonService service;
  private final String path;

  public Chroma(URI base, String tenant, String database) {
    service = new JsonService(base, Map.of());
    path =
        "api/v2/tenants/"
            + JsonService.segment(tenant)
            + "/databases/"
            + JsonService.segment(database)
            + "/collections";
  }

  public String create(String name) throws IOException {
    return service.request("POST", path, Map.of("name", name)).required("id").asText();
  }

  public void upsert(String collection, String id, List<Double> vector) throws IOException {
    service.request(
        "POST",
        path + "/" + JsonService.segment(collection) + "/upsert",
        Map.of("ids", List.of(id), "embeddings", List.of(vector)));
  }

  public List<String> nearest(String collection, List<Double> vector, int limit)
      throws IOException {
    return service
        .request(
            "POST",
            path + "/" + JsonService.segment(collection) + "/query",
            Map.of("query_embeddings", List.of(vector), "n_results", limit))
        .required("ids")
        .required(0)
        .valueStream()
        .map(node -> node.asText())
        .toList();
  }

  public void deleteCollection(String name) throws IOException {
    service.request("DELETE", path + "/" + JsonService.segment(name), null);
  }
}
