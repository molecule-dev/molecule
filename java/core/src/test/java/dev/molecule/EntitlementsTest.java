package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.*;
import dev.molecule.Entitlements.*;
import java.lang.reflect.Proxy;
import java.time.Instant;
import java.util.*;
import java.util.concurrent.atomic.AtomicLong;
import org.junit.jupiter.api.*;

class EntitlementsTest {
  @Test
  void published() throws Exception {
    var proc =
        new ProcessBuilder("node", "../reference/entitlements.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var json = new ObjectMapper();
    var data = json.readTree(proc.getInputStream());
    assertEquals(0, proc.waitFor());
    var registry = new BondRegistry();
    var now = new AtomicLong(Instant.parse("2025-01-01T00:00:00Z").toEpochMilli());
    var service = new Entitlements(registry, now::get);
    var reads = new ArrayList<List<?>>();
    var resolved = new ArrayList<List<String>>();
    Map<String, Map<String, Object>> users =
        json.convertValue(data.get("users"), new TypeReference<>() {});
    var store =
        (Database.Store)
            Proxy.newProxyInstance(
                getClass().getClassLoader(),
                new Class<?>[] {Database.Store.class},
                (obj, method, args) -> {
                  assertEquals("findById", method.getName());
                  reads.add(Arrays.asList(args));
                  return Optional.ofNullable(users.get(args[1]));
                });
    new Database(registry).setStore(store);
    LinkedHashMap<String, Tier> tiers =
        json.convertValue(data.at("/opts/tiers"), new TypeReference<>() {});
    List<String> order =
        json.convertValue(data.at("/opts/categoryOrder"), new TypeReference<>() {});
    assertFalse(service.hasProvider());
    assertEquals(
        data.at("/errors/0").asText(),
        assertThrows(IllegalStateException.class, service::getProvider).getMessage());
    assertEquals(
        data.at("/errors/1").asText(),
        assertThrows(
                IllegalArgumentException.class, () -> service.defineTiers(tiers, "none", order))
            .getMessage());
    assertEquals(
        data.at("/errors/2").asText(),
        assertThrows(
                IllegalArgumentException.class,
                () -> service.defineTiers(tiers, "basic", order.subList(0, 2)))
            .getMessage());
    var provider = service.defineTiers(tiers, "basic", order);
    service.setProvider(provider);
    assertTrue(service.hasProvider());
    assertSame(provider, new Entitlements(registry).getProvider());
    assertEquals(List.copyOf(tiers.values()), provider.getAllTiers());
    assertSame(tiers.get("basic"), provider.findTier("missing"));
    service.configurePlanCache(
        300L,
        3,
        (key, date, id) -> {
          resolved.add(Arrays.asList(key, date, id));
          return "trial".equals(key) ? "pro" : key;
        });
    for (var state : data.get("states")) {
      now.addAndGet(state.get(0).asLong());
      String id = state.get(1).asText();
      assertEquals(state.get(2), json.valueToTree(service.getCachedPlanState(id)));
      assertEquals(state.get(3).asText(null), service.getCachedPlanKey(id));
      assertEquals(state.get(4).asInt(), service.planCacheSize());
    }
    service.invalidateCachedPlanKey("trial");
    assertEquals(data.at("/sizes/0").asInt(), service.planCacheSize());
    service.sweepExpiredPlanCacheEntries();
    assertEquals(data.at("/sizes/1").asInt(), service.planCacheSize());
    service.clearPlanCache();
    assertEquals(data.at("/sizes/2").asInt(), service.planCacheSize());
    var limits = new ArrayList<Map<String, Object>>();
    for (String category : List.of("anonymous", "free", "premium", "business", "other"))
      for (Integer retry : Arrays.asList(null, 0, 45))
        limits.add(
            service.buildLimitError(
                "posts",
                category,
                7,
                l -> (Number) l.get("quota"),
                retry,
                Integer.valueOf(0).equals(retry) ? "custom" : null));
    assertEquals(data.get("limits"), json.valueToTree(limits));
    for (var row : data.get("rows")) {
      String user = row.get("id").asText(null);
      assertEquals(row.get("tier"), json.valueToTree(service.getEffectiveTier(user)));
      var gates =
          new ArrayList<>(
              List.of(
                  service.requireCategory("premium", "business"),
                  service.requireCategoryAtLeast("premium"),
                  service.requireCategoryAtLeast("other")));
      for (int value : List.of(0, 3, 10, 99))
        gates.add(
            service.enforceLimit("posts", l -> (Number) l.get("quota"), (id, req) -> value, 429));
      var results = new ArrayList<Decision>();
      for (var gate : gates) results.add(gate.check(user, null));
      assertEquals(row.get("results"), json.valueToTree(results));
    }
    assertEquals(data.get("reads"), json.valueToTree(reads));
    assertEquals(data.get("resolved"), json.valueToTree(resolved));
  }
}
