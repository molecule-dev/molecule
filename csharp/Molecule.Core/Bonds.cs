using Microsoft.Extensions.DependencyInjection;

namespace Molecule.Core;

public readonly record struct BondKey(string Category, string? Name = null);

public static class BondServices
{
  public static IServiceCollection AddBond<T>(this IServiceCollection services,
      string category, T provider, string? name = null) where T : class
  {
    services.AddKeyedSingleton(new BondKey(category, name), provider);
    services.AddSingleton(new Registration(new(category, name), provider));
    return services;
  }

  public static IServiceCollection AddBondFactory<T>(this IServiceCollection services, string category, Func<IServiceProvider, T> factory, string? name = null) where T : class
  {
    var key = new BondKey(category, name);
    services.AddKeyedSingleton<T>(key, (sp, _) => factory(sp));
    services.AddSingleton(sp => new Registration(key, new BondFactory(() => sp.GetRequiredKeyedService<T>(key))));
    return services;
  }

  public static IServiceCollection AddMolecule(this IServiceCollection services)
  {
    Delegates.FacadeRegistration.AddFacades(services);
    services.AddLogging();
    services.AddSingleton<GitProviders>();
    services.AddSingleton(typeof(ClassificationProviders<>));
    services.AddSingleton(typeof(SummarizationProviders<>));
    services.AddSingleton<InboundEmails>();
    services.AddSingleton<ContentModeration>();
    services.AddSingleton<Monitoring>();
    services.AddSingleton<Uptime>();
    services.AddSingleton<DatabaseApi>();
    services.AddSingleton(sp => new ApiKeys(sp.GetRequiredService<DatabaseApi>(), sp.GetService<TimeProvider>() ?? TimeProvider.System));
    services.AddSingleton(sp => new DeviceAuthTokens(sp.GetRequiredService<DatabaseApi>(), sp.GetService<TimeProvider>() ?? TimeProvider.System));
    services.AddSingleton<Realtime>();
    services.AddSingleton<Entitlements>();
    services.AddSingleton(typeof(AgentProviders<>));
    services.AddSingleton(typeof(HostingProviders<>));
    services.AddSingleton(typeof(RagProviders<>));
    services.AddSingleton(typeof(DecisionProviders<>));
    services.AddSingleton(typeof(ProjectArchive<,>));
    services.AddSingleton<InstanceLeadership>();
    services.AddSingleton<ProcessLifecycle>();
    services.AddSingleton<UpstreamBalancer>();
    services.AddSingleton<Notifications>();
    services.AddSingleton(typeof(DeployRollout<,,,>));
    services.AddSingleton(typeof(ChannelProviders<>));
    services.AddSingleton(typeof(DeployTargets<>));
    services.AddSingleton(typeof(Wearables<>));
    services.AddSingleton(typeof(Staging<>));
    services.AddSingleton(typeof(Paracrine<>));
    services.AddSingleton<Activity>();
    services.AddSingleton<MoleculeLogger>();
    services.AddSingleton<ErrorTracking>();
    services.AddSingleton<ContentApi>();
    services.AddSingleton<AnalyticsApi>();
    services.AddSingleton<Secrets>();
    services.AddSingleton<Emails>();
    services.AddSingleton<Translation>();
    services.AddSingleton<EmailTemplates>();
    services.AddSingleton<Cache>();
    services.AddSingleton<QueueApi>();
    services.AddSingleton<Passwords>();
    services.AddSingleton<Payments>();
    services.AddSingleton<PushNotifications>();
    services.AddSingleton<ActivityCapture>();
    services.AddSingleton<RateLimits>();
    services.AddSingleton<Config>();
    services.AddSingleton<ChatProviders>();
    services.AddSingleton<AiPipelines>();
    services.AddSingleton<SemanticSearch>();
    services.AddHttpClient<BreachCheck>().ConfigurePrimaryHttpMessageHandler(() => new HttpClientHandler { UseCookies = false, AllowAutoRedirect = false });
    services.AddSingleton<ImagePipeline>();
    services.AddSingleton<ImageApi>();
    services.AddSingleton<HttpParsers>();
    services.AddSingleton<Uploads>();
    services.AddHttpClient("molecule-http").ConfigurePrimaryHttpMessageHandler(() => new HttpClientHandler { UseCookies = false });
    services.AddHttpClient("molecule-http-manual").ConfigurePrimaryHttpMessageHandler(() => new HttpClientHandler { UseCookies = false, AllowAutoRedirect = false });
    services.AddSingleton<HttpApi>();
    services.AddSingleton(sp => new Bonds(sp.GetServices<Registration>()
        .Select(r => (r.Key, r.Provider))));
    return services;
  }

  private sealed record Registration(BondKey Key, object Provider);
}

internal sealed record BondFactory(Func<object> Resolve);

public sealed partial class Bonds
{
  private readonly Dictionary<BondKey, object?> providers = [];
  private readonly Lock gate = new();

  public Bonds(IEnumerable<(BondKey Key, object Provider)> registrations)
  {
    foreach (var (key, provider) in registrations)
      providers[key] = provider;
  }

  public bool Strict { get; set; }
  public bool Verbose { get; set; }
  public void Configure(bool? strict = null, bool? verbose = null)
  {
    lock (gate)
    {
      if (strict.HasValue) Strict = strict.Value;
      if (verbose.HasValue) Verbose = verbose.Value;
    }
  }
  private readonly List<string> expected = [];
  public bool IsBonded(string category, string? name = null)
  {
    lock (gate) return providers.ContainsKey(new(category, name));
  }
  public void ExpectBond(string category)
  {
    lock (gate) if (!expected.Contains(category)) expected.Add(category);
  }
  public void UnexpectBond(string category)
  {
    lock (gate) expected.Remove(category);
  }
  public void Reset()
  {
    lock (gate) providers.Clear();
  }
  public void ValidateBonds()
  {
    lock (gate)
    {
      List<string> missing = [], named = [];
      foreach (var type in expected)
      {
        if (IsBonded(type)) continue;
        if (providers.Keys.Any(k => k.Category == type)) named.Add(type);
        else missing.Add(type);
      }
      List<string> errors = [];
      if (missing.Count > 0) errors.Add($"Missing required bond providers: {string.Join(", ", missing)}. Wire them in setupBonds() before starting the server.");
      if (named.Count > 0) errors.Add($"Bond types expected as singletons but bonded ONLY as named providers: {string.Join(", ", named)}. These ARE wired — the bug is the expectBond() call in the core package for each type, which no setupBonds() wiring can satisfy. Either drop that expectBond() (if the category is named and/or optional) or have its setProvider promote a provider to the singleton.");
      if (errors.Count > 0) throw new InvalidOperationException(string.Join(" ", errors));
    }
  }

  internal bool PromoteIfMissing(string category, object provider)
  {
    lock (gate) return providers.TryAdd(new BondKey(category), provider);
  }

  public void Bond(string category, object? provider, string? name = null)
  {
    BondKey key = new(category, name);
    lock (gate)
    {
      if (provider is null && name is null)
      {
        providers.Remove(key);
        return;
      }
      if (Strict && providers.ContainsKey(key))
      {
        var id = name is null ? category : $"{category}:{name}";
        throw new InvalidOperationException($"Provider '{id}' is already bonded. Unbond first or disable strict mode.");
      }
      providers[key] = provider;
    }
  }

  public T? Get<T>(string category, string? name = null) where T : class
  {
    object? value;
    lock (gate) value = providers.GetValueOrDefault(new(category, name));
    return (T?)Resolve(value);
  }

  private static object? Resolve(object? value)
  {
    // Let DI own singleton construction and disposal. Factory code can itself use Bonds.
    return value is BondFactory factory ? factory.Resolve() : value;
  }

  public T Require<T>(string category, string? name = null) where T : class
  {
    var provider = Get<T>(category, name);
    if (provider is not (null or "" or false or 0 or 0L or 0d or double.NaN or 0f or float.NaN)) return provider;
    throw new InvalidOperationException(name is null
        ? $"No '{category}' provider bonded. Bond one first using bond('{category}', provider)."
        : $"No '{category}:{name}' provider bonded. Bond one first using bond('{category}', '{name}', provider).");

  }

  public IReadOnlyDictionary<string, T> GetAll<T>(string category) where T : class
  {
    KeyValuePair<BondKey, object?>[] snapshot;
    lock (gate)
      snapshot = providers.Where(p => p.Key.Category == category && p.Key.Name != null).ToArray();
    return snapshot.ToDictionary(p => p.Key.Name!, p => (T)Resolve(p.Value)!);
  }

  public bool Unbond(string category, string? name = null)
  {
    lock (gate)
      return providers.Remove(new(category, name));
  }

  public void UnbondAll(string category)
  {
    lock (gate)
      foreach (var key in providers.Keys.Where(k => k.Category == category).ToArray())
        providers.Remove(key);
  }
}
