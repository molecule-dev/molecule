package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import com.fasterxml.jackson.databind.node.ObjectNode;
import dev.molecule.DeployRollout.*;
import java.util.*;
import java.util.concurrent.atomic.*;
import org.junit.jupiter.api.Test;

class RolloutTest {
  private record Machine(String id) implements Instance {}

  private static final List<Machine> CURRENT =
      List.of(new Machine("a"), new Machine("b"), new Machine("c"));

  private static final class Pool implements Instances<Machine>, InPlaceInstances<Machine> {
    final String mode;
    final List<Object> trace = new ArrayList<>();
    int probes;

    Pool(String mode) {
      this.mode = mode;
    }

    private void op(String step, String id, Long arg) {
      trace.add(Arrays.asList(step, id, arg));
      if (step.equals(mode) && !step.equals("ready") && !id.equals("a")
          || step.equals("replace") && id.equals("b") && Set.of("restore", "none").contains(mode))
        throw new IllegalStateException(step + " failed");
    }

    public List<Machine> list() {
      return mode.equals("resume") ? CURRENT : List.of();
    }

    public Machine create(int index) {
      op("create", "" + index, null);
      return new Machine("" + index);
    }

    public boolean waitReady(Machine m, long timeout) {
      op("ready", m.id, timeout);
      return !mode.equals("ready");
    }

    public Probe<Machine> serving() {
      return this::isServing;
    }

    public boolean isServing(Machine m) {
      op("probe", m.id, null);
      return !mode.equals("failProbe")
          && !(mode.equals("flap") && ++probes == 2)
          && !(mode.equals("capacity") && m.id.equals("b"));
    }

    public void join(Machine m) {
      op("join", m.id, null);
    }

    public void leave(Machine m) {
      op("leave", m.id, null);
    }

    public void destroy(Machine m) {
      op("destroy", m.id, null);
    }

    public void drain(Machine m, long ms) {
      op("drain", m.id, ms);
    }

    public void replace(Machine m) {
      op("replace", m.id, null);
    }

    public void restore(Machine m) {
      op("restore", m.id, null);
    }
  }

  @Test
  void publishedRollout() throws Exception {
    var node =
        new ProcessBuilder("node", "../reference/rollout.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var mapper = new ObjectMapper();
    var serializers = new com.fasterxml.jackson.databind.module.SimpleModule();
    serializers.addSerializer(
        Throwable.class,
        new JsonSerializer<Throwable>() {
          public void serialize(
              Throwable value,
              com.fasterxml.jackson.core.JsonGenerator generator,
              SerializerProvider serializers)
              throws java.io.IOException {
            generator.writeString(value.getMessage());
          }
        });
    mapper.registerModule(serializers);
    var ref = mapper.readTree(node.getInputStream());
    assertEquals(0, node.waitFor());
    var api = new DeployRollout(new BondRegistry());
    var out = new ArrayList<Object>();
    out.add(api.hasProvider());
    out.add(assertThrows(IllegalStateException.class, api::getProvider).getMessage());
    var provider = new DefaultRollout();
    api.setProvider(provider);
    out.add(api.hasProvider());
    out.add(api.getProvider() == provider);
    out.add(new DefaultRollout().name());
    out.add(provider.name());
    assertEquals(ref.required("out"), mapper.valueToTree(out));
    assertEquals(32, ref.required("rows").size());
    for (var row : ref.required("rows")) {
      var pool = new Pool(row.required("mode").asText());
      var policy = mapper.treeToValue(row.required("policy"), Policy.class);
      var time = new AtomicLong();
      var cancels = new AtomicInteger();
      var controls =
          new Controls(
              pool.trace::add,
              () -> pool.mode.equals("cancel") && cancels.incrementAndGet() == 2,
              time::get,
              time::addAndGet);
      assertEquals(
          row.required("resolved"),
          mapper.readTree(
              mapper.writeValueAsBytes(DefaultRollout.resolveRolloutPolicy(policy, 3))));
      ObjectNode result;
      try {
        if (row.required("inplace").asBoolean()) {
          result =
              mapper.valueToTree(
                  api.runInPlaceRollout(
                      new InPlaceOptions<>(CURRENT, pool, null, null, null, policy, 3, controls)));
        } else {
          var outcome = api.runRollout(new Options<>(pool, CURRENT, policy, false, controls));
          result = mapper.valueToTree(outcome);
          result.put("description", DefaultRollout.describeRolloutResult(outcome, 3));
        }
      } catch (DefaultRollout.Aborted e) {
        result = mapper.createObjectNode();
        result.put("message", e.getMessage());
        result.put("errorKey", e.errorKey);
        result.put("role", e.role);
        result.put("failed", e.failed);
        result.set("rolledBack", mapper.valueToTree(e.rolledBack));
        result.set("rollbackFailures", mapper.valueToTree(e.rollbackFailures));
        result.set("outcome", mapper.valueToTree(e.outcome));
      }
      assertEquals(row.required("result"), result, pool.mode);
      assertEquals(
          row.required("trace"), mapper.readTree(mapper.writeValueAsBytes(pool.trace)), pool.mode);
      assertEquals(row.required("time").asLong(), time.get());
    }
  }
}
