using Amazon.S3;
using Molecule.Core;
using Molecule.Core.Delegates;

namespace Molecule.Api;

internal static class DataBonds
{
  public static void RegisterDataServices(this IServiceCollection services, IConfiguration config, IReadOnlyCollection<string> packages)
  {
    services.AddHttpClient("data-bonds").ConfigurePrimaryHttpMessageHandler(() => new HttpClientHandler { AllowAutoRedirect = false });
    HttpClient Client(IServiceProvider sp, string url)
    {
      var client = sp.GetRequiredService<IHttpClientFactory>().CreateClient("data-bonds");
      client.BaseAddress = new Uri(url.TrimEnd('/') + "/");
      return client;
    }
    if (packages.Contains("@molecule/api-search-meilisearch"))
      services.AddBondFactory<ISearchProvider>("search", sp =>
      {
        var client = Client(sp, config["MEILISEARCH_URL"] ?? "http://localhost:7700");
        if (config["MEILISEARCH_API_KEY"] is { Length: > 0 } key) client.DefaultRequestHeaders.Authorization = new("Bearer", key);
        return new Meilisearch(client);
      });
    if (packages.Contains("@molecule/api-search-typesense"))
      services.AddBondFactory<ISearchProvider>("search", sp =>
      {
        var url = config["TYPESENSE_URL"] ?? $"{config["TYPESENSE_PROTOCOL"] ?? "http"}://{config["TYPESENSE_HOST"] ?? "localhost"}:{config["TYPESENSE_PORT"] ?? "8108"}";
        var client = Client(sp, url);
        client.DefaultRequestHeaders.TryAddWithoutValidation("X-TYPESENSE-API-KEY", config["TYPESENSE_API_KEY"] ?? "");
        return new Typesense(client);
      });
    if (packages.Contains("@molecule/api-ai-vector-store-pinecone")) services.AddBondFactory<IVectorStore>("ai-vector-store", sp => new Pinecone(sp.GetRequiredService<IHttpClientFactory>().CreateClient("molecule-http-manual"), config["PINECONE_API_KEY"] ?? ""));
    if (packages.Contains("@molecule/api-ai-vector-store-memory")) services.AddBondFactory<IVectorStore>("ai-vector-store", _ => new MemoryVectors());
    if (packages.Contains("@molecule/api-ai-vector-store-pgvector")) services.AddBondFactory<IVectorStore>("ai-vector-store", _ => new PgVectors(config.GetConnectionString("Vectors") ?? config.GetConnectionString("Database") ?? config.Required("DATABASE_URL"), config["PGVECTOR_SCHEMA"] ?? "public", config["PGVECTOR_PREFIX"] ?? "mol_vectors_"));
    if (packages.Contains("@molecule/api-ai-vector-store-chroma"))
      services.AddBondFactory<IVectorStore>("ai-vector-store", sp =>
      {
        var client = Client(sp, config["CHROMA_URL"] ?? "http://localhost:8000");
        if (config["CHROMA_API_KEY"] is { Length: > 0 } key) client.DefaultRequestHeaders.Authorization = new("Bearer", key);
        return new Chroma(client, config["CHROMA_COLLECTION_PREFIX"] ?? "mol_");
      });
    if (packages.Contains("@molecule/api-uploads-s3"))
    {
      services.AddSingleton<IAmazonS3>(_ =>
      {
        var endpoint = config["AWS_S3_ENDPOINT"] ?? config["AWS_ENDPOINT_URL_S3"];
        var region = config["AWS_S3_REGION"] ?? config["AWS_REGION"] ?? "us-east-1";
        var settings = new AmazonS3Config { ForcePathStyle = config["AWS_S3_FORCE_PATH_STYLE"] is "1" or "true" };
        if (endpoint != null) { settings.ServiceURL = endpoint; settings.AuthenticationRegion = region; }
        else settings.RegionEndpoint = Amazon.RegionEndpoint.GetBySystemName(region);
        return config["AWS_ACCESS_KEY_ID"] is { Length: > 0 } id ? new AmazonS3Client(id, config.Required("AWS_SECRET_ACCESS_KEY"), settings) : new AmazonS3Client(settings);
      });
      services.AddBondFactory<IUploads>("uploads", sp => new S3Uploads(sp.GetRequiredService<IAmazonS3>(), config["AWS_S3_BUCKET"] ?? config.Required("BUCKET_NAME")));
    }
  }
}
