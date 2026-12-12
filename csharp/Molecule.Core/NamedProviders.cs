using System.Globalization;
using System.Text.RegularExpressions;

namespace Molecule.Core;

public abstract class PromotedProviders<T> where T : class
{
  private readonly Bonds bonds;
  private readonly string category;
  private readonly string missing;
  protected PromotedProviders(Bonds bonds, string category, string missing)
  {
    this.bonds = bonds;
    this.category = category;
    this.missing = missing;
    bonds.ExpectBond(category);
  }
  public void SetProvider(T provider) => bonds.Bond(category, provider);
  public void SetProvider(string name, T provider)
  {
    bonds.Bond(category, provider, name);
    bonds.PromoteIfMissing(category, provider);
  }
  public T? GetProvider()
  {
    var single = bonds.Get<T>(category);
    if (single != null || category == "channel") return single;
    var named = GetAllProviders();
    return named.Count == 1 ? named.Values.Single() : null;
  }
  public T? GetProviderByName(string name) => bonds.Get<T>(category, name);
  public bool HasProvider(string? name = null) => string.IsNullOrEmpty(name) ? GetProvider() != null : bonds.IsBonded(category, name);
  public IReadOnlyDictionary<string, T> GetAllProviders() => bonds.GetAll<T>(category);
  public T RequireProvider() => GetProvider() ?? throw new InvalidOperationException(missing);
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
