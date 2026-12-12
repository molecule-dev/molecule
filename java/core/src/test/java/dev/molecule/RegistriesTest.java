package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class RegistriesTest {
  private static String missing(Runnable operation) {
    return assertThrows(IllegalStateException.class, operation::run).getMessage();
  }

  private record Git(String id, int n) implements GitProviders.Provider {}

  private record State(String kind, int version) implements ProjectArchive.ExternalState {}

  @Test
  void publishedRegistries() throws Exception {
    var node =
        new ProcessBuilder("node", "../reference/registries.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var mapper = new ObjectMapper();
    var expected = mapper.readTree(node.getInputStream());
    assertEquals(0, node.waitFor());
    var rows = new ArrayList<Object>();
    rows.add(Payments.DEFAULT_PLAN_UPDATED_PATH);
    for (var state :
        List.of(
            "active",
            "canceled",
            "expired",
            "past_due",
            "trialing",
            "paused",
            "pending",
            "unknown")) rows.add(Payments.isActiveStatus(state));
    for (var code : new Object[] {400, "400", null}) {
      var error = new HashMap<String, Object>();
      error.put("statusCode", code);
      error.put("errorKey", "config.notConfigured");
      rows.add(Payments.isConfigNotConfiguredError(error));
    }
    for (var values :
        new String[][] {
          {"", "", ""},
          {"0", "", ""},
          {"5000", "", ""},
          {"bad", "https://app.test///", "https://other.test"},
          {"8080", "", "https://fallback.test/"}
        }) {
      boolean override = !values[2].isEmpty();
      var p =
          new Payments(
              Map.of(
                  "PORT",
                  values[0],
                  "APP_ORIGIN",
                  values[1],
                  "ORIGIN",
                  values[2],
                  "PAYMENTS_PLAN_UPDATED_PATH",
                  override ? "paid" : "",
                  "PAYMENTS_CHECKOUT_CANCEL_PATH",
                  override ? "/cancel" : "",
                  "PAYMENTS_BILLING_RETURN_PATH",
                  override ? "billing" : ""));
      rows.add(p.resolveAppOrigin());
      rows.add(p.resolveCheckoutRedirectUrls("é +/&!'~()", "{CHECKOUT_SESSION_ID}"));
      rows.add(p.resolveCheckoutRedirectUrls("stripe", null));
      for (var path :
          new String[] {
            null,
            "",
            "/return",
            "//external.test",
            "/bad\\path",
            "https://external.test",
            "relative",
            "/a?b=1"
          }) rows.add(p.resolveBillingPortalReturnUrl(path));
    }
    var bonds = new BondRegistry();
    var staging = new Staging<>(bonds, String.class);
    rows.add(staging.hasProvider());
    rows.add(staging.getProvider().orElse(null));
    staging.setProvider("one");
    rows.add(staging.hasProvider());
    rows.add(staging.getProvider().orElseThrow());
    for (var name :
        List.of(
            "refs/heads/Feature/foo_-Bar",
            "---",
            "🔥source",
            "A".repeat(39) + "-ok",
            "REFS/HEADS/dev--123",
            "demo/☕")) {
      rows.add(Staging.branchToSlug(name));
      for (int max : new int[] {0, 3, -2}) rows.add(Staging.branchToSlug(name, max));
    }
    var git = new GitProviders<Git>();
    Runnable snapshot =
        () -> {
          rows.add(git.listGitProviders().stream().map(Git::id).toList());
          rows.add(git.hasGitProvider("git"));
          rows.add(git.getGitProvider("git").map(Git::n).orElse(null));
          rows.add(missing(() -> git.requireGitProvider("other")));
        };
    snapshot.run();
    for (var provider :
        List.of(new Git("z", 1), new Git("git", 2), new Git("a", 3), new Git("git", 4)))
      git.registerGitProvider(provider);
    snapshot.run();
    rows.add(git.requireGitProvider("git").n());
    git.clearGitProviders();
    snapshot.run();
    var w = new Wearables<>(bonds, String.class);
    rows.addAll(
        Arrays.asList(
            w.hasProvider("z"),
            w.getOptionalProvider("z").orElse(null),
            missing(() -> w.getProvider("z"))));
    w.setProvider("z", "first");
    w.setProvider("a", "second");
    w.setProvider("z", "updated");
    rows.addAll(
        List.of(
            w.listProviders(),
            w.getProvider("z"),
            w.getOptionalProvider("a").orElseThrow(),
            w.hasProvider("a")));
    var a = new ProjectArchive<>(bonds, String.class, State.class);
    rows.addAll(
        Arrays.asList(
            ProjectArchive.ARCHIVE_FORMAT_VERSION,
            a.getProvider().orElse(null),
            a.hasProvider(),
            missing(a::requireProvider),
            a.hasExternalStateProviders(),
            a.getExternalStateProvider("x").orElse(null)));
    a.setProvider("provider");
    a.setExternalStateProvider(new State("x", 1));
    a.setExternalStateProvider(new State("y", 0));
    a.setExternalStateProvider(new State("x", 2));
    rows.addAll(
        List.of(
            a.hasProvider(),
            a.getProvider().orElseThrow(),
            a.requireProvider(),
            a.hasExternalStateProviders(),
            a.getExternalStateProviders().keySet(),
            a.getExternalStateProvider("x").orElseThrow().version()));
    var m = new ContentModeration<>(bonds, String.class, String.class);
    rows.addAll(
        Arrays.asList(
            m.hasProvider(),
            m.getProvider().orElse(null),
            m.hasClassifier(),
            m.getClassifier().orElse(null),
            missing(m::requireProvider),
            missing(m::requireClassifier),
            missing(bonds::validateBonds)));
    m.setProvider("review");
    m.setClassifier("classify");
    rows.addAll(
        List.of(
            m.hasProvider(),
            m.getProvider().orElseThrow(),
            m.hasClassifier(),
            m.getClassifier().orElseThrow(),
            m.requireProvider(),
            m.requireClassifier()));
    bonds.validateBonds();
    rows.add(true);
    var actual = mapper.<JsonNode>valueToTree(rows);
    assertEquals(expected.size(), actual.size());
    for (int i = 0; i < actual.size(); i++)
      assertEquals(expected.get(i), actual.get(i), "Comparison " + i);
  }
}
