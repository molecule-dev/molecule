using System.Text.Json.Nodes;

namespace Molecule.Core;

public interface IModelEmbeddings : IEmbeddingProvider
{
  Task<double[][]> Embed(string[] input, string model);
  Task<double[]> Embed(string input, string model);
}

public sealed record SemanticDocument(string Id, string Text, JsonObject? Metadata = null);
public sealed record IndexResult(int Indexed, int Dimension);
public sealed record SemanticHit(string Id, double Score, JsonObject? Metadata, string? Content);

public sealed class SemanticSearch(Bonds registry)
{
  private IEmbeddingProvider Embeddings => registry.For<IEmbeddingProvider>("@molecule/api-ai-embeddings").RequireProvider();
  private IVectorStore Vectors => registry.For<IVectorStore>("@molecule/api-ai-vector-store").RequireProvider();
  private static IModelEmbeddings WithModel(IEmbeddingProvider provider) => provider as IModelEmbeddings ?? throw new NotSupportedException("The selected embeddings provider does not support model selection.");

  public async Task<IndexResult> IndexDocuments(string collection, SemanticDocument[] documents, string? model = null)
  {
    if (documents.Length == 0) return new(0, 0);
    var embeddings = Embeddings;
    var vectors = Vectors;
    var texts = documents.Select(d => d.Text).ToArray();
    var values = string.IsNullOrEmpty(model) ? await embeddings.EmbedDocuments(texts) : await WithModel(embeddings).Embed(texts, model);
    var dimension = values[0].Length;
    if (!(await vectors.ListCollectionsAsync()).Contains(collection))
      await vectors.CreateCollectionAsync(collection, dimension, "cosine");
    await vectors.UpsertAsync(collection, documents.Select((d, i) => new VectorRecord(d.Id, values[i], d.Metadata, d.Text)).ToArray());
    return new(documents.Length, dimension);
  }

  public async Task<SemanticHit[]> Search(string collection, string query, int topK = 10, VectorFilter[]? filter = null, double? minScore = null, string? model = null)
  {
    var embeddings = Embeddings;
    var vectors = Vectors;
    var embedding = string.IsNullOrEmpty(model) ? await embeddings.EmbedQuery(query) : await WithModel(embeddings).Embed(query, model);
    var results = await vectors.QueryAsync(new(collection, embedding, topK, minScore, filter));
    return results.Select(r => new SemanticHit(r.Record.Id, r.Score, r.Record.Metadata, r.Record.Content)).ToArray();
  }
  public Task RemoveDocuments(string collection, string[] ids) => Vectors.DeleteAsync(collection, ids);
}
