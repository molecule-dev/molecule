using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Molecule.Core;
using Npgsql;

namespace Molecule.Api;

public sealed class PgVectors(string connection, string schema = "public", string tablePrefix = "mol_vectors_", string defaultMetric = "cosine") : IVectorStore
{
  private static string Connection(string source)
  {
    if (!Uri.TryCreate(source, UriKind.Absolute, out var url) || url.Scheme is not ("postgres" or "postgresql")) return source;
    var parts = url.UserInfo.Split(':', 2);
    var settings = new NpgsqlConnectionStringBuilder { Host = url.Host, Port = url.Port <= 0 ? 5432 : url.Port, Database = Uri.UnescapeDataString(url.AbsolutePath.TrimStart('/')), Username = Uri.UnescapeDataString(parts[0]), MaxPoolSize = 5 };
    if (parts.Length == 2) settings.Password = Uri.UnescapeDataString(parts[1]);
    var mode = Microsoft.AspNetCore.WebUtilities.QueryHelpers.ParseQuery(url.Query).GetValueOrDefault("sslmode").ToString();
    if (mode.Length > 0) settings.SslMode = Enum.Parse<SslMode>(mode.Replace("-", ""), true);
    return settings.ConnectionString;
  }
  private static string Quote(string id) => "\"" + id.Replace("\"", "\"\"") + "\"";
  private static string Clean(string name) => Regex.Replace(name, "[^a-zA-Z0-9_]", "_");
  private string Registry => Quote(schema) + "." + Quote(tablePrefix + "collections");
  private string Table(string name)
  {
    var id = tablePrefix + Clean(name);
    if (Clean(name) == "collections" || System.Text.Encoding.UTF8.GetByteCount(id) > 63) throw new ArgumentException("Reserved or oversized collection name", nameof(name));
    return Quote(schema) + "." + Quote(id);
  }
  private static NpgsqlCommand Command(NpgsqlConnection db, string sql, params object?[] values)
  {
    var command = new NpgsqlCommand(sql, db);
    foreach (var value in values) command.Parameters.Add(new NpgsqlParameter { Value = value ?? DBNull.Value });
    return command;
  }
  private static async Task<int> Execute(NpgsqlConnection db, string sql, params object?[] values)
  {
    await using var cmd = Command(db, sql, values);
    return await cmd.ExecuteNonQueryAsync();
  }
  private readonly SemaphoreSlim initialize = new(1, 1);
  private volatile bool ready;
  private async Task<NpgsqlConnection> Open()
  {
    var db = new NpgsqlConnection(Connection(connection));
    try
    {
      await db.OpenAsync();
      if (!ready)
      {
        await initialize.WaitAsync();
        try
        {
          if (!ready)
          {
            await Execute(db, $"""
              CREATE EXTENSION IF NOT EXISTS vector;
              CREATE TABLE IF NOT EXISTS {Registry} (
                name text PRIMARY KEY, dimension integer NOT NULL, metric text NOT NULL DEFAULT 'cosine',
                created_at timestamptz NOT NULL DEFAULT now())
              """);
            ready = true;
          }
        }
        finally { initialize.Release(); }
      }
      return db;
    }
    catch { await db.DisposeAsync(); throw; }
  }
  private async Task<(int Dimension, string Metric)?> Metadata(NpgsqlConnection db, string name)
  {
    await using var cmd = Command(db, $"SELECT dimension,metric FROM {Registry} WHERE name=$1", name);
    await using var rows = await cmd.ExecuteReaderAsync();
    return await rows.ReadAsync() ? (rows.GetInt32(0), rows.GetString(1)) : null;
  }
  private static (string Op, string Index) Metric(string metric) => metric switch
  {
    "cosine" => ("<=>", "vector_cosine_ops"),
    "euclidean" => ("<->", "vector_l2_ops"),
    "inner_product" => ("<#>", "vector_ip_ops"),
    _ => throw new ArgumentException("Unknown vector metric", nameof(metric))
  };
  public Task CreateCollectionAsync(string name, int dimension) => CreateCollectionAsync(name, dimension, defaultMetric);
  public async Task CreateCollectionAsync(string name, int dimension, string metric = "")
  {
    await using var db = await Open();
    if (await Metadata(db, name) is { } existing)
    {
      if (existing.Dimension != dimension) throw new InvalidOperationException($"Collection \"{name}\" already exists with dimension {existing.Dimension}, not {dimension}");
      return;
    }
    if (metric.Length == 0) metric = defaultMetric;
    var table = Table(name);
    await using var transaction = await db.BeginTransactionAsync();
    await Execute(db, $"INSERT INTO {Registry} (name,dimension,metric) VALUES ($1,$2,$3)", name, dimension, metric);
    await Execute(db, $"""
      CREATE TABLE {table} (id text PRIMARY KEY,embedding vector({dimension}) NOT NULL,metadata jsonb,content text,
        created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now());
      CREATE INDEX ON {table} USING hnsw (embedding {Metric(metric).Index});
      CREATE INDEX ON {table} USING gin (metadata jsonb_path_ops)
      """);
    await transaction.CommitAsync();
  }
  public async Task DeleteCollectionAsync(string name)
  {
    await using var db = await Open();
    await using var transaction = await db.BeginTransactionAsync();
    if (await Execute(db, $"DELETE FROM {Registry} WHERE name=$1", name) > 0) await Execute(db, $"DROP TABLE IF EXISTS {Table(name)}");
    await transaction.CommitAsync();
  }
  public async Task<string[]> ListCollectionsAsync()
  {
    await using var db = await Open();
    await using var cmd = Command(db, $"SELECT name FROM {Registry} ORDER BY name");
    await using var rows = await cmd.ExecuteReaderAsync();
    List<string> names = [];
    while (await rows.ReadAsync()) names.Add(rows.GetString(0));
    return [.. names];
  }
  public async Task UpsertAsync(string collection, VectorRecord[] records)
  {
    if (records.Length == 0) return;
    await using var db = await Open();
    await using var transaction = await db.BeginTransactionAsync();
    foreach (var row in records)
      await Execute(db, $"""
        INSERT INTO {Table(collection)} (id,embedding,metadata,content) VALUES ($1,$2::vector,$3::jsonb,$4)
        ON CONFLICT (id) DO UPDATE SET embedding=EXCLUDED.embedding,metadata=EXCLUDED.metadata,content=EXCLUDED.content,updated_at=now()
        """, row.Id, JsonSerializer.Serialize(row.Embedding), row.Metadata?.ToJsonString(), row.Content);
    await transaction.CommitAsync();
  }
  private static VectorRecord Read(NpgsqlDataReader rows) => new(rows.GetString(0), JsonSerializer.Deserialize<double[]>(rows.GetString(1))!,
    rows.IsDBNull(2) ? null : JsonNode.Parse(rows.GetString(2))!.AsObject(), rows.IsDBNull(3) ? null : rows.GetString(3));
  public async Task<VectorMatch[]> QueryAsync(VectorQuery query)
  {
    await using var db = await Open();
    var meta = await Metadata(db, query.Collection) ?? throw new InvalidOperationException($"Collection \"{query.Collection}\" does not exist");
    var distance = $"embedding {Metric(meta.Metric).Op} $1::vector";
    List<object> values = [JsonSerializer.Serialize(query.Embedding)];
    List<string> conditions = [];
    foreach (var f in query.Filter ?? [])
    {
      var path = $"(metadata->>'{Clean(f.Field)}')";
      var param = "$" + (values.Count + 1);
      if (f.Operator == "in")
      {
        values.Add(f.Value.AsArray().Select(v => v?.ToString() ?? "null").ToArray());
        conditions.Add($"{path}=ANY({param})");
        continue;
      }
      var op = f.Operator switch { "eq" => "=", "ne" => "!=", "gt" => ">", "gte" => ">=", "lt" => "<", "lte" => "<=", _ => throw new InvalidOperationException($"Unsupported filter operator: \"{f.Operator}\"") };
      var cast = f.Operator is "eq" or "ne" ? "" : "::numeric";
      conditions.Add($"{path}{cast} {op} {param}{cast}");
      values.Add(f.Value.ToString());
    }
    var where = conditions.Count > 0 ? "WHERE " + string.Join(" AND ", conditions) : "";
    var limit = query.TopK < 1 ? 10 : Math.Min(10000, query.TopK);
    await using var cmd = Command(db, $"SELECT id,embedding::text,metadata,content,{distance} FROM {Table(query.Collection)} {where} ORDER BY {distance} LIMIT {limit}", [.. values]);
    await using var rows = await cmd.ExecuteReaderAsync();
    List<VectorMatch> results = [];
    while (await rows.ReadAsync())
    {
      var d = rows.GetDouble(4);
      var score = meta.Metric switch { "cosine" => 1 - d, "euclidean" => 1 / (1 + d), _ => -d };
      if (score < query.MinScore) continue;
      results.Add(new(Read(rows), score));
    }
    return [.. results];
  }
  public async Task<VectorRecord[]> FetchAsync(string collection, string[] ids)
  {
    await using var db = await Open();
    if (ids.Length == 0) return [];
    await using var cmd = Command(db, $"SELECT id,embedding::text,metadata,content FROM {Table(collection)} WHERE id=ANY($1)", (object)ids);
    await using var rows = await cmd.ExecuteReaderAsync();
    List<VectorRecord> result = [];
    while (await rows.ReadAsync()) result.Add(Read(rows));
    return [.. result];
  }
  public async Task DeleteAsync(string collection, string[] ids)
  {
    await using var db = await Open();
    if (ids.Length > 0) await Execute(db, $"DELETE FROM {Table(collection)} WHERE id=ANY($1)", (object)ids);
  }
}
