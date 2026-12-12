using Microsoft.Data.Sqlite;
using Molecule.Core;
using MySqlConnector;
using Npgsql;
using NpgsqlTypes;
using System.Data.Common;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Api;

public enum SqlDialect { Sqlite, PostgreSql, MySql }

public sealed class SqlPool(SqlDialect dialect, string connectionString, DatabaseApi api) : ISqlPool
{
  int closed;
  public async Task<SqlResult> Query(string text, params object?[] values)
  {
    if (api.GetActiveTransaction() is { } tx) return await tx.Query(text, values);
    await using var connection = await Connect();
    return await connection.Query(text, values);
  }
  async Task<DbConnection> Open()
  {
    ObjectDisposedException.ThrowIf(Volatile.Read(ref closed) != 0, this);
    DbConnection connection = dialect switch
    {
      SqlDialect.Sqlite => new SqliteConnection(new SqliteConnectionStringBuilder(connectionString) { ForeignKeys = true }.ToString()),
      SqlDialect.PostgreSql => new NpgsqlConnection(connectionString),
      SqlDialect.MySql => new MySqlConnection(connectionString),
      _ => throw new ArgumentOutOfRangeException(nameof(dialect))
    };
    try { await connection.OpenAsync(); return connection; }
    catch { await connection.DisposeAsync(); throw; }
  }
  public async Task<ISqlConnection> Connect() => new Session(await Open(), null);
  public async Task<ISqlTransaction> Transaction()
  {
    var connection = await Open();
    try { return new Session(connection, await connection.BeginTransactionAsync()); }
    catch { await connection.DisposeAsync(); throw; }
  }
  public Task End() { Interlocked.Exchange(ref closed, 1); return Task.CompletedTask; }
  sealed class Session(DbConnection connection, DbTransaction? transaction) : ISqlTransaction
  {
    int disposed;
    public async Task<SqlResult> Query(string text, params object?[] values)
    {
      ObjectDisposedException.ThrowIf(Volatile.Read(ref disposed) != 0, this);
      await using var command = connection.CreateCommand();
      command.Transaction = transaction;
      command.CommandText = text;
      for (int i = 0; i < values.Length; i++)
      {
        var parameter = command.CreateParameter();
        if (connection is not NpgsqlConnection) parameter.ParameterName = "@p" + (i + 1);
        parameter.Value = values[i] ?? DBNull.Value;
        // Let the server infer the destination type for UUIDs, JSON and ordinary strings.
        if (parameter is NpgsqlParameter pg && values[i] is string) pg.NpgsqlDbType = NpgsqlDbType.Unknown;
        command.Parameters.Add(parameter);
      }
      await using var reader = await command.ExecuteReaderAsync();
      var rows = new JsonArray();
      var fields = new JsonArray();
      for (int i = 0; i < reader.FieldCount; i++) fields.Add(new JsonObject { ["name"] = reader.GetName(i) });
      while (await reader.ReadAsync())
      {
        var row = new JsonObject();
        for (int i = 0; i < reader.FieldCount; i++)
        {
          var value = reader.GetValue(i);
          row[reader.GetName(i)] = value switch
          {
            DBNull => null,
            string s when reader.GetDataTypeName(i).ToLowerInvariant() is "json" or "jsonb" => JsonNode.Parse(s),
            _ => JsonSerializer.SerializeToNode(value)
          };
        }
        rows.Add(row);
      }
      return new(rows, reader.FieldCount > 0 ? rows.Count : Math.Max(reader.RecordsAffected, 0), fields);
    }
    public async Task Commit() { try { await transaction!.CommitAsync(); } finally { await DisposeAsync(); } }
    public async Task Rollback() { try { await transaction!.RollbackAsync(); } finally { await DisposeAsync(); } }
    public async ValueTask DisposeAsync()
    {
      if (Interlocked.Exchange(ref disposed, 1) != 0) return;
      try { if (transaction != null) await transaction.DisposeAsync(); }
      finally { await connection.DisposeAsync(); }
    }
  }
}
