package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import dev.molecule.Secrets.*;
import java.nio.file.*;
import java.util.*;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class SecretsTest {
  @TempDir Path temp;

  private List<Path> layers(String name) throws Exception {
    return List.of(
        Files.writeString(
            temp.resolve(name + "-base"), "TEST_PRESENT='123'\nTEST_DEFAULT=\"first\"\n"),
        Files.writeString(
            temp.resolve(name + "-local"), "# comment\nTEST_DEFAULT=\"override\\nline\"\n"));
  }

  @Test
  void publishedSecrets() throws Exception {
    var files = layers("node");
    var node =
        new ProcessBuilder(
                "node",
                "../reference/secrets.mjs",
                files.getFirst().toString(),
                files.getLast().toString())
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var mapper =
        new ObjectMapper()
            .setSerializationInclusion(
                com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL);
    var expected = mapper.readTree(node.getInputStream());
    assertEquals(0, node.waitFor());
    var registry = new BondRegistry();
    var logs = new ArrayList<List<Object>>();
    registry.bond("logger", (Logging.Logger) (level, args) -> logs.add(List.of(level, args[0])));
    var env = new HashMap<String, String>();
    env.put("TEST_PRESENT", "env");
    var api = new Secrets(registry, env);
    assertEquals(expected.required("common"), mapper.valueToTree(api.getAllSecretDefinitions()));
    for (String name :
        List.of("encryption-aes", "notifications-webhook", "notifications-slack", "activity-http"))
      assertEquals(
          expected.required("metadata").required(name),
          mapper.valueToTree(Secrets.definitions("@molecule/api-" + name)));
    var definitions =
        List.of(
            new Definition("TEST_PRESENT", "present", null, null, "^[0-9]+$", null, null),
            new Definition(
                "TEST_MISSING", "missing", null, "https://example.test", null, null, null),
            new Definition("TEST_OPT", "optional", false, null, null, null, null),
            new Definition("TEST_DEFAULT", "default", false, null, null, null, "local"));
    var keys = definitions.stream().map(Definition::key).toList();
    api.registerSecrets(definitions);
    api.registerSecret(definitions.get(1));
    var provisioner =
        new Provisioner() {
          public String service() {
            return "demo";
          }

          public String displayName() {
            return "Demo";
          }

          public List<Definition> secrets() {
            return definitions;
          }

          public boolean isConfigured() {
            return false;
          }

          public Setup setup(boolean nonInteractive, Secrets.Provider provider, boolean sandbox) {
            throw new UnsupportedOperationException();
          }

          public Health validate() {
            return new Health("demo", false, null, "offline", null);
          }

          public String getSetupInstructions() {
            return "Setup";
          }
        };
    api.registerProvisioner(provisioner);
    assertSame(provisioner, api.getProvisioner("demo").orElseThrow());
    assertSame(provisioner, api.getProvisionerForSecret("TEST_OPT").orElseThrow());
    assertEquals(List.of(provisioner), api.getAllProvisioners());
    var out = new ArrayList<Object>();
    out.add(api.hasProvider());
    var withMissing = new ArrayList<>(keys);
    withMissing.add("unknown");
    out.add(api.getSecretDefinitions(withMissing));
    out.add(api.getRequired(keys.getFirst()));
    out.add(api.validate(definitions));
    out.add(api.isConfigured(definitions));
    out.add(
        assertThrows(IllegalStateException.class, () -> api.getRequired(keys.get(1))).getMessage());
    var error = api.configNotConfiguredError(keys.get(1), "feature");
    out.add(error.getMessage());
    out.add(error.errorKey());
    out.add(error.statusCode());
    var layers = layers("java");
    var p = new EnvSecrets(layers, false, env);
    api.setProvider(p);
    out.add(api.hasProvider());
    out.add(p.name());
    out.add(p.isAvailable());
    out.add(api.getMany(keys));
    out.add(api.logConfigReport(api.buildConfigReport(keys)));
    var override = new EnvSecrets(layers, true, env);
    api.setProvider(override);
    out.add(api.getMany(keys));
    out.add(api.validate(definitions));
    api.resolveAll(keys);
    out.add(env.get("TEST_PRESENT"));
    out.add(
        assertThrows(IllegalArgumentException.class, () -> override.set("1bad", "v")).getMessage());
    out.add(
        assertThrows(IllegalArgumentException.class, () -> override.set("A", "a\0b")).getMessage());
    override.set("TEST_EDIT", "héllo \"x\"\nline\\#\t");
    out.add(Files.readString(layers.getLast()));
    out.add(override.get("TEST_EDIT").orElseThrow());
    override.delete("TEST_EDIT");
    out.add(Files.readString(layers.getLast()));
    api.setProvider(
        new Secrets.Provider() {
          public String name() {
            return "offline";
          }

          public boolean isAvailable() {
            return false;
          }

          public Optional<String> get(String key) throws java.io.IOException {
            throw new java.io.IOException("offline");
          }
        });
    out.add(api.buildConfigReport(List.of(keys.getFirst())));
    out.add(logs);
    assertEquals(expected.required("out"), mapper.valueToTree(out));
  }
}
