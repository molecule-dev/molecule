using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using Molecule.Api;
using Molecule.Core;

namespace Molecule.Tests;

public class SecretTests
{
  private sealed class Provisioner(SecretDefinition[] definitions) : IServiceProvisioner
  {
    public string Service => "test";
    public string DisplayName => "Test";
    public SecretDefinition[] Secrets => definitions;
    public Task<bool> IsConfigured() => Task.FromResult(true);
    public Task<JsonElement> Setup(JsonElement? options = null) => Task.FromResult(JsonSerializer.SerializeToElement(new { ok = true }));
    public Task<JsonElement> Validate() => Setup();
    public string GetSetupInstructions() => "test";
  }
  [Fact]
  public async Task PublishedRegistryValidationAndLayers()
  {
    var dir = Directory.CreateTempSubdirectory("mol-env-");
    const string a = "CS_TEST_A", b = "CS_TEST_B", c = "CS_TEST_C", d = "CS_TEST_D", e = "CS_TEST_E";
    string[] keys = [a, b, c, d, e];
    var original = keys.ToDictionary(key => key, Environment.GetEnvironmentVariable);
    try
    {
      var registry = new Bonds([]);
      var api = new Secrets(registry);
      string[] layers = [Path.Combine(dir.FullName, "base"), Path.Combine(dir.FullName, "top")];
      foreach (var key in keys) Environment.SetEnvironmentVariable(key, null);
      Environment.SetEnvironmentVariable(a, "process");
      List<object?> output = [api.GetAllSecretDefinitions(), api.HasProvider(), api.GetProvider(), await api.Get(a), await api.GetMany([a])];
      await File.WriteAllTextAsync(layers[0], "# layer\nCS_TEST_A=base\nCS_TEST_B=lower\n");
      await File.WriteAllTextAsync(layers[1], "CS_TEST_A=top\nCS_TEST_B=\"line\\nnext\"\n");
      var env = new EnvironmentSecrets(layers: layers);
      api.SetProvider(env);
      Assert.Same(env, api.GetProvider());
      output.AddRange([env.Name, await env.IsAvailable(), api.HasProvider(), await api.GetRequired(a), await api.GetMany([a, b])]);
      await api.ResolveAll([a, b]);
      output.AddRange([Environment.GetEnvironmentVariable(a), Environment.GetEnvironmentVariable(b)]);
      var provider = new EnvironmentSecrets(layers: layers, overwrite: true);
      api.SetProvider(provider);
      await api.SyncToEnv([a, b]);
      output.AddRange([Environment.GetEnvironmentVariable(a), await api.Get(a)]);
      SecretDefinition[] defs = [new(a, "A", Pattern: "^t"), new(b, "B", Pattern: "^b"), new(c, "C", Default: "ok"), new(d, "D", false), new(e, "E", HelpUrl: "https://example.invalid")];
      api.RegisterSecrets(defs);
      api.RegisterSecret(defs[0] with { Description = "updated" });
      var provisioner = new Provisioner(defs);
      api.RegisterProvisioner(provisioner);
      Assert.Same(provisioner, api.GetProvisionerForSecret(a));
      Assert.Same(provisioner, api.GetProvisioner("test"));
      output.AddRange([api.GetAllProvisioners().Select(p => p.Service), api.GetSecretDefinitions([.. keys, "UNDEFINED_TEST"]), await api.Validate(defs), await api.IsConfigured(defs)]);
      output.Add((await Assert.ThrowsAsync<InvalidOperationException>(() => api.GetRequired(c))).Message);
      var report = await api.BuildConfigReport(keys);
      output.Add(report);
      registry.Bond("logger", new ConsoleLogger((level, args) => output.Add(args[0])));
      Assert.Same(report, api.LogConfigReport(report));
      var error = api.ConfigNotConfiguredError(e, "demo");
      output.Add(new object[] { error.Message, error.StatusCode, error.ErrorKey });
      foreach (var (key, value) in new[] { ("1invalid", "x"), ("bad-key", "x"), (b, "a\0b") })
        output.Add((await Assert.ThrowsAsync<ArgumentException>(() => provider.SetAsync(key, value))).Message);
      await Task.WhenAll(provider.SetAsync(b, "space \"quote\" #\t\\\n"), provider.SetAsync(c, "new"));
      output.AddRange([await provider.GetManyAsync([a, b, c]), await File.ReadAllTextAsync(layers[1])]);
      if (!OperatingSystem.IsWindows()) output.Add((int)File.GetUnixFileMode(layers[1]));
      await provider.DeleteAsync(b);
      output.AddRange([await provider.GetAsync(b), await File.ReadAllTextAsync(layers[1])]);
      var expected = JsonNode.Parse(await Published.Run("secrets.mjs"))!.AsArray();
      var observed = JsonSerializer.SerializeToNode(output, new JsonSerializerOptions(JsonSerializerDefaults.Web) { DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull })!.AsArray();
      Assert.Equal(expected.Count, observed.Count);
      for (int i = 0; i < observed.Count; i++) Assert.True(JsonNode.DeepEquals(expected[i], observed[i]), $"{i}: expected {expected[i]}, got {observed[i]}");
    }
    finally
    {
      foreach (var pair in original) Environment.SetEnvironmentVariable(pair.Key, pair.Value);
      dir.Delete(true);
    }
  }
}
