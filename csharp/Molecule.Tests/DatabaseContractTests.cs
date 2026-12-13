using Microsoft.Data.Sqlite;
using Molecule.Api;
using Molecule.Core;
using MySqlConnector;
using Npgsql;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Tests;

public class DatabaseContractTests
{
  sealed class RecordingAnalytics : IAnalytics
  {
    public readonly List<(string Name, IReadOnlyDictionary<string, object> Properties)> Events = [];
    public Task TrackAsync(string name, string userId, IReadOnlyDictionary<string, object> properties, CancellationToken cancel = default)
    {
      Events.Add((name, properties));
      return Task.CompletedTask;
    }
  }

  sealed class RecordingLogger : ILogSink
  {
    public readonly List<(Severity Level, string Text)> Entries = [];
    public void Write(Severity level, params object?[] args) =>
      Entries.Add((level, string.Join(" ", args.Select(a => a?.ToString() ?? ""))));
  }

  static void AssertCapabilities(JsonObject expected, IReadOnlyDictionary<string, SqlCapability> actual)
  {
    Assert.Equal(expected.Count, actual.Count);
    foreach (var (key, node) in expected)
    {
      Assert.True(actual.TryGetValue(key, out var cap), $"missing capability {key}");
      Assert.Equal(node!["support"]!.ToString(), cap.Support);
      Assert.Equal(node["note"]?.ToString(), cap.Note);
    }
  }

  static object?[]? DecodeValues(JsonNode? node) =>
    node is JsonArray arr ? arr.Select(n => n == null ? null : (object?)JsonSerializer.SerializeToElement(n)).ToArray() : null;

  static async Task AssertLifecycleContract(SqlDialect dialect)
  {
    var bonds = new Bonds([]);
    var provider = new LifecycleProvider(consecutiveReadyPasses: 1);
    var lifecycle = new ProcessLifecycle(bonds);
    lifecycle.SetProvider(provider);
    provider.MarkReady();

    int pings = 0;
    int closes = 0;
    bool isCreated = false;
    var unregister = SqlPool.RegisterLifecycleIntegration(
      lifecycle,
      dialect,
      () => { pings++; return Task.CompletedTask; },
      () => { closes++; return Task.CompletedTask; },
      () => isCreated);

    var ready = await lifecycle.IsReady();
    Assert.True(ready.Ready);
    var dbCheck = Assert.Single(ready.Checks, c => c.Name == "database");
    Assert.True(dbCheck.Ok);
    Assert.True(dbCheck.Critical);
    Assert.Equal(1, pings);

    // Shutdown does not close if pool was never created
    var shutdownSkipped = await provider.RunShutdownHooks("test");
    var hook = Assert.Single(shutdownSkipped.Hooks, h => h.Name == "database-pool");
    Assert.True(hook.Ok);
    Assert.Equal(0, closes);
    unregister();

    // Verify shutdown runs at order 40 (after order 10) when pool IS created
    var provider2 = new LifecycleProvider(consecutiveReadyPasses: 1);
    var lifecycle2 = new ProcessLifecycle(new Bonds([]));
    lifecycle2.SetProvider(provider2);
    List<string> order = [];
    lifecycle2.RegisterShutdownHook(new LifecycleHook("earlier", _ => { order.Add("earlier"); return Task.CompletedTask; }, Order: 10));
    isCreated = true;
    SqlPool.RegisterLifecycleIntegration(
      lifecycle2,
      dialect,
      () => Task.CompletedTask,
      () => { order.Add("database-pool"); closes++; return Task.CompletedTask; },
      () => isCreated);
    await provider2.RunShutdownHooks("stop");
    Assert.Equal(new[] { "earlier", "database-pool" }, order);
    Assert.Equal(1, closes);
  }

  [Fact]
  public async Task PublishedSqliteContract()
  {
    var expected = JsonNode.Parse(await Published.Run("db-contracts.mjs", """{"mode":"sqlite-contract"}"""))!;
    AssertCapabilities(expected["capabilities"]!.AsObject(), SqlPool.Capabilities(SqlDialect.Sqlite));
    Assert.Equal(SqlMigrations.MigrationLedger, expected["ledger"]!.ToString());

    foreach (var item in expected["ddl"]!.AsArray())
    {
      var sql = item!["sql"]!.ToString();
      var translated = SqlMigrations.TranslateDdlToSqlite(sql);
      Assert.Equal(item["translated"]!.ToString(), translated);
      // Idempotence check
      Assert.Equal(translated, SqlMigrations.TranslateDdlToSqlite(translated));
    }

    foreach (var item in expected["masks"]!.AsArray())
    {
      var sql = item!["sql"]!.ToString();
      var keep = item["keep"]!.GetValue<bool>();
      Assert.Equal(item["masked"]!.ToString(), SqlMigrations.MaskSqliteSql(sql, keep));
    }

    foreach (var item in expected["placeholders"]!.AsArray())
    {
      var sql = item!["sql"]!.ToString();
      var values = DecodeValues(item["values"]);
      var outcome = item["outcome"]!.AsObject();
      if (outcome["error"] != null)
      {
        var ex = Assert.Throws<ArgumentException>(() => SqlMigrations.ConvertSqlitePlaceholders(sql, values));
        Assert.Equal(outcome["error"]!.ToString(), ex.Message);
      }
      else
      {
        var converted = SqlMigrations.ConvertSqlitePlaceholders(sql, values);
        Assert.Equal(outcome["value"]!["text"]!.ToString(), converted.Text);
        var actualValues = JsonSerializer.SerializeToNode(converted.Values);
        Assert.True(JsonNode.DeepEquals(outcome["value"]!["values"], actualValues), $"expected {outcome["value"]!["values"]} got {actualValues}");
      }
    }

    var coercedInputs = new object?[] { true, false, null, 42, "hello", new { a = 1 }, new[] { "x", "y" } };
    var coercedActual = JsonSerializer.SerializeToNode(coercedInputs.Select(SqlMigrations.CoerceSqliteParam).ToArray());
    Assert.True(JsonNode.DeepEquals(expected["coerced"], coercedActual), $"expected {expected["coerced"]} got {coercedActual}");
    Assert.Equal("2026-04-05T06:07:08.901Z", SqlMigrations.CoerceSqliteParam(new DateTimeOffset(2026, 4, 5, 6, 7, 8, 901, TimeSpan.Zero)));
    var bytes = new byte[] { 1, 2, 3 };
    Assert.Same(bytes, SqlMigrations.CoerceSqliteParam(bytes));

    var rawRows = JsonNode.Parse("""
      [
        {"flag":1,"off":0,"bool2":1,"data":"{\"a\":1}","bad":"{not-json","name":"x","num":5},
        {"flag":null,"off":1,"bool2":0,"data":"[1,2]","bad":null,"name":"y","num":0}
      ]
      """)!.AsArray();
    SqlMigrations.NormalizeSqliteRows(rawRows, [
      new("flag", "BOOLEAN"),
      new("off", "BOOLEAN"),
      new("bool2", "bool"),
      new("data", "JSONB"),
      new("bad", "JSON"),
      new("name", "TEXT"),
      new("num", "INTEGER")
    ]);
    Assert.True(JsonNode.DeepEquals(expected["normalizedRows"], rawRows), $"expected {expected["normalizedRows"]} got {rawRows}");

    await AssertLifecycleContract(SqlDialect.Sqlite);
  }

  [Fact]
  public async Task PublishedSqliteLiveMigratorAndPool()
  {
    var expected = JsonNode.Parse(await Published.Run("db-contracts.mjs", """{"mode":"sqlite-live"}"""))!;
    var dir = Path.Combine(Path.GetTempPath(), "mol-sqlite-live-" + Guid.NewGuid().ToString("N"));
    Directory.CreateDirectory(dir);
    try
    {
      var dbPath = Path.Combine(dir, "nested", "app.db");
      var migDir = Path.Combine(dir, "migrations");
      Directory.CreateDirectory(migDir);
      File.WriteAllText(Path.Combine(migDir, "001_init.sql"), """
        BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS "projects" (
          "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          "userId" UUID NOT NULL,
          "active" BOOLEAN NOT NULL DEFAULT 1,
          "packages" JSONB NOT NULL DEFAULT '[]'::jsonb,
          "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        CREATE INDEX IF NOT EXISTS "idx_projects_user" ON "projects" USING BTREE ("userId") WHERE "active" = 1;
        CREATE UNIQUE INDEX IF NOT EXISTS "idx_projects_unique_active" ON "projects" ("userId") WHERE "active" = 1;
        CREATE TABLE IF NOT EXISTS "items" (
          "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          "projectId" UUID NOT NULL REFERENCES "projects"("id") ON DELETE CASCADE,
          "title" TEXT NOT NULL
        );
        COMMIT;
        """);
      File.WriteAllText(Path.Combine(migDir, "002_alter.sql"), """
        ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "summary" TEXT;
        ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "userId" UUID;
        ALTER TABLE "projects" DROP COLUMN IF EXISTS "nonexistent_col";
        """);

      string? Env(string key) => key == "SQLITE_PATH" ? dbPath : null;
      var bonds = new Bonds([]);
      var recorder = new RecordingAnalytics();
      var analytics = new AnalyticsApi(bonds);
      analytics.SetProvider(recorder);
      var log = new RecordingLogger();

      // Run migrator twice (creates nested parent dir, applies once, skips on re-run)
      await SqlMigrations.CreateSqliteMigrator(migDir, env: Env, analytics: analytics, logger: log)();
      Assert.True(File.Exists(dbPath));
      await SqlMigrations.CreateSqliteMigrator(migDir, env: Env, analytics: analytics, logger: log)();

      // Column reconciliation: owner adds missing nullable column, skips NOT NULL without default, non-owner does not add
      File.WriteAllText(Path.Combine(migDir, "001_init.sql"), """
        CREATE TABLE IF NOT EXISTS "projects" (
          "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          "userId" UUID NOT NULL,
          "active" BOOLEAN NOT NULL DEFAULT 1,
          "packages" JSONB NOT NULL DEFAULT '[]'::jsonb,
          "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
          "reconciled" TEXT,
          "unaddable" TEXT NOT NULL
        );
        """);
      File.WriteAllText(Path.Combine(migDir, "003_non_owner.sql"), """
        CREATE TABLE IF NOT EXISTS "projects" (
          "id" UUID PRIMARY KEY,
          "foreignCol" TEXT
        );
        """);
      await SqlMigrations.CreateSqliteMigrator(migDir, env: Env, analytics: analytics, logger: log)();

      var db = new DatabaseApi(bonds);
      var pool = SqlPool.CreateSqlite(db, new SqlitePoolOptions(Path: dbPath, QueueWaitLimitMs: 80), analytics: analytics, logger: log);
      db.SetPool(pool);
      db.SetStore(new SqlStore(pool, SqlDialect.Sqlite));

      // Verify reconciled vs non-owner columns
      var cols = (await pool.Query("SELECT name FROM pragma_table_info('projects')")).Rows.Select(r => r!["name"]!.ToString()).ToHashSet(StringComparer.Ordinal);
      Assert.Contains("summary", cols);
      Assert.Contains("reconciled", cols);
      Assert.DoesNotContain("unaddable", cols);
      Assert.DoesNotContain("foreignCol", cols);

      // Stats & PRAGMAs match published npm
      var stats = pool.Stats();
      Assert.Equal(expected["stats"]!["total"]!.GetValue<int>(), stats?.Total);
      Assert.Equal(expected["stats"]!["idle"]!.GetValue<int>(), stats?.Idle);
      Assert.Equal(expected["stats"]!["waiting"]!.GetValue<int>(), stats?.Waiting);
      Assert.True(JsonNode.DeepEquals(expected["fkPragma"], (await pool.Query("PRAGMA foreign_keys")).Rows[0]));
      Assert.True(JsonNode.DeepEquals(expected["busyPragma"], (await pool.Query("PRAGMA busy_timeout")).Rows[0]));
      Assert.True(JsonNode.DeepEquals(expected["walPragma"], (await pool.Query("PRAGMA journal_mode")).Rows[0]));

      // Default gen_random_uuid() + DEFAULT now() ISO-8601 UTC ms + boolean/jsonb normalization
      await pool.Query("INSERT INTO \"projects\" (\"userId\") VALUES ($1)", "u1");
      var proj = (await pool.Query("SELECT * FROM \"projects\" WHERE \"userId\" = $1", "u1")).Rows[0]!.AsObject();
      Assert.Equal(expected["generatedIdPattern"]!.GetValue<bool>(), Regex.IsMatch(proj["id"]!.ToString(), "^[0-9a-f]{32}$"));
      Assert.Equal(expected["generatedIsoPattern"]!.GetValue<bool>(), Regex.IsMatch(proj["createdAt"]!.ToString(), @"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$"));
      Assert.Equal(expected["projActive"]!.GetValue<bool>(), proj["active"]!.GetValue<bool>());
      Assert.True(JsonNode.DeepEquals(expected["projPackages"], proj["packages"]));

      // ON DELETE CASCADE enforced
      await pool.Query("INSERT INTO \"items\" (\"projectId\", \"title\") VALUES ($1, $2)", proj["id"]!.ToString(), "child");
      await pool.Query("DELETE FROM \"projects\" WHERE \"id\" = $1", proj["id"]!.ToString());
      Assert.Equal(expected["itemsAfterCascade"]!.GetValue<long>(), (await pool.Query("SELECT COUNT(*) AS n FROM \"items\"")).Rows[0]!["n"]!.GetValue<long>());

      // UNIQUE partial index enforced
      await pool.Query("INSERT INTO \"projects\" (\"id\", \"userId\", \"active\") VALUES ($1, $2, $3)", "p1", "u2", false);
      await pool.Query("INSERT INTO \"projects\" (\"id\", \"userId\", \"active\") VALUES ($1, $2, $3)", "p2", "u2", false);
      Assert.Equal(expected["inactiveCount"]!.GetValue<long>(), (await pool.Query("SELECT COUNT(*) AS n FROM \"projects\" WHERE \"userId\" = $1", "u2")).Rows[0]!["n"]!.GetValue<long>());
      await pool.Query("INSERT INTO \"projects\" (\"id\", \"userId\", \"active\") VALUES ($1, $2, $3)", "p3", "u2", true);
      var dupEx = await Assert.ThrowsAsync<SqliteException>(() =>
        pool.Query("INSERT INTO \"projects\" (\"id\", \"userId\", \"active\") VALUES ($1, $2, $3)", "p4", "u2", true));
      Assert.Equal(2067, dupEx.SqliteExtendedErrorCode);
      Assert.Contains("— in: INSERT INTO \"projects\"", dupEx.Message, StringComparison.Ordinal);
      Assert.DoesNotContain("p4", dupEx.Message, StringComparison.Ordinal);
      Assert.Contains(recorder.Events, e => e.Name == "bond.failure" && e.Properties["bond"].ToString() == "database-sqlite" && e.Properties["errorName"].ToString() == "SQLITE_CONSTRAINT_UNIQUE");

      // Standalone BEGIN rejected
      var beginEx = await Assert.ThrowsAsync<InvalidOperationException>(() => pool.Query("BEGIN"));
      Assert.Equal(expected["standaloneBeginErr"]!.ToString(), beginEx.Message);

      // Nested checkout & end inside WithTransaction rejected
      var nestedConnectEx = await db.WithTransaction(() => Assert.ThrowsAsync<InvalidOperationException>(() => pool.Connect()));
      Assert.Equal(expected["nestedConnectErr"]!.ToString(), nestedConnectEx.Message);
      var nestedEndEx = await db.WithTransaction(() => Assert.ThrowsAsync<InvalidOperationException>(() => pool.End()));
      Assert.Equal(expected["nestedEndErr"]!.ToString(), nestedEndEx.Message);

      // Deadlock timeout error names withTransaction()
      var heldTx = await pool.Transaction();
      try
      {
        var waitEx = await Assert.ThrowsAsync<InvalidOperationException>(() => pool.Query("SELECT 1"));
        Assert.Contains("withTransaction()", waitEx.Message, StringComparison.Ordinal);
      }
      finally { await heldTx.Rollback(); }

      // Query after release / finished tx / double commit
      var conn = await pool.Connect();
      await conn.DisposeAsync();
      Assert.Equal(expected["releasedErr"]!.ToString(), (await Assert.ThrowsAsync<InvalidOperationException>(() => conn.Query("SELECT 1"))).Message);
      var tx = await pool.Transaction();
      await tx.Rollback();
      Assert.Equal(expected["finishedTxErr"]!.ToString(), (await Assert.ThrowsAsync<InvalidOperationException>(() => tx.Query("SELECT 1"))).Message);
      Assert.Equal(expected["doubleCommitErr"]!.ToString(), (await Assert.ThrowsAsync<InvalidOperationException>(() => tx.Commit())).Message);

      // Store error enriches table name
      var badColEx = await Assert.ThrowsAsync<SqliteException>(() =>
        db.FindMany("projects", JsonSerializer.SerializeToElement(new { where = new[] { new { field = "missing_col", @operator = "=", value = 1 } } })));
      Assert.Equal(expected["badColErrHasTable"]!.GetValue<bool>(), badColEx.Message.Contains("(table \"projects\")", StringComparison.Ordinal));

      await pool.End();

      // Bad transaction migration fails with AggregateException
      var badMigDir = Path.Combine(dir, "bad-migs");
      Directory.CreateDirectory(badMigDir);
      File.WriteAllText(Path.Combine(badMigDir, "001_bad_tx.sql"), "BEGIN; SELECT 1; COMMIT; SELECT 2;");
      var badTxEx = await Assert.ThrowsAsync<AggregateException>(() =>
        SqlMigrations.CreateSqliteMigrator(badMigDir, databasePath: Path.Combine(dir, "bad.db"))());
      Assert.StartsWith(expected["badTxErr"]!.ToString(), badTxEx.Message, StringComparison.Ordinal);

      // Ambiguous legacy migration refused; unambiguous legacyDirectories: [] adopted
      var ambDir1 = Path.Combine(dir, "amb1");
      var ambDir2 = Path.Combine(dir, "amb2");
      Directory.CreateDirectory(ambDir1);
      Directory.CreateDirectory(ambDir2);
      File.WriteAllText(Path.Combine(ambDir1, "001_init.sql"), "SELECT 1;");
      File.WriteAllText(Path.Combine(ambDir2, "001_init.sql"), "SELECT 1;");
      var ambDb = Path.Combine(dir, "amb.db");
      var ambPool = SqlPool.CreateSqlite(new DatabaseApi(new Bonds([])), new SqlitePoolOptions(Path: ambDb));
      await ambPool.Query($"CREATE TABLE \"{SqlMigrations.MigrationLedger}\" (\"file\" TEXT PRIMARY KEY, \"applied_at\" TEXT NOT NULL)");
      await ambPool.Query($"INSERT INTO \"{SqlMigrations.MigrationLedger}\" (\"file\", \"applied_at\") VALUES ($1, $2)", "001_init.sql", "2026-01-01T00:00:00.000Z");
      await ambPool.End();

      var ambEx = await Assert.ThrowsAsync<InvalidOperationException>(() =>
        SqlMigrations.CreateSqliteMigrator(ambDir1, new MigrationOptions("pkg", [ambDir2]), databasePath: ambDb)());
      Assert.Equal(expected["ambiguousErr"]!.ToString(), ambEx.Message);

      await SqlMigrations.CreateSqliteMigrator(ambDir1, new MigrationOptions("pkg", []), databasePath: ambDb)();
      var checkAmb = SqlPool.CreateSqlite(new DatabaseApi(new Bonds([])), new SqlitePoolOptions(Path: ambDb));
      var adoptedRows = (await checkAmb.Query($"SELECT \"file\", \"namespace\" FROM \"{SqlMigrations.MigrationLedger}\"")).Rows;
      Assert.Single(adoptedRows);
      Assert.Equal("pkg/001_init.sql", adoptedRows[0]!["file"]!.ToString());
      Assert.Equal("pkg", adoptedRows[0]!["namespace"]!.ToString());
      await checkAmb.End();

      // Shared :memory: between migrator and pool via SQLITE_PATH=:memory:
      string? MemEnv(string key) => key == "SQLITE_PATH" ? ":memory:" : null;
      var memMigDir = Path.Combine(dir, "mem-migs");
      Directory.CreateDirectory(memMigDir);
      File.WriteAllText(Path.Combine(memMigDir, "001_mem.sql"), "CREATE TABLE \"shared_mem\" (\"id\" TEXT PRIMARY KEY, \"val\" TEXT);");
      await SqlMigrations.CreateSqliteMigrator(memMigDir, env: MemEnv)();
      var memPool = SqlPool.CreateSqlite(new DatabaseApi(new Bonds([])), env: MemEnv);
      try
      {
        await memPool.Query("INSERT INTO \"shared_mem\" (\"id\", \"val\") VALUES ($1, $2)", "k1", "ok");
        var memRow = (await memPool.Query("SELECT \"val\" FROM \"shared_mem\" WHERE \"id\" = $1", "k1")).Rows[0];
        Assert.Equal("ok", memRow!["val"]!.ToString());
      }
      finally { await memPool.End(); }
    }
    finally
    {
      if (Directory.Exists(dir)) Directory.Delete(dir, true);
    }
  }

  [Fact]
  public async Task PublishedMysqlContract()
  {
    var expected = JsonNode.Parse(await Published.Run("db-contracts.mjs", """{"mode":"mysql-contract"}"""))!;
    AssertCapabilities(expected["capabilities"]!.AsObject(), SqlPool.Capabilities(SqlDialect.MySql));
    Assert.Equal(SqlMigrations.MigrationLedger, expected["ledger"]!.ToString());

    foreach (var item in expected["ddl"]!.AsArray())
    {
      var sql = item!["sql"]!.ToString();
      var source = item["source"]?.ToString();
      var outcome = item["outcome"]!.AsObject();
      if (outcome["error"] != null)
      {
        var ex = Assert.Throws<UnsupportedSqlFeatureError>(() => SqlMigrations.TranslateDdlToMysql(sql, source));
        Assert.Equal(outcome["error"]!.ToString(), ex.Message);
        Assert.Equal(outcome["feature"]!.ToString(), ex.Feature);
        Assert.Equal(outcome["detail"]!.ToString(), ex.Detail);
        Assert.Equal(outcome["source"]?.ToString(), ex.Source);
      }
      else
      {
        Assert.Equal(outcome["value"]!.ToString(), SqlMigrations.TranslateDdlToMysql(sql, source));
      }
    }

    foreach (var item in expected["findPartial"]!.AsArray())
    {
      var found = SqlMigrations.FindUniquePartialIndex(item!["sql"]!.ToString());
      if (item["found"] == null) Assert.Null(found);
      else
      {
        Assert.NotNull(found);
        Assert.Equal(item["found"]!["detail"]!.ToString(), found.Detail);
        Assert.Equal(item["found"]!["statement"]!.ToString(), found.Statement);
      }
    }

    foreach (var item in expected["placeholders"]!.AsArray())
    {
      var sql = item!["sql"]!.ToString();
      var values = DecodeValues(item["values"]);
      var escapeId = item["escapeId"]!.GetValue<bool>();
      MysqlSyntax? syntax = item["syntax"] is JsonObject so
        ? new MysqlSyntax(so["backslashEscapes"]!.GetValue<bool>(), so["ansiQuotes"]!.GetValue<bool>(), so["version"]!.GetValue<int>(), so["maria"]!.GetValue<bool>())
        : null;
      var outcome = item["outcome"]!.AsObject();
      if (outcome["error"] != null)
      {
        var ex = Assert.Throws<ArgumentException>(() =>
          SqlMigrations.ConvertMysqlPlaceholders(sql, values, escapeId ? SqlMigrations.EscapeMysqlIdentifier : null, syntax));
        Assert.Equal(outcome["error"]!.ToString(), ex.Message);
      }
      else
      {
        var converted = SqlMigrations.ConvertMysqlPlaceholders(sql, values, escapeId ? SqlMigrations.EscapeMysqlIdentifier : null, syntax);
        Assert.Equal(outcome["value"]!["text"]!.ToString(), converted.Text);
        var actualValues = JsonSerializer.SerializeToNode(converted.Values);
        Assert.True(JsonNode.DeepEquals(outcome["value"]!["values"], actualValues), $"expected {outcome["value"]!["values"]} got {actualValues}");
      }
    }

    // Missing MYSQL_URL / MYSQL_DATABASE throws ConfigNotConfiguredException matching published npm
    var missingEx = Assert.Throws<ConfigNotConfiguredException>(() =>
      SqlPool.CreateMysql(new DatabaseApi(new Bonds([])), env: _ => null));
    Assert.Equal(expected["missingConfig"]!["error"]!.ToString(), missingEx.Message);
    Assert.Equal(503, missingEx.StatusCode);
    Assert.Equal("config.notConfigured", missingEx.ErrorKey);

    var coercedInputs = new object?[] { new { a = 1 }, new[] { "x" }, null, false, true, 7, "hi" };
    var coercedActual = JsonSerializer.SerializeToNode(coercedInputs.Select(SqlMigrations.CoerceMysqlParam).ToArray());
    Assert.True(JsonNode.DeepEquals(expected["coerced"], coercedActual), $"expected {expected["coerced"]} got {coercedActual}");
    var dt = new DateTime(2026, 4, 5, 6, 7, 8, DateTimeKind.Utc);
    Assert.Equal(dt, SqlMigrations.CoerceMysqlParam(dt));
    var bytes = new byte[] { 1, 2 };
    Assert.Same(bytes, SqlMigrations.CoerceMysqlParam(bytes));

    var rawRows = JsonNode.Parse("""[{"flag":1,"off":0,"cnt":5}]""")!.AsArray();
    SqlMigrations.NormalizeMysqlRows(rawRows, [new("flag", 1, 1), new("off", 1, 1), new("cnt", 1, 4)]);
    Assert.True(JsonNode.DeepEquals(expected["normalizedRows"], rawRows), $"expected {expected["normalizedRows"]} got {rawRows}");

    await AssertLifecycleContract(SqlDialect.MySql);
  }

  [Fact]
  public async Task PublishedMysqlLiveMigratorAndPool()
  {
    var connection = Environment.GetEnvironmentVariable("MOLECULE_TEST_MYSQL") ?? throw new InvalidOperationException();
    var mysql = new MySqlConnectionStringBuilder(connection);
    var expected = JsonNode.Parse(await Published.Run(
      "db-contracts.mjs",
      JsonSerializer.Serialize(new
      {
        mode = "mysql-live",
        config = new { host = mysql.Server, port = mysql.Port, user = mysql.UserID, password = mysql.Password, database = mysql.Database }
      })))!;

    var tempDb = "mol_mig_" + Guid.NewGuid().ToString("N")[..12];
    bool createdIsolatedDb = false;
    string targetConnection = connection;
    try
    {
      var adminBuilder = new MySqlConnectionStringBuilder(connection) { Database = "", Pooling = false };
      await using var admin = new MySqlConnection(adminBuilder.ConnectionString);
      await admin.OpenAsync();
      await using var create = admin.CreateCommand();
      create.CommandText = $"CREATE DATABASE `{tempDb}`";
      await create.ExecuteNonQueryAsync();
      createdIsolatedDb = true;
      targetConnection = new MySqlConnectionStringBuilder(connection) { Database = tempDb }.ConnectionString;
    }
    catch (MySqlException) { }

    var migDir = Path.Combine(Path.GetTempPath(), "mol-mysql-mig-" + Guid.NewGuid().ToString("N"));
    Directory.CreateDirectory(migDir);
    var ns = "ns_" + Guid.NewGuid().ToString("N")[..8];
    var parentTable = "p_" + Guid.NewGuid().ToString("N")[..8];
    var childTable = "c_" + Guid.NewGuid().ToString("N")[..8];
    try
    {
      File.WriteAllText(Path.Combine(migDir, "001_init.sql"), $"""
        CREATE TABLE IF NOT EXISTS "{parentTable}" (
          "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          "email" VARCHAR(1023) UNIQUE,
          "active" BOOLEAN NOT NULL DEFAULT true,
          "cnt" TINYINT NOT NULL DEFAULT 5,
          "meta" JSONB,
          "createdAt" TIMESTAMPTZ
        );
        CREATE INDEX IF NOT EXISTS "idx_{parentTable}_email" ON "{parentTable}" ("email") WHERE "active" = true;
        CREATE TABLE IF NOT EXISTS "{childTable}" (
          "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          "parentId" UUID NOT NULL REFERENCES "{parentTable}"("id") ON DELETE CASCADE,
          "label" TEXT NOT NULL DEFAULT 'draft'
        );
        """);
      File.WriteAllText(Path.Combine(migDir, "002_add_col.sql"), $"""
        ALTER TABLE "{parentTable}" ADD COLUMN IF NOT EXISTS "bio" TEXT;
        ALTER TABLE "{parentTable}" ADD COLUMN IF NOT EXISTS "bio" TEXT;
        """);

      var bonds = new Bonds([]);
      var recorder = new RecordingAnalytics();
      var analytics = new AnalyticsApi(bonds);
      analytics.SetProvider(recorder);

      await SqlMigrations.CreateMysqlMigrator(migDir, new MigrationOptions(ns), targetConnection, analytics: analytics)();
      // Re-run skips cleanly
      await SqlMigrations.CreateMysqlMigrator(migDir, new MigrationOptions(ns), targetConnection, analytics: analytics)();

      // Refuses UNIQUE partial index BEFORE running anything
      var refusedDir = Path.Combine(migDir, "refused");
      Directory.CreateDirectory(refusedDir);
      var refusedTable = "no_" + Guid.NewGuid().ToString("N")[..8];
      File.WriteAllText(Path.Combine(refusedDir, "001_refuse.sql"), $"""
        CREATE TABLE IF NOT EXISTS "{refusedTable}" ("id" UUID PRIMARY KEY, "flag" BOOLEAN);
        CREATE UNIQUE INDEX "u_partial" ON "{refusedTable}" ("id") WHERE "flag" = true;
        """);
      await Assert.ThrowsAsync<UnsupportedSqlFeatureError>(() =>
        SqlMigrations.CreateMysqlMigrator(refusedDir, new MigrationOptions(ns + "_ref"), targetConnection)());

      // Non-idempotent failure collects into AggregateException
      var brokenDir = Path.Combine(migDir, "broken");
      Directory.CreateDirectory(brokenDir);
      File.WriteAllText(Path.Combine(brokenDir, "001_broken.sql"), "THIS IS NOT VALID MYSQL SYNTAX;");
      var brokenEx = await Assert.ThrowsAsync<AggregateException>(() =>
        SqlMigrations.CreateMysqlMigrator(brokenDir, new MigrationOptions(ns + "_brk"), targetConnection, analytics: analytics)());
      Assert.Single(brokenEx.InnerExceptions);

      var db = new DatabaseApi(bonds);
      var pool = new SqlPool(SqlDialect.MySql, targetConnection, db, analytics);
      db.SetPool(pool);
      var store = new SqlStore(pool, SqlDialect.MySql);
      db.SetStore(store);

      // Verify refused migration never executed even its first CREATE TABLE statement
      var refusedExists = (await pool.Query("SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ?", refusedTable)).Rows[0]!["n"]!.GetValue<long>();
      Assert.Equal(0L, refusedExists);

      Assert.Equal(expected["hasStats"]!.GetValue<bool>(), pool.Stats() != null);

      // Insert + boolean/JSON/ISO datetime round-trip + FK cascade
      var parent = await store.Create(parentTable, new JsonObject
      {
        ["email"] = "a@example.com",
        ["active"] = true,
        ["cnt"] = 7,
        ["meta"] = new JsonObject { ["tags"] = new JsonArray("mysql", "v8") },
        ["createdAt"] = "2026-04-05T06:07:08.000Z",
        ["bio"] = "hello"
      });
      var pid = parent.Data!["id"]!.ToString();
      Assert.True(parent.Data["active"]!.GetValue<bool>());
      Assert.Equal(7, parent.Data["cnt"]!.GetValue<int>());
      Assert.True(JsonNode.DeepEquals(new JsonObject { ["tags"] = new JsonArray("mysql", "v8") }, parent.Data["meta"]));

      // Mixing ?? and $N is refused; ?? + ? and positional $2/$1 both work
      await Assert.ThrowsAsync<ArgumentException>(() =>
        pool.Query($"SELECT ?? AS mail FROM `{parentTable}` WHERE `id` = $2 AND `active` = $1", true, pid));
      var idRes = await pool.Query($"SELECT ?? AS mail FROM `{parentTable}` WHERE `id` = ?", "email", pid);
      Assert.Equal("a@example.com", idRes.Rows[0]!["mail"]!.ToString());
      var posRes = await pool.Query($"SELECT `email` FROM `{parentTable}` WHERE `id` = $2 AND `active` = $1", true, pid);
      Assert.Equal("a@example.com", posRes.Rows[0]!["email"]!.ToString());

      // InnoDB ON DELETE CASCADE works from hoisted inline REFERENCES
      await pool.Query($"INSERT INTO `{childTable}` (`id`, `parentId`) VALUES ($1, $2)", Guid.NewGuid().ToString(), pid);
      await pool.Query($"DELETE FROM `{parentTable}` WHERE `id` = $1", pid);
      var remaining = (await pool.Query($"SELECT COUNT(*) AS n FROM `{childTable}`")).Rows[0]!["n"]!.GetValue<long>();
      Assert.Equal(0L, remaining);

      // Standalone BEGIN & SET autocommit=0 rejected
      Assert.Equal(expected["standaloneBeginErr"]!.ToString(), (await Assert.ThrowsAsync<InvalidOperationException>(() => pool.Query("BEGIN"))).Message);
      Assert.Equal(expected["standaloneAutocommitErr"]!.ToString(), (await Assert.ThrowsAsync<InvalidOperationException>(() => pool.Query("SET autocommit = 0"))).Message);

      // Nested checkout inside WithTransaction rejected
      Assert.Equal(expected["nestedConnectErr"]!.ToString(), (await db.WithTransaction(() => Assert.ThrowsAsync<InvalidOperationException>(() => pool.Connect()))).Message);
      Assert.Equal(expected["nestedEndErr"]!.ToString(), (await db.WithTransaction(() => Assert.ThrowsAsync<InvalidOperationException>(() => pool.End()))).Message);

      // Released connection & idempotent commit/rollback guards
      var conn = await pool.Connect();
      await conn.DisposeAsync();
      Assert.Equal(expected["releasedErr"]!.ToString(), (await Assert.ThrowsAsync<InvalidOperationException>(() => conn.Query("SELECT 1"))).Message);

      var tx = await pool.Transaction();
      await tx.Rollback();
      await tx.Rollback(); // idempotent
      Assert.Equal(expected["finishedTxErr"]!.ToString(), (await Assert.ThrowsAsync<InvalidOperationException>(() => tx.Query("SELECT 1"))).Message);
      Assert.Equal(expected["commitAfterRollbackErr"]!.ToString(), (await Assert.ThrowsAsync<InvalidOperationException>(() => tx.Commit())).Message);

      var tx2 = await pool.Transaction();
      await tx2.Commit();
      await tx2.Commit(); // idempotent
      await tx2.Rollback(); // cleanup rollback after commit is a no-op

      // Telemetry on query failure
      await Assert.ThrowsAsync<MySqlException>(() => pool.Query("SELECT * FROM `nonexistent_table_xyz`"));
      Assert.Contains(recorder.Events, e => e.Name == "bond.failure" && e.Properties["bond"].ToString() == "database-mysql" && e.Properties["errorName"].ToString() == "ER_NO_SUCH_TABLE");

      await pool.End();
    }
    finally
    {
      if (Directory.Exists(migDir)) Directory.Delete(migDir, true);
      if (createdIsolatedDb)
      {
        var adminBuilder = new MySqlConnectionStringBuilder(connection) { Database = "", Pooling = false };
        await using var admin = new MySqlConnection(adminBuilder.ConnectionString);
        await admin.OpenAsync();
        await using var drop = admin.CreateCommand();
        drop.CommandText = $"DROP DATABASE IF EXISTS `{tempDb}`";
        await drop.ExecuteNonQueryAsync();
      }
      else
      {
        await using var cleanup = new MySqlConnection(connection);
        await cleanup.OpenAsync();
        await using var cmd = cleanup.CreateCommand();
        cmd.CommandText = $"DROP TABLE IF EXISTS `{childTable}`; DROP TABLE IF EXISTS `{parentTable}`; DELETE FROM `{SqlMigrations.MigrationLedger}` WHERE `file` LIKE '{ns}%';";
        try { await cmd.ExecuteNonQueryAsync(); } catch (MySqlException) { }
      }
    }
  }

  [Fact]
  public async Task PublishedPostgresqlContract()
  {
    var expected = JsonNode.Parse(await Published.Run("db-contracts.mjs", """{"mode":"postgres-contract"}"""))!;
    AssertCapabilities(expected["capabilities"]!.AsObject(), SqlPool.Capabilities(SqlDialect.PostgreSql));
    Assert.Equal(SqlMigrations.MigrationLedger, expected["ledger"]!.ToString());

    var log = new RecordingLogger();
    var state = new PostgresSslState();
    string? EmptyEnv(string _) => null;

    foreach (var item in expected["localResults"]!.AsArray())
    {
      var url = item!["url"]!.ToString();
      Assert.Equal(item["isLocal"]!.GetValue<bool>(), PostgresSsl.IsLocalUrl(url));
      var ssl = PostgresSsl.DeriveSsl(url, EmptyEnv, log, state);
      if (item["ssl"]!.GetValueKind() == JsonValueKind.False)
      {
        Assert.False(ssl.Enabled);
      }
      else
      {
        Assert.True(ssl.Enabled);
        Assert.True(ssl.RejectUnauthorized);
        Assert.Null(ssl.Ca);
      }
    }

    var tmpDir = Path.Combine(Path.GetTempPath(), "mol-pg-ssl-" + Guid.NewGuid().ToString("N"));
    Directory.CreateDirectory(tmpDir);
    try
    {
      var caFile = Path.Combine(tmpDir, "ca.pem");
      var caPem = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n";
      File.WriteAllText(caFile, caPem);
      var withCa = PostgresSsl.DeriveSsl(
        "postgres://user:pw@db.example-cloud.com:5432/app",
        k => k == "PGSSLROOTCERT" ? caFile : null,
        log,
        state);
      Assert.True(withCa.Enabled);
      Assert.Equal(expected["withCa"]!["rejectUnauthorized"]!.GetValue<bool>(), withCa.RejectUnauthorized);
      Assert.Equal(expected["withCa"]!["ca"]!.ToString(), withCa.Ca);

      var missingCa = PostgresSsl.DeriveSsl(
        "postgres://user:pw@db.example-cloud.com:5432/app",
        k => k == "PGSSLROOTCERT" ? Path.Combine(tmpDir, "missing.pem") : null,
        log,
        state);
      Assert.True(missingCa.Enabled);
      Assert.True(missingCa.RejectUnauthorized);
      Assert.Null(missingCa.Ca);
      Assert.Equal(expected["missingCaErrors"]!.GetValue<int>(), log.Entries.Count(e => e.Level == Severity.Error));

      var noVerifyUrl = PostgresSsl.DeriveSsl(
        "postgres://user:pw@db.example-cloud.com:5432/app?sslmode=no-verify",
        EmptyEnv,
        log,
        state);
      Assert.True(noVerifyUrl.Enabled);
      Assert.False(noVerifyUrl.RejectUnauthorized);

      var envOptOut = PostgresSsl.DeriveSsl(
        "postgres://user:pw@db.example-cloud.com:5432/app",
        k => k == "DATABASE_SSL_REJECT_UNAUTHORIZED" ? "false" : null,
        log,
        state);
      Assert.True(envOptOut.Enabled);
      Assert.False(envOptOut.RejectUnauthorized);

      var warns = log.Entries.Where(e => e.Level == Severity.Warn).ToArray();
      Assert.Equal(expected["warningCountAfterTwoCalls"]!.GetValue<int>(), warns.Length);
      Assert.Equal(expected["warningText"]!.ToString(), warns[0].Text);
    }
    finally
    {
      if (Directory.Exists(tmpDir)) Directory.Delete(tmpDir, true);
    }

    // Missing DATABASE_URL throws ConfigNotConfiguredException matching published npm
    var missingEx = Assert.Throws<ConfigNotConfiguredException>(() =>
      SqlPool.CreatePostgresql(new DatabaseApi(new Bonds([])), env: EmptyEnv));
    Assert.Equal(expected["missingDbUrl"]!["error"]!.ToString(), missingEx.Message);
    Assert.Equal(503, missingEx.StatusCode);
    Assert.Equal("config.notConfigured", missingEx.ErrorKey);

    // Password-safe target formatting never leaks credentials
    var safeTarget = PostgresSsl.FormatSafeTarget("postgres://admin:super_secret_pw@db.example.com:5432/prod");
    Assert.Equal("DATABASE_URL (db.example.com:5432/prod)", safeTarget);
    Assert.DoesNotContain("super_secret_pw", safeTarget, StringComparison.Ordinal);

    await AssertLifecycleContract(SqlDialect.PostgreSql);
  }

  [Fact]
  public async Task PublishedPostgresqlLiveMigratorAndPool()
  {
    var connection = Environment.GetEnvironmentVariable("MOLECULE_TEST_POSTGRES") ?? throw new InvalidOperationException();
    var pg = new NpgsqlConnectionStringBuilder(connection);
    var expected = JsonNode.Parse(await Published.Run(
      "db-contracts.mjs",
      JsonSerializer.Serialize(new
      {
        mode = "postgres-live",
        config = new { host = pg.Host, port = pg.Port, user = pg.Username, password = pg.Password, database = pg.Database }
      })))!;

    var schema = "pg_contract_" + Guid.NewGuid().ToString("N")[..12];
    var migDir = Path.Combine(Path.GetTempPath(), "mol-pg-mig-" + Guid.NewGuid().ToString("N"));
    Directory.CreateDirectory(migDir);
    await using var admin = new NpgsqlConnection(connection);
    await admin.OpenAsync();
    await using (var createSchema = new NpgsqlCommand($"CREATE SCHEMA \"{schema}\"", admin))
      await createSchema.ExecuteNonQueryAsync();

    var schemaConn = new NpgsqlConnectionStringBuilder(connection) { SearchPath = schema, Pooling = false }.ConnectionString;
    try
    {
      // Pre-existing table to test ledger adoption + 42P16 duplicate PK idempotency
      await using (var pre = new NpgsqlConnection(schemaConn))
      {
        await pre.OpenAsync();
        await using var cmd = new NpgsqlCommand("CREATE TABLE \"legacy\" (\"id\" UUID PRIMARY KEY)", pre);
        await cmd.ExecuteNonQueryAsync();
      }

      File.WriteAllText(Path.Combine(migDir, "001_adopt_pk.sql"), """
        ALTER TABLE "legacy" ADD PRIMARY KEY ("id");
        """);
      File.WriteAllText(Path.Combine(migDir, "002_items.sql"), """
        CREATE TABLE IF NOT EXISTS "items" (
          "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          "active" BOOLEAN NOT NULL DEFAULT true,
          "payload" JSONB NOT NULL DEFAULT '{}'::jsonb,
          "rawJson" JSON NOT NULL DEFAULT '[]'::json,
          "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        CREATE UNIQUE INDEX IF NOT EXISTS "items_active_idx" ON "items" ("id") WHERE "active" = true;
        """);

      var bonds = new Bonds([]);
      var recorder = new RecordingAnalytics();
      var analytics = new AnalyticsApi(bonds);
      analytics.SetProvider(recorder);
      var log = new RecordingLogger();

      await SqlMigrations.CreatePostgresMigrator(migDir, connectionString: schemaConn, analytics: analytics, logger: log)();
      // Second run skips both recorded files
      await SqlMigrations.CreatePostgresMigrator(migDir, connectionString: schemaConn, analytics: analytics, logger: log)();

      // Broken migration collects into AggregateException
      var brokenDir = Path.Combine(migDir, "broken");
      Directory.CreateDirectory(brokenDir);
      File.WriteAllText(Path.Combine(brokenDir, "001_bad.sql"), "CREATE TABLE bad (SYNTAX ERROR HERE);");
      await Assert.ThrowsAsync<AggregateException>(() =>
        SqlMigrations.CreatePostgresMigrator(brokenDir, connectionString: schemaConn, analytics: analytics, logger: log)());

      var db = new DatabaseApi(bonds);
      var pool = new SqlPool(SqlDialect.PostgreSql, schemaConn, db, analytics, log);
      db.SetPool(pool);
      var store = new SqlStore(pool, SqlDialect.PostgreSql);
      db.SetStore(store);

      // Session timeouts match published npm
      Assert.Equal(expected["stmtTimeout"]!.ToString(), (await pool.Query("SHOW statement_timeout")).Rows[0]!["statement_timeout"]!.ToString());
      Assert.Equal(expected["idleTimeout"]!.ToString(), (await pool.Query("SHOW idle_in_transaction_session_timeout")).Rows[0]!["idle_in_transaction_session_timeout"]!.ToString());

      // Stats
      var stats = pool.Stats();
      Assert.Equal(expected["hasStats"]!.GetValue<bool>(), stats != null);
      Assert.True(stats!.Total >= 0 && stats.Idle >= 0 && stats.Waiting >= 0);

      // Ledger recorded both files
      var ledgerFiles = (await pool.Query($"SELECT \"file\" FROM \"{SqlMigrations.MigrationLedger}\" ORDER BY \"file\""))
        .Rows.Select(r => r!["file"]!.ToString()).ToArray();
      Assert.Equal(new[] { "001_adopt_pk.sql", "002_items.sql" }, ledgerFiles);

      // json / jsonb / uuid / boolean / timestamptz round-trips + 22P02 invalid UUID
      var created = await store.Create("items", new JsonObject
      {
        ["active"] = true,
        ["payload"] = new JsonObject { ["k"] = "v", ["n"] = 2 },
        ["rawJson"] = new JsonArray("a", "b")
      });
      var itemId = created.Data!["id"]!.ToString();
      Assert.True(Guid.TryParse(itemId, out _));
      Assert.True(created.Data["active"]!.GetValue<bool>());
      Assert.True(JsonNode.DeepEquals(new JsonObject { ["k"] = "v", ["n"] = 2 }, created.Data["payload"]));
      Assert.True(JsonNode.DeepEquals(new JsonArray("a", "b"), created.Data["rawJson"]));
      Assert.Matches(@"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$", created.Data["createdAt"]!.ToString());

      // 22P02 invalid UUID returns null / affected 0
      Assert.Null(await store.FindById("items", "not-a-uuid"));
      var updBad = await store.UpdateById("items", "not-a-uuid", new JsonObject { ["active"] = false });
      Assert.Null(updBad.Data);
      Assert.Equal(0, updBad.Affected);
      var delBad = await store.DeleteById("items", "not-a-uuid");
      Assert.Equal(0, delBad.Affected);

      // Standalone BEGIN rejected
      Assert.Equal(expected["standaloneBeginErr"]!.ToString(), (await Assert.ThrowsAsync<InvalidOperationException>(() => pool.Query("BEGIN"))).Message);

      // Nested checkout inside WithTransaction rejected
      Assert.Equal(expected["nestedConnectErr"]!.ToString(), (await db.WithTransaction(() => Assert.ThrowsAsync<InvalidOperationException>(() => pool.Connect()))).Message);
      Assert.Equal(expected["nestedEndErr"]!.ToString(), (await db.WithTransaction(() => Assert.ThrowsAsync<InvalidOperationException>(() => pool.End()))).Message);

      // Released connection & finished tx & aborted tx commit
      var conn = await pool.Connect();
      await conn.DisposeAsync();
      Assert.Equal(expected["releasedErr"]!.ToString(), (await Assert.ThrowsAsync<InvalidOperationException>(() => conn.Query("SELECT 1"))).Message);

      var tx = await pool.Transaction();
      await tx.Rollback();
      await tx.Rollback(); // idempotent
      Assert.Equal(expected["finishedTxErr"]!.ToString(), (await Assert.ThrowsAsync<InvalidOperationException>(() => tx.Query("SELECT 1"))).Message);
      Assert.Equal(expected["commitAfterRollbackErr"]!.ToString(), (await Assert.ThrowsAsync<InvalidOperationException>(() => tx.Commit())).Message);

      var abortedTx = await pool.Transaction();
      await Assert.ThrowsAsync<PostgresException>(() => abortedTx.Query("SELECT 1 / 0"));
      Assert.Equal(expected["abortedCommitErr"]!.ToString(), (await Assert.ThrowsAsync<InvalidOperationException>(() => abortedTx.Commit())).Message);

      // SetupPostgres replaces placeholders in __setup__/*.sql
      var setupDir = Path.Combine(migDir, "__setup__");
      Directory.CreateDirectory(setupDir);
      File.WriteAllText(Path.Combine(setupDir, "seed.sql"), """
        CREATE TABLE IF NOT EXISTS "setup_check" ("db" TEXT, "usr" TEXT);
        INSERT INTO "setup_check" ("db", "usr") VALUES ('molecule-database', 'molecule-user');
        """);
      await SqlMigrations.SetupPostgres(
        migDir,
        schemaConn,
        k => k switch { "PGDATABASE" => "custom_db", "PGUSER" => "custom_usr", _ => null },
        analytics,
        log);
      var setupRow = (await pool.Query("SELECT \"db\", \"usr\" FROM \"setup_check\"")).Rows[0]!.AsObject();
      Assert.Equal("custom_db", setupRow["db"]!.ToString());
      Assert.Equal("custom_usr", setupRow["usr"]!.ToString());

      // Telemetry reports exact PostgreSQL SQLSTATE (42P01 undefined_table)
      await Assert.ThrowsAsync<PostgresException>(() => pool.Query("SELECT * FROM \"no_such_table_xyz\""));
      Assert.Contains(recorder.Events, e => e.Name == "bond.failure" && e.Properties["bond"].ToString() == "database-postgresql" && e.Properties["errorName"].ToString() == "42P01");

      await pool.End();
    }
    finally
    {
      if (Directory.Exists(migDir)) Directory.Delete(migDir, true);
      await using var dropSchema = new NpgsqlCommand($"DROP SCHEMA IF EXISTS \"{schema}\" CASCADE", admin);
      await dropSchema.ExecuteNonQueryAsync();
    }
  }
}
