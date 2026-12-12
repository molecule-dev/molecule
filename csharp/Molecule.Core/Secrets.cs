using System.Text.Json;
using System.Text.RegularExpressions;

namespace Molecule.Core;

public sealed record SecretDefinition(string Key, string Description, bool? Required = null, string? HelpUrl = null, string? Pattern = null, string? Example = null, string? Default = null);
public sealed record SecretValidation(string Key, bool Valid, string? Value = null, string? Error = null);
public sealed record ConfigReportEntry(string Key, string Status, bool Required, string Description, string? HelpUrl);
public sealed record ConfigReport(bool Ok, ConfigReportEntry[] Entries, ConfigReportEntry[] MissingRequired, ConfigReportEntry[] MissingOptional);
public sealed class ConfigNotConfiguredException(string message) : InvalidOperationException(message)
{
  public int StatusCode => 503;
  public string ErrorKey => "config.notConfigured";
}
public interface IServiceProvisioner
{
  string Service { get; }
  string DisplayName { get; }
  SecretDefinition[] Secrets { get; }
  Task<bool> IsConfigured();
  Task<JsonElement> Setup(JsonElement? options = null);
  Task<JsonElement> Validate();
  string GetSetupInstructions();
}

public sealed record InstalledBonds(string[] Packages);
public sealed class Secrets
{
  private readonly Bonds bonds;
  private readonly ILogSink logger;
  private readonly Dictionary<string, SecretDefinition> definitions = [];
  private readonly Dictionary<string, IServiceProvisioner> provisioners = [];
  private readonly Lock gate = new();
  public Secrets(Bonds bonds, InstalledBonds? installed = null)
  {
    this.bonds = bonds;
    logger = bonds.GetLogger();
    using var data = typeof(Secrets).Assembly.GetManifestResourceStream("Molecule.SecretDefinitions.json")!;
    RegisterSecrets(JsonSerializer.Deserialize<SecretDefinition[]>(data, JsonSerializerOptions.Web)!);
    if (installed == null) return;
    using var metadata = typeof(Secrets).Assembly.GetManifestResourceStream("Molecule.BondSecretDefinitions.json")!;
    var catalog = JsonSerializer.Deserialize<Dictionary<string, SecretDefinition[]>>(metadata, JsonSerializerOptions.Web)!;
    foreach (var package in installed.Packages)
      if (catalog.TryGetValue(package, out var items)) RegisterSecrets(items);
  }
  public void RegisterProvisioner(IServiceProvisioner provider) { lock (gate) provisioners[provider.Service] = provider; }
  public IServiceProvisioner? GetProvisioner(string service) { lock (gate) return provisioners.GetValueOrDefault(service); }
  public IServiceProvisioner[] GetAllProvisioners() { lock (gate) return provisioners.Values.ToArray(); }
  public IServiceProvisioner? GetProvisionerForSecret(string key) => GetAllProvisioners().FirstOrDefault(p => p.Secrets.Any(d => d.Key == key));
  public void RegisterSecret(SecretDefinition def) { lock (gate) definitions[def.Key] = def; }
  public void RegisterSecrets(IEnumerable<SecretDefinition> items) { foreach (var def in items) RegisterSecret(def); }
  public SecretDefinition[] GetAllSecretDefinitions() { lock (gate) return definitions.Values.ToArray(); }
  public SecretDefinition? GetSecretDefinition(string key) { lock (gate) return definitions.GetValueOrDefault(key); }
  public SecretDefinition[] GetSecretDefinitions(string[] keys) => keys.Select(GetSecretDefinition).OfType<SecretDefinition>().ToArray();
  public void SetProvider(ISecrets provider) => bonds.Bond("secrets", provider);
  public ISecrets? GetProvider() => bonds.Get<ISecrets>("secrets");
  public bool HasProvider() => bonds.IsBonded("secrets");
  public Task<string?> Get(string key) => GetProvider()?.GetAsync(key) ?? Task.FromResult(Environment.GetEnvironmentVariable(key));
  public Task<Dictionary<string, string?>> GetMany(string[] keys) => GetProvider()?.GetManyAsync(keys) ?? Task.FromResult(keys.Distinct().ToDictionary(k => k, Environment.GetEnvironmentVariable));
  public async Task<string> GetRequired(string key) => await Get(key) is { Length: > 0 } value ? value : throw new InvalidOperationException($"Required secret '{key}' is not set. Check your environment configuration.");
  public async Task<SecretValidation[]> Validate(IEnumerable<SecretDefinition> items)
  {
    List<SecretValidation> results = [];
    foreach (var def in items)
    {
      var value = await Get(def.Key);
      var present = !string.IsNullOrEmpty(value);
      string? error = null;
      if (def.Required != false && !present) error = $"Required secret '{def.Key}' is not set";
      if (present && !string.IsNullOrEmpty(def.Pattern) && !Regex.IsMatch(value!, def.Pattern, RegexOptions.ECMAScript, TimeSpan.FromSeconds(1)))
        error = $"Secret '{def.Key}' does not match expected pattern";
      results.Add(new(def.Key, error == null, present ? "***" : null, error));
    }
    return results.ToArray();
  }
  public async Task<bool> IsConfigured(IEnumerable<SecretDefinition> items) => (await Validate(items)).All(r => r.Valid);
  public Task SyncToEnv(string[] keys) => GetProvider()?.SyncToEnv(keys) ?? Task.CompletedTask;
  public Task ResolveAll(string[]? keys = null)
  {
    keys ??= GetAllSecretDefinitions().Select(d => d.Key).ToArray();
    return keys.Length == 0 ? Task.CompletedTask : SyncToEnv(keys);
  }
  public async Task<ConfigReport> BuildConfigReport(string[]? keys = null)
  {
    List<ConfigReportEntry> entries = [];
    foreach (var d in keys == null ? GetAllSecretDefinitions() : GetSecretDefinitions(keys))
    {
      string? value = null;
      try { if (HasProvider()) value = await Get(d.Key); }
      catch (Exception) { logger.Write(Severity.Debug, $"config report: provider lookup failed for {d.Key}; using process.env"); }
      value ??= Environment.GetEnvironmentVariable(d.Key);
      entries.Add(new(d.Key, !string.IsNullOrEmpty(value) ? "set" : d.Default != null ? "default" : "missing", d.Required != false, d.Description, d.HelpUrl));
    }
    var missing = entries.Where(e => e.Status == "missing").ToArray();
    var required = missing.Where(e => e.Required).ToArray();
    return new(required.Length == 0, entries.ToArray(), required, missing.Where(e => !e.Required).ToArray());
  }
  public ConfigReport LogConfigReport(ConfigReport report)
  {
    foreach (var e in report.MissingRequired) logger.Write(Severity.Warn, $"config: {e.Key} is not set — {e.Description}" + (string.IsNullOrEmpty(e.HelpUrl) ? "" : $" (get it at {e.HelpUrl})"));
    if (report.MissingOptional.Length > 0) logger.Write(Severity.Info, "config: optional secrets not set: " + string.Join(", ", report.MissingOptional.Select(e => e.Key)));
    logger.Write(Severity.Info, $"config: {report.Entries.Length - report.MissingRequired.Length}/{report.Entries.Length} registered secrets configured" + (report.Ok ? "" : $" — {report.MissingRequired.Length} required missing (see warnings above)"));
    return report;
  }
  public ConfigNotConfiguredException ConfigNotConfiguredError(string key, string? capability = null)
  {
    var d = GetSecretDefinition(key);
    var text = $"{key} is not set" + (string.IsNullOrEmpty(capability) ? "" : $" — {capability} is disabled") + ".";
    if (!string.IsNullOrEmpty(d?.Description)) text += " " + d.Description;
    if (!string.IsNullOrEmpty(d?.HelpUrl)) text += $" Get it at {d.HelpUrl} and add it to api/.env.";
    return new(text);
  }
}
