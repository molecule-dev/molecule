using System.Globalization;
using System.Text.RegularExpressions;

namespace Molecule.Core;

public abstract class PromotedProviders<T> where T : class
{
  private readonly Bonds bonds;
  private readonly string category;
  private readonly string missing;
  private T? promoted;
  private readonly object gate = new();
  protected PromotedProviders(Bonds bonds, string category, string missing)
  {
    this.bonds = bonds;
    this.category = category;
    this.missing = missing;
    bonds.ExpectBond(category);
  }
  public void SetProvider(T provider)
  {
    lock (gate) { bonds.Bond(category, provider); promoted = null; }
  }
  public void SetProvider(string name, T provider)
  {
    lock (gate)
    {
      bonds.Bond(category, provider, name);
      if (bonds.PromoteIfMissing(category, provider)) promoted = provider;
    }
  }
  public T? GetProvider()
  {
    lock (gate)
    {
      var single = bonds.Get<T>(category);
      if (category == "ai-agents" && single != null && ReferenceEquals(single, promoted) && GetAllProviders().Count > 1) return null;
      if (single != null || category == "channel") return single;
      var named = GetAllProviders();
      return named.Count == 1 ? named.Values.Single() : null;
    }
  }
  public T? GetProviderByName(string name) => bonds.Get<T>(category, name);
  public bool HasProvider(string? name = null) => string.IsNullOrEmpty(name) ? GetProvider() != null : bonds.IsBonded(category, name);
  public IReadOnlyDictionary<string, T> GetAllProviders() => bonds.GetAll<T>(category);
  public T RequireProvider() => GetProvider() ?? throw new InvalidOperationException(category == "ai-agents" && GetAllProviders().Count > 1 ? "Multiple named AI agents providers are bonded and no default was set. Use getProviderByName(name) to select one." : missing);
}

public sealed class ClassificationProviders<T>(Bonds bonds) : PromotedProviders<T>(bonds, "ai-classification", "AI classification provider not configured. Bond an ai-classification provider first.") where T : class;
public sealed class SummarizationProviders<T>(Bonds bonds) : PromotedProviders<T>(bonds, "ai-summarization", "AI summarization provider not configured. Bond an AI summarization provider first.") where T : class;
public sealed class DecisionProviders<T>(Bonds bonds) : PromotedProviders<T>(bonds, "ai-decisions", "AI decisions provider not configured. Bond an ai-decisions provider (Laya, Jev or the LLM bond) first.") where T : class;
public sealed class RagProviders<T>(Bonds bonds) : PromotedProviders<T>(bonds, "ai-rag", "AI RAG provider not configured. Bond an ai-rag provider first.") where T : class;
public sealed class ChannelProviders<T>(Bonds bonds) : PromotedProviders<T>(bonds, "channel", "Channel provider not configured. Bond a channel provider first.") where T : class
{
  public T RequireProviderByName(string name) => GetProviderByName(name) ?? throw new InvalidOperationException($"Channel provider \"{name}\" not configured. Bond it first.");
}

public sealed class DeployTargets<T>(Bonds bonds) where T : class
{
  public const string Category = "deploy-target";
  public void SetProvider(string name, T provider) => bonds.Bond(Category, provider, name);
  public T? GetProvider(string name) => bonds.Get<T>(Category, name);
  public bool HasProvider(string name) => bonds.IsBonded(Category, name);
  public T RequireProvider(string name) => GetProvider(name) ?? throw new InvalidOperationException($"No deploy target is bonded as '{name}'. Bond one with setProvider('{name}', provider).");
  public IReadOnlyDictionary<string, T> ListProviders() => bonds.GetAll<T>(Category);
}

public sealed class Wearables<T>(Bonds bonds) where T : class
{
  public void SetProvider(string name, T provider) => bonds.Bond("wearable", provider, name);
  public T? GetOptionalProvider(string name) => bonds.Get<T>("wearable", name);
  public bool HasProvider(string name) => bonds.IsBonded("wearable", name);
  public T GetProvider(string name) => GetOptionalProvider(name) ?? throw new InvalidOperationException($"Wearable provider '{name}' not configured. Call setProvider('{name}', provider) first.");
  public string[] ListProviders() => bonds.GetAll<T>("wearable").Keys.ToArray();
}

public interface IGitProvider { string Id { get; } }
public sealed class GitProviders
{
  private readonly Dictionary<string, IGitProvider> providers = new(StringComparer.Ordinal);
  private readonly Lock gate = new();
  public GitProviders(IEnumerable<IGitProvider>? installed = null)
  {
    if (installed != null) foreach (var provider in installed) RegisterGitProvider(provider);
  }
  public void RegisterGitProvider(IGitProvider provider) { lock (gate) providers[provider.Id] = provider; }
  public IGitProvider? GetGitProvider(string id) { lock (gate) return providers.GetValueOrDefault(id); }
  public bool HasGitProvider(string id) { lock (gate) return providers.ContainsKey(id); }
  public void ClearGitProviders() { lock (gate) providers.Clear(); }
  public IGitProvider[] ListGitProviders() { lock (gate) return providers.Values.OrderBy(p => p.Id, StringComparer.Create(CultureInfo.GetCultureInfo("en-US"), false)).ToArray(); }
  public IGitProvider RequireGitProvider(string id)
  {
    lock (gate)
    {
      if (providers.TryGetValue(id, out var provider)) return provider;
      var hint = providers.Count == 0 ? "None are wired — call registerGitProvider() in setupBonds()." : $"Wired: {string.Join(", ", providers.Keys.Order(StringComparer.Ordinal))}.";
      throw new InvalidOperationException($"No git provider is wired for \"{id}\". " + hint);
    }
  }
}

public sealed class Staging<T>(Bonds bonds) where T : class
{
  public void SetProvider(T provider) => bonds.Bond("staging", provider);
  public T? GetProvider() => bonds.Get<T>("staging");
  public bool HasProvider() => bonds.IsBonded("staging");
  public static string BranchToSlug(string branch, int maxLength = 40)
  {
    var slug = branch.ToLowerInvariant();
    if (slug.StartsWith("refs/heads/", StringComparison.Ordinal)) slug = slug[11..];
    slug = Regex.Replace(slug, "[^a-z0-9]+", "-").Trim('-');
    var end = maxLength < 0 ? Math.Max(0, slug.Length + maxLength) : Math.Min(maxLength, slug.Length);
    return slug[..end].TrimEnd('-');
  }
}

public sealed class Paracrine<T>(Bonds bonds) where T : class
{
  public const string Category = "paracrine";
  public const string Broadcast = "*";
  public static readonly Regex AgentId = new(@"^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,127}\z", RegexOptions.CultureInvariant);
  public static bool IsParacrineAgentId(object? value) => value is string text && AgentId.IsMatch(text);
  public void SetProvider(T provider) => bonds.Bond(Category, provider);
  public T? GetProvider() => bonds.Get<T>(Category);
  public bool HasProvider() => bonds.IsBonded(Category);
  public T RequireProvider() => GetProvider() ?? throw new InvalidOperationException("No paracrine store is bonded. Bond one with setProvider(provider) — @molecule/api-paracrine-file is the zero-config local one.");
}

public sealed class AgentProviders<T>(Bonds bonds) : PromotedProviders<T>(bonds, "ai-agents", "AI agents provider not configured. Bond an ai-agents provider first.") where T : class;
public sealed class HostingProviders<T>(Bonds bonds) : PromotedProviders<T>(bonds, "model-hosting", "Model hosting provider not configured. Bond a model-hosting provider (Cloud Run, Modal, RunPod, Koyeb or Docker) first.") where T : class;

public sealed record EndpointScaling(double MinInstances, double MaxInstances, double IdleTimeoutSeconds);
public sealed record Accelerator(string Kind, double MinVramGb = 0);
public sealed record ModelEndpointSpec(string Name, string Image, double Port, string HealthPath, EndpointScaling Scaling, Accelerator Accelerator, string Access, bool ServerEnforcesAuth = false);
public sealed record HostingCapabilities(bool ScaleToZero, double[] IdleTimeoutRange, string[] Accelerators, bool PlatformAuth);
public static class ModelHosting
{
  public const string EndpointNamePattern = @"^[a-z][a-z0-9-]{0,48}[a-z0-9]\z";
  public static void AssertDeployable(ModelEndpointSpec spec, HostingCapabilities capabilities, string providerName)
  {
    void Fail(string why) => throw new ArgumentException($"model-hosting ({providerName}): {why}");
    if (!Regex.IsMatch(spec.Name, EndpointNamePattern)) Fail($"name \"{spec.Name}\" must be 2–50 lowercase letters, digits or \"-\", starting with a letter");
    if (string.IsNullOrWhiteSpace(spec.Image)) Fail("image is required");
    if (!double.IsInteger(spec.Port) || spec.Port is < 1 or > 65535) Fail($"port {spec.Port.ToString(CultureInfo.InvariantCulture)} is not a valid port");
    if (spec.HealthPath?.StartsWith('/') != true) Fail("healthPath must start with \"/\"");
    var (min, max, idle) = spec.Scaling;
    if (!double.IsInteger(min) || min < 0) Fail("scaling.minInstances must be ≥ 0");
    if (!double.IsInteger(max) || max < Math.Max(1, min)) Fail("scaling.maxInstances must be ≥ 1 and ≥ minInstances");
    if (min == 0 && !capabilities.ScaleToZero) Fail("this provider cannot scale to zero — set scaling.minInstances ≥ 1");
    var range = capabilities.IdleTimeoutRange;
    if (idle < range[0] || idle > range[1]) Fail(FormattableString.Invariant($"scaling.idleTimeoutSeconds must be between {range[0]} and {range[1]} here"));
    if (spec.Accelerator.Kind == "cpu" && !capabilities.Accelerators.Contains("cpu")) Fail("this provider has no CPU-only instances — ask for a GPU");
    if (spec.Accelerator.Kind == "gpu")
    {
      if (!(spec.Accelerator.MinVramGb > 0)) Fail("accelerator.minVramGb must be > 0");
      if (!capabilities.Accelerators.Any(a => a != "cpu")) Fail("this provider has no GPUs");
    }
    if (spec.Access == "private" && !capabilities.PlatformAuth && !spec.ServerEnforcesAuth) Fail("access \"private\" needs serverEnforcesAuth: true here — this provider has no endpoint auth of its own, so the model server must check a key you pass in secretEnv");
  }
}
