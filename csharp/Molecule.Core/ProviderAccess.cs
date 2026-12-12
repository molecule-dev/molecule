namespace Molecule.Core;

/// <summary>A typed view of a provider category shared with the host's bond registry.</summary>
public sealed class ProviderAccess<T> where T : class
{
  private readonly Bonds bonds;
  public string Category { get; }
  private readonly string missing;
  private readonly bool named;

  public ProviderAccess(Bonds bonds, string category, string missing, bool named = false, bool required = true)
  {
    this.bonds = bonds;
    Category = category;
    this.missing = missing;
    this.named = named;
    if (required) bonds.ExpectBond(category);
  }

  private string? Name(string? name) => named ? name : null;
  public void SetProvider(T provider, string? name = null) => bonds.Bond(Category, provider, Name(name));
  public T? GetProvider(string? name = null) => bonds.Get<T>(Category, Name(name));
  public bool HasProvider(string? name = null) => bonds.IsBonded(Category, Name(name));
  public T RequireProvider(string? name = null)
  {
    try { return bonds.Require<T>(Category, Name(name)); }
    catch (InvalidOperationException error)
    {
      throw new InvalidOperationException(Name(name) is null ? missing : $"{missing} (named provider: '{name}')", error);
    }
  }
}

public static class CoreProviders
{
  public static ProviderAccess<T> For<T>(this Bonds registry, string package) where T : class =>
      package switch
      {
        "@molecule/api-agent-run" => new(registry, "agent-runtime", "Agent runtime provider not configured. Bond an agent-runtime provider first (e.g. @molecule/api-agent-runtime-claude-code)."),
        "@molecule/api-ocr" => new(registry, "ocr", "OCR provider not configured. Bond an ocr provider first (e.g. @molecule/api-ocr-llm)."),
        "@molecule/api-web-search" => new(registry, "web-search", "Web search provider not configured. Bond a web-search provider first (e.g. @molecule/api-web-search-brave)."),
        "@molecule/api-code-sandbox" => new(registry, "code-sandbox", "Code sandbox provider not configured. Bond a code-sandbox provider first.", true),
        "@molecule/api-ai-embeddings" => Ai<T>(registry, "ai-embeddings", "AIEmbeddings"),
        "@molecule/api-ai-image-generation" => Ai<T>(registry, "ai-image-generation", "AIImageGeneration"),
        "@molecule/api-ai-speech" => Ai<T>(registry, "ai-speech", "AISpeech"),
        "@molecule/api-ai-translation" => Ai<T>(registry, "ai-translation", "AITranslation"),
        "@molecule/api-ai-vector-store" => Ai<T>(registry, "ai-vector-store", "AIVectorStore"),
        "@molecule/api-ai-video-generation" => Ai<T>(registry, "ai-video-generation", "AIVideoGeneration"),
        _ => throw new ArgumentException($"Unknown provider package {package}", nameof(package))
      };

  private static ProviderAccess<T> Ai<T>(Bonds registry, string category, string label) where T : class =>
      new(registry, category, $"{label} provider not configured. Bond a {category} provider first.");
}
