package dev.molecule;

import com.fasterxml.jackson.databind.JsonNode;
import java.io.IOException;
import java.util.*;

public interface Search extends SearchService.Provider {
  void createIndex(String name, List<String> fields) throws IOException;

  void index(String name, String id, Map<String, Object> fields) throws IOException;

  List<JsonNode> search(String name, String text, List<String> fields) throws IOException;

  void delete(String name, String id) throws IOException;

  void deleteIndex(String name) throws IOException;
}
