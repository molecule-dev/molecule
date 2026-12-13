package dev.molecule;

import static dev.molecule.Broker.*;

import com.fasterxml.jackson.databind.JsonNode;
import dev.molecule.Uptime.*;
import java.util.*;

public final class BrokerUptime implements Uptime.Provider {
  private final Broker broker;

  public BrokerUptime(Broker broker) {
    this.broker = broker;
  }

  private static Spec validated(Map<String, Object> input) {
    var validation = Uptime.validateProbeSpec(input);
    if (!validation.ok()) throw invalid(validation.message());
    return validation.spec();
  }

  private JsonNode call(String path, Object body) {
    return broker.post("uptime", "uptime/" + path, body, 45000);
  }

  public Result probe(Spec spec) {
    return probeOptions(fields(spec));
  }

  public Result probeOptions(Map<String, Object> spec) {
    var result = call("probe", validated(spec));
    if (!result.path("status").isTextual() || !result.path("checkedAt").isTextual())
      throw new Failure(
          "molecule.dev returned no probe verdict.", 502, "hostedServices.error.upstreamFailed");
    return decode(result, Result.class);
  }

  public JsonNode scheduleMonitor(Map<String, Object> input) {
    int min = limit("uptime", "minIntervalSeconds"), max = limit("uptime", "maxIntervalSeconds");
    if (!(input.get("intervalSeconds") instanceof Number interval)
        || interval.doubleValue() != interval.intValue()
        || interval.intValue() < min
        || interval.intValue() > max)
      throw invalid(
          "\"intervalSeconds\" must be a whole number between " + min + " and " + max + ".");
    var body = fields(validated(input));
    body.put("intervalSeconds", interval);
    for (String key : List.of("id", "alertPush", "paused"))
      if (input.containsKey(key)) body.put(key, input.get(key));
    var payload = new com.fasterxml.jackson.databind.ObjectMapper().valueToTree(body);
    var result = call("schedule", payload).path("monitor");
    if (result.path("id").asText("").isEmpty())
      throw new Failure(
          "molecule.dev returned no monitor.", 502, "hostedServices.error.upstreamFailed");
    return result;
  }

  public List<JsonNode> listMonitors() {
    var list = call("monitors", Map.of()).path("monitors");
    return list.isArray() ? List.of(decode(list, JsonNode[].class)) : List.of();
  }

  public JsonNode monitorHistory(String monitorId, Double requested) {
    if (monitorId == null || monitorId.isEmpty()) throw invalid("\"monitorId\" is required.");
    double amount = Objects.requireNonNullElse(requested, 100d);
    int max = limit("uptime", "maxHistoryLimit");
    if (amount != Math.rint(amount) || amount < 1 || amount > max)
      throw invalid("\"limit\" must be a whole number between 1 and " + max + ".");
    return call("history", Map.of("monitorId", monitorId, "limit", amount));
  }

  public JsonNode removeMonitor(String id) {
    if (id == null || id.isEmpty()) throw invalid("\"id\" is required.");
    return call("remove", Map.of("id", id));
  }
}
