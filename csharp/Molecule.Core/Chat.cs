using System.Text.Json.Nodes;

namespace Molecule.Core;

public interface IChatProvider
{
  string Name { get; }
  ImageTokenEstimate EstimateImageInputTokens(ImageInputSize image) => new(false);
  IAsyncEnumerable<JsonObject> ChatAsync(JsonObject options, CancellationToken cancel = default);
}

public sealed record ImageInputSize(string Model, string MediaType);
public sealed record ImageTokenEstimate(bool Known, double? UpperBoundTokens = null);
public sealed record AiUpstreamError(string? Type = null, string? Message = null);
public sealed record AiRateLimitEvent(
  string Provider,
  string Model,
  int Status,
  int Attempt,
  bool WillRetry,
  int RetryInMs,
  int? RetryAfterSeconds = null,
  AiUpstreamError? UpstreamError = null);
public sealed record AiStreamStallEvent(
  string Provider,
  string Model,
  string Phase,
  long StallMs,
  int Attempt,
  bool WillRetry,
  int StreamedChars,
  int KeepAlives);
public sealed record ChatCallHooks(
  Action<AiRateLimitEvent>? OnProviderWait = null,
  Action<int, string>? OnProviderHttpError = null);

public sealed class ChatProviders(Bonds bonds)
{
  private readonly Lock gate = new();
  private IChatProvider? promoted;
  public void SetProvider(IChatProvider provider)
  {
    lock (gate)
    {
      bonds.Bond("ai", provider);
      promoted = null;
    }
  }
  public void SetProvider(string name, IChatProvider provider)
  {
    lock (gate)
    {
      bonds.Bond("ai", provider, name);
      if (!bonds.IsBonded("ai"))
      {
        bonds.Bond("ai", provider);
        promoted = provider;
      }
    }
  }
  public IChatProvider? GetProvider()
  {
    lock (gate)
    {
      var singleton = bonds.Get<IChatProvider>("ai");
      if (singleton is not null && !ReferenceEquals(singleton, promoted)) return singleton;
      var named = GetAllProviders();
      if (named.Count > 1) return null;
      return singleton ?? named.Values.SingleOrDefault();
    }
  }
  public IChatProvider? GetProviderByName(string name) => bonds.Get<IChatProvider>("ai", name);
  public IReadOnlyDictionary<string, IChatProvider> GetAllProviders() => bonds.GetAll<IChatProvider>("ai");
  public bool HasProvider(string? name = null) => string.IsNullOrEmpty(name) ? GetProvider() != null : bonds.IsBonded("ai", name);
  public IChatProvider RequireProvider() => GetProvider() ?? throw new InvalidOperationException(GetAllProviders().Count > 1
    ? "Multiple named AI providers are bonded and no default was set. Use getProviderByName(name) to select one."
    : "AI provider not configured. Bond an AI provider first.");
  public static ImageTokenEstimate EstimateImageInputTokens(IChatProvider? provider, ImageInputSize image)
  {
    var result = provider?.EstimateImageInputTokens(image);
    return result is { Known: true, UpperBoundTokens: double bound } && double.IsFinite(bound) && bound >= 0 ? result : new(false);
  }
}
