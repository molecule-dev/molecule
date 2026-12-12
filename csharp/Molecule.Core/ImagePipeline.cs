using System.Text;
using System.Text.Json.Nodes;

namespace Molecule.Core;

public sealed record ImageOptions(string Prompt, string Size = "1024x1024", string Style = "natural", string? Model = null, string Provider = "openai", string? StylePromptModifier = null);
public sealed record ImageRequest(string Prompt, string Size, string Style, string? Model);
public sealed record GeneratedImage(string? Url = null, string? Base64 = null, string? RevisedPrompt = null);
public sealed record ImageOutcome(string? ImageUrl, string? RevisedPrompt, string Status, string? Error);
public sealed record Enhancement(string Text, bool Enhanced);
public interface IImageGenerator
{
  Task<GeneratedImage[]> Generate(ImageRequest request, CancellationToken cancel = default);
}

public sealed class ImagePipeline(Bonds bonds, ChatProviders chat)
{
  private const string Instructions = "You are an expert prompt engineer for AI image generators. Rewrite the user-supplied prompt so it produces a more striking image. Keep the subject identical; add concrete composition, lighting, lens and material direction. Respond with ONLY the rewritten prompt, no preamble.";
  public static string ApplyStyleToPrompt(string prompt, string? modifier) => string.IsNullOrWhiteSpace(modifier) ? prompt : prompt + ", " + modifier.Trim();
  public static string? DefaultResolveModel(string? brand, string provider)
  {
    if (string.IsNullOrEmpty(brand)) return null;
    if (brand.StartsWith("gpt-image", StringComparison.Ordinal) || brand.StartsWith("dall-e", StringComparison.Ordinal)) return brand;
    if (provider != "openai") return null;
    return brand == "reverie-print" ? "dall-e-3" : "gpt-image-1";
  }
  public async Task<ImageOutcome> RunImageGeneration(ImageOptions options, Func<string?, string, string?>? resolve = null, CancellationToken cancel = default)
  {
    var provider = bonds.Get<IImageGenerator>("ai-image-generation");
    if (provider == null) return new(null, null, "queued", null);
    var request = new ImageRequest(ApplyStyleToPrompt(options.Prompt, options.StylePromptModifier), options.Size, options.Style, (resolve ?? DefaultResolveModel)(options.Model, options.Provider));
    try
    {
      var first = (await provider.Generate(request, cancel)).FirstOrDefault();
      var url = first?.Url ?? (!string.IsNullOrEmpty(first?.Base64) ? "data:image/png;base64," + first.Base64 : null);
      return string.IsNullOrEmpty(url) ? new(url, first?.RevisedPrompt, "failed", "Provider returned no image") : new(url, first?.RevisedPrompt, "succeeded", null);
    }
    catch (Exception error) when (!cancel.IsCancellationRequested) { return new(null, null, "failed", error.Message); }
  }
  public async Task<Enhancement> EnhancePrompt(string prompt, string? providerName = null, string? system = null, int maxTokens = 600, double temperature = 0.7, CancellationToken cancel = default)
  {
    var provider = (string.IsNullOrEmpty(providerName) ? null : chat.GetProviderByName(providerName)) ?? chat.GetProvider();
    var fallback = new Enhancement(prompt, false);
    if (provider == null) return fallback;
    var request = new JsonObject { ["maxTokens"] = maxTokens, ["temperature"] = temperature, ["system"] = system ?? Instructions, ["messages"] = new JsonArray(new JsonObject { ["role"] = "user", ["content"] = prompt }) };
    var text = new StringBuilder();
    try
    {
      await foreach (var evt in provider.ChatAsync(request, cancel).WithCancellation(cancel))
      {
        if (evt["type"]?.ToString() == "error") return fallback;
        if (evt["type"]?.ToString() == "text") text.Append((evt["content"] ?? evt["text"])?.ToString());
      }
    }
    catch (Exception) when (!cancel.IsCancellationRequested) { return fallback; }
    var enhanced = text.ToString().Trim();
    return enhanced.Length == 0 ? fallback : new(enhanced, true);
  }
}
