package dev.molecule;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.*;
import java.io.*;
import java.nio.file.*;
import java.util.*;

public final class StagingState {
  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record Ports(Integer api, Integer app, Integer db) {}

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record Urls(String api, String app) {}

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record Environment(
      String slug,
      String branch,
      String driver,
      String createdAt,
      String updatedAt,
      Urls urls,
      Ports ports,
      String status,
      Map<String, ?> driverMeta) {}

  public record State(int version, Map<String, Environment> environments) {}

  private static final ObjectMapper JSON =
      new ObjectMapper().disable(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES);

  public Path statePath(Path projectPath) {
    return projectPath.resolve(".molecule/staging.json").normalize();
  }

  public State loadState(Path path) {
    try {
      return JSON.readValue(Files.readString(statePath(path)), State.class);
    } catch (IOException e) {
      return new State(1, new LinkedHashMap<>());
    }
  }

  public void saveState(Path path, State state) throws IOException {
    var target = statePath(path);
    Files.createDirectories(target.getParent());
    Files.writeString(target, JsonOutput.pretty(JSON.valueToTree(state), "") + "\n");
  }

  public synchronized void addEnvironment(Path path, Environment record) throws IOException {
    var state = loadState(path);
    state.environments().put(record.slug(), record);
    saveState(path, state);
  }

  public synchronized void removeEnvironment(Path path, String slug) throws IOException {
    var state = loadState(path);
    state.environments().remove(slug);
    saveState(path, state);
  }

  public Optional<Environment> getEnvironment(Path path, String slug) {
    return Optional.ofNullable(loadState(path).environments().get(slug));
  }

  public List<Environment> listEnvironments(Path path) {
    return List.copyOf(loadState(path).environments().values());
  }

  public Ports allocatePort(Path path, int start, int end) {
    var used = new HashSet<Integer>();
    for (var record : listEnvironments(path)) {
      var ports = record.ports();
      for (var port : Arrays.asList(ports.api(), ports.app(), ports.db()))
        if (port != null && port != 0) used.add(port);
    }
    var result = new ArrayList<Integer>();
    for (long port = start; port <= end && result.size() < 3; port++)
      if (!used.contains((int) port)) result.add((int) port);
    if (result.size() < 3)
      throw new IllegalStateException(
          "No free ports available in range "
              + start
              + "-"
              + end
              + ". Tear down unused staging environments with 'mlcl stage down'.");
    return new Ports(result.get(0), result.get(1), result.get(2));
  }
}
