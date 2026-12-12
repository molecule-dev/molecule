using System.Text.Json.Nodes;

namespace Molecule.Core;

public interface IEmbeddingProvider
{
  Task<double[][]> EmbedDocuments(string[] documents);
  Task<double[]> EmbedQuery(string query);
}
public sealed record ChunkOptions(int MaxChars = 1000, int Overlap = 200, bool PreferParagraphs = true);
public sealed record RetrievalHit(string Id, string Text, double Score, JsonObject? Metadata);
public sealed record GroundedAnswer(string Answer, RetrievalHit[] Sources, int? ContextTokens = null);
public sealed partial class AiPipelines
{
  private Bonds Registry => registry ?? throw new InvalidOperationException("Bind the pipeline to a provider registry.");
  private IEmbeddingProvider Embeddings => Registry.For<IEmbeddingProvider>("@molecule/api-ai-embeddings").RequireProvider();
  private IVectorStore Vectors => Registry.For<IVectorStore>("@molecule/api-ai-vector-store").RequireProvider();

  public static string[] ChunkText(string text, ChunkOptions? options = null)
  {
    var (size, overlap, paragraphs) = options ?? new();
    if (text.Length <= size) return [text];
    if (size <= 0) return [];
    List<string> chunks = [];
    for (int cursor = 0; cursor < text.Length;)
    {
      int end = (int)Math.Min((long)cursor + size, text.Length);
      if (end < text.Length)
      {
        var prefix = text.AsSpan(0, Math.Min(text.Length, end + 2));
        int paragraph = paragraphs ? prefix.LastIndexOf("\n\n") : -1;
        int sentence = Math.Max(prefix.LastIndexOf(". "), Math.Max(prefix.LastIndexOf("! "), prefix.LastIndexOf("? ")));
        if (paragraph > cursor + size / 2.0) end = paragraph;
        else if (sentence > cursor + size / 2.0) end = sentence + 1;
      }
      var chunk = text[cursor..end].Trim();
      if (chunk.Length > 0) chunks.Add(chunk);
      if (end == text.Length) break;
      cursor = (int)Math.Min(text.Length, Math.Max((long)end - overlap, cursor + 1));
    }
    return chunks.ToArray();
  }
  public async Task<string[]> IndexDocument(string collection, string documentId, string text, JsonObject? metadata = null, ChunkOptions? chunking = null)
  {
    var embeddings = Embeddings;
    var vectors = Vectors;
    var chunks = ChunkText(text, chunking);
    if (chunks.Length == 0) return [];
    var list = await embeddings.EmbedDocuments(chunks);
    var records = chunks.Select((chunk, i) =>
    {
      var tags = metadata?.DeepClone().AsObject() ?? new JsonObject();
      tags["document_id"] = documentId; tags["chunk_index"] = i;
      return new VectorRecord($"{documentId}::{i}", list[i], tags, chunk);
    }).ToArray();
    await vectors.UpsertAsync(collection, records);
    return records.Select(r => r.Id).ToArray();
  }
  public Task DeleteDocument(string collection, string documentId, int maxChunks = 1000) => Vectors.DeleteAsync(collection, Enumerable.Range(0, Math.Max(0, maxChunks)).Select(i => $"{documentId}::{i}").ToArray());
  public async Task<RetrievalHit[]> Retrieve(string collection, string query, int topK = 5, VectorFilter[]? filter = null)
  {
    var embeddings = Embeddings;
    var vectors = Vectors;
    var hits = await vectors.QueryAsync(new(collection, await embeddings.EmbedQuery(query), topK, Filter: filter));
    return hits.Select(hit => new RetrievalHit(hit.Record.Id, hit.Record.Content ?? "", hit.Score, hit.Record.Metadata)).ToArray();
  }
  public async Task<GroundedAnswer> AnswerQuestion(string collection, string question, int topK = 5, VectorFilter[]? filter = null, string? promptTemplate = null, string? model = null, double temperature = 0.2, CancellationToken cancel = default)
  {
    var sources = await Retrieve(collection, question, topK, filter);
    if (sources.Length == 0) return new("I don't know based on the provided sources.", []);
    var context = string.Join("\n\n", sources.Select((s, i) => $"[{i + 1}] {s.Text}"));
    var prompt = Fill(promptTemplate ?? Template("DEFAULT_GROUND_PROMPT"), ("CONTEXT", context), ("QUESTION", question));
    var answer = await Ask(prompt, model, temperature, cancel);
    return new(answer, sources, (int)Math.Floor(context.Length / 4d + 0.5));
  }
}
