package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import dev.molecule.UpstreamBalancer.Endpoint;
import java.util.*;
import java.util.concurrent.atomic.*;
import org.junit.jupiter.api.Test;

class BalancerTest {
  @Test
  void publishedSelection() throws Exception {
    var node =
        new ProcessBuilder("node", "../reference/balancer.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var mapper = new ObjectMapper();
    var ref = mapper.readTree(node.getInputStream());
    assertEquals(0, node.waitFor());
    var members =
        List.of(
            new Endpoint("a", 2, false),
            new Endpoint("a", 3, false),
            new Endpoint("b", 4, true),
            new Endpoint("c", 5, false));
    var api = new UpstreamBalancer(new BondRegistry());
    var out =
        new ArrayList<Object>(
            List.of(
                api.hasProvider(),
                DefaultBalancer.DEFAULT_UPSTREAM_FAILURE_COOLDOWN_MS,
                new DefaultBalancer().name()));
    out.add(assertThrows(IllegalStateException.class, api::getProvider).getMessage());
    for (int cooldown : List.of(-1, 0, 9, 10, 10000)) {
      var time = new AtomicLong();
      var provider = new DefaultBalancer(cooldown, time::get);
      api.setProvider(provider);
      out.add(api.hasProvider());
      out.add(api.getProvider() == provider);
      out.add(
          assertThrows(IllegalArgumentException.class, () -> api.pickUpstream("a", List.of()))
              .getMessage());
      out.add(
          assertThrows(
                  IllegalArgumentException.class,
                  () -> api.pickRetryUpstream("a", members.getFirst(), List.of()))
              .getMessage());
      for (int i = 0; i < 180; i++) {
        var m = members.get((i * 3) % 4);
        String key = DefaultBalancer.upstreamKey(m), host = "pool" + i % 3;
        switch (i % 7) {
          case 0 -> api.noteUpstreamFailure(m);
          case 1 -> api.markUpstreamDraining(key);
          case 2 -> api.noteUpstreamSuccess(m);
          case 3 -> api.clearUpstreamDraining(key);
          case 4 -> time.addAndGet(9);
          case 5 -> time.incrementAndGet();
          case 6 -> {
            if (i % 5 == 0) api.resetUpstreamBalancerForTest();
          }
          default -> fail();
        }
        var pool = i % 17 == 0 ? List.of(m, m) : members.subList(0, 1 + i % 4);
        out.add(key);
        out.add(api.upstreamSuspect(m));
        out.add(api.upstreamDraining(m));
        out.add(members.indexOf(api.pickUpstream(host, pool)));
        out.add(members.indexOf(api.pickRetryUpstream(host, m, pool)));
      }
    }
    var actual = mapper.readTree(mapper.writeValueAsBytes(out));
    assertEquals(ref.size(), actual.size());
    for (int i = 0; i < ref.size(); i++)
      assertEquals(ref.get(i), actual.get(i), "observation " + i);
  }
}
