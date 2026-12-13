using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Core;

public sealed record SqlResult(JsonArray Rows, long? RowCount, JsonArray? Fields = null);
public sealed record SqlPoolStats(int Total, int Idle, int Waiting);
public sealed record SqlCapability(string Support, string? Note = null);
public sealed record SqlCompatibilityIssue(string Kind, string Feature, string Detail, string Statement, string? Source, string Message);
public interface ISqlConnection : IAsyncDisposable
{
  Task<SqlResult> Query(string text, params object?[] values);
}
public interface ISqlTransaction : ISqlConnection
{
  Task Commit();
  Task Rollback();
}
public interface ISqlPool : IDatabaseProbe
{
  Task<SqlResult> Query(string text, params object?[] values);
  async Task IDatabaseProbe.Query(string text) => await Query(text, []);
  Task<ISqlConnection> Connect();
  Task<ISqlTransaction> Transaction() => throw new InvalidOperationException("withTransaction(): the bonded database has no interactive transactions (Cloudflare D1). Group the writes into one batch instead.");
  Task End();
  SqlPoolStats? Stats() => null;
}
public sealed record MigrationOptions(string? Namespace = null, string[]? LegacyDirectories = null);
public delegate Func<Task> MigratorFactory(string directory, MigrationOptions? options);
public sealed record MutationResult(JsonObject? Data, long Affected);
public interface IDataStore
{
  Task<JsonObject?> FindById(string table, object id);
  Task<JsonObject?> FindOne(string table, JsonElement where);
  Task<JsonArray> FindMany(string table, JsonElement options = default);
  Task<long> Count(string table, JsonElement where = default);
  Task<MutationResult> Create(string table, JsonObject data);
  Task<MutationResult> UpdateById(string table, object id, JsonObject data);
  Task<MutationResult> UpdateMany(string table, JsonElement where, JsonObject data);
  Task<MutationResult> DeleteById(string table, object id);
  Task<MutationResult> DeleteMany(string table, JsonElement where);
}

public sealed class DatabaseApi(Bonds registry) : IDataStore
{
  readonly ProviderAccess<ISqlPool> pool = new(registry, "database", "Database pool not configured. Call setPool() first.");
  readonly ProviderAccess<IDataStore> store = new(registry, "datastore", "DataStore not configured. Call setStore() first.");
  readonly ProviderAccess<MigratorFactory> migrator = new(registry, "database-migrator", "Database migrator not configured. Call setMigrator() first.", required: false);
  readonly AsyncLocal<ISqlTransaction?> active = new();
  public ISqlTransaction? GetActiveTransaction() => active.Value;
  public void SetPool(ISqlPool provider) => pool.SetProvider(provider);
  public ISqlPool GetPool() => pool.RequireProvider();
  public bool HasPool() => pool.HasProvider();
  public void SetStore(IDataStore provider) => store.SetProvider(provider);
  public IDataStore GetStore() => store.RequireProvider();
  public bool HasStore() => store.HasProvider();
  public void SetMigrator(MigratorFactory factory) => migrator.SetProvider(factory);
  public MigratorFactory GetMigrator() => migrator.RequireProvider();
  public bool HasMigrator() => migrator.HasProvider();
  public Task RunMigrations(string directory, MigrationOptions? options = null) => GetMigrator()(directory, options)();
  public Task<SqlResult> Query(string text, params object?[] values) => GetPool().Query(text, values);
  public Task<ISqlConnection> Connect() => GetPool().Connect();
  public Task End() => GetPool().End();
  public async Task<T> WithTransaction<T>(Func<Task<T>> work)
  {
    if (active.Value != null) return await work();
    var tx = await GetPool().Transaction();
    T value;
    try
    {
      active.Value = tx;
      try { value = await work(); } finally { active.Value = null; }
    }
    catch (Exception error)
    {
      try { await tx.Rollback(); }
      catch (Exception rollback) { throw new AggregateException("withTransaction(): the work failed and so did the rollback", error, rollback); }
      throw;
    }
    await tx.Commit();
    return value;
  }
  public Task<JsonObject?> FindById(string table, object id) => GetStore().FindById(table, id);
  public Task<JsonObject?> FindOne(string table, JsonElement where)
  {
    QueryGuards.AssertWhereConditions(where, "findOne");
    return GetStore().FindOne(table, where);
  }
  public Task<JsonArray> FindMany(string table, JsonElement options = default)
  {
    QueryGuards.AssertFindManyOptions(options);
    return GetStore().FindMany(table, options);
  }
  public Task<long> Count(string table, JsonElement where = default)
  {
    QueryGuards.AssertOptionalWhereConditions(where);
    return GetStore().Count(table, where);
  }
  public Task<MutationResult> Create(string table, JsonObject data) => GetStore().Create(table, data);
  public Task<MutationResult> UpdateById(string table, object id, JsonObject data) => GetStore().UpdateById(table, id, data);
  public Task<MutationResult> UpdateMany(string table, JsonElement where, JsonObject data)
  {
    QueryGuards.AssertWhereConditions(where, "updateMany");
    return GetStore().UpdateMany(table, where, data);
  }
  public Task<MutationResult> DeleteById(string table, object id) => GetStore().DeleteById(table, id);
  public Task<MutationResult> DeleteMany(string table, JsonElement where)
  {
    QueryGuards.AssertWhereConditions(where, "deleteMany");
    return GetStore().DeleteMany(table, where);
  }
}
