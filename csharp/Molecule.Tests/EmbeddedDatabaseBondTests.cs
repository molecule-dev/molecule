using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using Molecule.Api;
using Molecule.Core;

namespace Molecule.Tests;

public sealed class EmbeddedDatabaseBondTests
{
  static JsonElement Json(object value) =>
    JsonSerializer.SerializeToElement(value, JsonSerializerOptions.Web);

  static void AssertCapabilitiesMatch(
    IReadOnlyDictionary<string, SqlCapability> actual,
    JsonNode expectedNode)
  {
    var expected = expectedNode.AsObject();
    Assert.Equal(expected.Count, actual.Count);
    foreach (var (key, node) in expected)
    {
      Assert.True(actual.TryGetValue(key, out var cap), $"Missing capability {key}");
      Assert.Equal(node!["support"]!.GetValue<string>(), cap!.Support);
      Assert.Equal(node["note"]!.GetValue<string>(), cap.Note);
    }
  }

  sealed class RecordingAnalytics : IAnalytics
  {
    public List<AnalyticsEvent> Events { get; } = [];
    public Task Identify(AnalyticsUser user) => Task.CompletedTask;
    public Task Page(AnalyticsPage page) => Task.CompletedTask;
    public Task Track(AnalyticsEvent item)
    {
      Events.Add(item);
      return Task.CompletedTask;
    }
  }

  [Fact]
  public async Task DuckDbDatabaseMatchesPublishedContract()
  {
    var expected = await Published.RunJson("embedded-database-bonds.mjs", """{"mode":"duckdb"}""");

    AssertCapabilitiesMatch(DuckDbCapabilities.SqlCapabilities, expected["sqlCapabilities"]!);

    var ddl = expected["ddlCases"]!;
    Assert.Equal(
      ddl["preserveQuoted"]!.GetValue<string>(),
      DuckDbUtilities.TranslateDdlToDuckDb(
        "SELECT '$1 ''::jsonb'' ;' AS \"jsonb\", $body$? ::jsonb; $2$body$, /* ::jsonb /* nested */ ::jsonb */ '$1'::JSONB -- $2 ::jsonb"));
    Assert.Equal(
      ddl["jsonbCol"]!.GetValue<string>(),
      DuckDbUtilities.TranslateDdlToDuckDb("CREATE TABLE t (meta JSONB NOT NULL)"));
    Assert.Equal(
      ddl["dropGin"]!.GetValue<string>(),
      DuckDbUtilities.TranslateDdlToDuckDb("CREATE INDEX ix ON t USING gin (col)"));
    Assert.Equal(
      ddl["dropBtree"]!.GetValue<string>(),
      DuckDbUtilities.TranslateDdlToDuckDb("CREATE INDEX ix ON t USING btree (col)"));
    Assert.Equal(
      ddl["partialNonUnique"]!.GetValue<string>(),
      DuckDbUtilities.TranslateDdlToDuckDb(
        "CREATE INDEX IF NOT EXISTS \"idx\" ON \"addresses\" (\"userId\") WHERE \"isDefaultShipping\" = TRUE;"));
    Assert.Equal(
      ddl["partialUniqueSingle"]!.GetValue<string>(),
      DuckDbUtilities.TranslateDdlToDuckDb(
        "CREATE UNIQUE INDEX IF NOT EXISTS \"payment_methods_userId_default_idx\"\n  ON \"payment_methods\" (\"userId\") WHERE \"isDefault\" = true;"));
    Assert.Equal(
      ddl["partialUniqueMulti"]!.GetValue<string>(),
      DuckDbUtilities.TranslateDdlToDuckDb(
        "CREATE UNIQUE INDEX \"courses_org_slug_idx\" ON \"courses\" (\"org_id\", \"slug\") WHERE \"slug\" IS NOT NULL;"));
    Assert.Equal(
      ddl["allowedFk"]!.GetValue<string>(),
      DuckDbUtilities.TranslateDdlToDuckDb(
        "CREATE TABLE b (a UUID REFERENCES a(id) ON DELETE NO ACTION ON UPDATE RESTRICT);"));

    var fkErr = Assert.Throws<UnsupportedSqlFeatureError>(() =>
      DuckDbUtilities.TranslateDdlToDuckDb(
        "CREATE TABLE \"comments\" (\"parentId\" UUID REFERENCES \"comments\"(\"id\") ON DELETE CASCADE);",
        "comments.sql"));
    Assert.Equal(ddl["refusedFk"]!["feature"]!.GetValue<string>(), fkErr.Feature);
    Assert.Equal(ddl["refusedFk"]!["detail"]!.GetValue<string>(), fkErr.Detail);
    Assert.Equal(ddl["refusedFk"]!["source"]!.GetValue<string>(), fkErr.Source);
    Assert.Equal(ddl["refusedFk"]!["message"]!.GetValue<string>(), fkErr.Message);

    var idxOptErr = Assert.Throws<InvalidOperationException>(() =>
      DuckDbUtilities.TranslateDdlToDuckDb("CREATE INDEX ix ON t (a) WITH (fillfactor = 70) WHERE a > 0;"));
    Assert.Equal(ddl["refusedIndexOpts"]!["message"]!.GetValue<string>(), idxOptErr.Message);

    // Config & path resolution
    var cfg = expected["configResolution"]!;
    Func<string, string?> emptyEnv = _ => null;
    Assert.Equal(cfg["defaultPath"]!.GetValue<string>(), DuckDbUtilities.ChoosePath(null, emptyEnv));
    Assert.Equal(cfg["explicitPath"]!.GetValue<string>(), DuckDbUtilities.ChoosePath(new DuckDbConfig(Path: ":memory:"), emptyEnv));
    Assert.True(JsonNode.DeepEquals(
      cfg["defaultOptions"],
      JsonSerializer.SerializeToNode(DuckDbUtilities.InstanceOptionsFor(null, emptyEnv))));
    Assert.True(JsonNode.DeepEquals(
      cfg["customOptions"],
      JsonSerializer.SerializeToNode(DuckDbUtilities.InstanceOptionsFor(
        new DuckDbConfig(
          MemoryLimit: "256MB",
          Threads: 2,
          ReadOnly: true,
          Config: new Dictionary<string, string> { ["custom_key"] = "val" }),
        emptyEnv))));

    // Real DuckDB pool tests
    var bonds = new Bonds([]);
    var dbApi = new DatabaseApi(bonds);
    var pool = new DuckDbPool(new DuckDbConfig(Path: ":memory:", AcquireTimeoutMillis: 120), dbApi);
    dbApi.SetPool(pool);

    var expPool = expected["pool"]!;
    var complex = await pool.Query(
      "SELECT $2::INTEGER AS \"$1?\", '$1''?' AS literal, $tag$$8::INT ?$tag$ AS body, $1::VARCHAR AS first, /* $5 ? */ $2::INTEGER AS repeated -- $9 ?",
      "text",
      42);
    Assert.True(JsonNode.DeepEquals(expPool["complexPlaceholder"], complex.Rows[0]));

    var qMark = await pool.Query("SELECT ? AS a, ? AS b", "goose", 7);
    Assert.True(JsonNode.DeepEquals(expPool["qMark"], qMark.Rows[0]));

    await pool.Query("CREATE TABLE counters (v INT)");
    var multiBoundErr = await Assert.ThrowsAsync<InvalidOperationException>(() =>
      pool.Query("INSERT INTO counters VALUES (1); SELECT $1::INT", 2));
    Assert.Contains("multiple statements", multiBoundErr.Message, StringComparison.OrdinalIgnoreCase);
    Assert.Equal(expPool["countersAfterReject"]!.GetValue<int>(), (await pool.Query("SELECT * FROM counters")).Rows.Count);

    await pool.Query("CREATE TABLE multi (a INT)");
    var multiLast = await pool.Query("INSERT INTO multi VALUES (1); INSERT INTO multi VALUES (2); SELECT count(*) AS n FROM multi");
    Assert.True(JsonNode.DeepEquals(expPool["multiLast"], multiLast.Rows[0]));

    await pool.Query("CREATE TABLE rc (a INT)");
    Assert.Equal(expPool["rcInsert"]!.GetValue<long>(), (await pool.Query("INSERT INTO rc VALUES (1), (2)")).RowCount);
    Assert.Equal(expPool["rcUpdate"]!.GetValue<long>(), (await pool.Query("UPDATE rc SET a = 9 WHERE a = 1")).RowCount);
    Assert.Equal(expPool["rcDelete"]!.GetValue<long>(), (await pool.Query("DELETE FROM rc WHERE a = 9")).RowCount);
    var rcRet = await pool.Query("INSERT INTO rc VALUES (10), (20) RETURNING *");
    Assert.Equal(expPool["rcReturningCount"]!.GetValue<long>(), rcRet.RowCount);
    Assert.Equal(expPool["rcSelect"]!.GetValue<long>(), (await pool.Query("SELECT * FROM rc")).RowCount);

    await pool.Query("CREATE TABLE vals (id UUID, ts TIMESTAMPTZ, j JSON, bl BLOB, l INT[])");
    await pool.Query(
      "INSERT INTO vals (id, ts, j, bl, l) VALUES (?, ?, ?, ?, ?)",
      "0b6d3f1e-4c1a-4d6e-9a52-9e64bf0a1234",
      new DateTimeOffset(2026, 10, 24, 6, 0, 0, TimeSpan.Zero),
      new JsonObject { ["k"] = 1 },
      new byte[] { 1, 2, 3 },
      new[] { 4, 5 });
    var valRow = (await pool.Query("SELECT ts, j, l FROM vals")).Rows[0]!.AsObject();
    Assert.Equal(expPool["valRow"]!["ts"]!.GetValue<string>(), valRow["ts"]!.GetValue<string>());
    Assert.Equal(expPool["valRow"]!["j"]!.GetValue<string>(), valRow["j"]!.GetValue<string>());
    Assert.True(JsonNode.DeepEquals(expPool["valRow"]!["l"], valRow["l"]));

    var huge = await pool.Query("SELECT 170141183460469231731687303715884105727 AS v");
    Assert.Equal(expPool["hugeInt"]!.GetValue<string>(), huge.Rows[0]!["v"]!.GetValue<string>());

    var missingErr = await Assert.ThrowsAsync<InvalidOperationException>(() => pool.Query("SELECT * FROM missing_table"));
    Assert.Contains("— in: SELECT * FROM missing_table", missingErr.Message);

    // Transactions & connect()
    await pool.Query("CREATE TABLE tx_tbl (v INT)");
    var tx1 = await pool.Transaction();
    await tx1.Query("INSERT INTO tx_tbl VALUES (1)");
    await tx1.Commit();
    var rbAfterCommit = await Assert.ThrowsAsync<InvalidOperationException>(() => tx1.Rollback());
    Assert.Equal(expPool["rollbackAfterCommitErr"]!["message"]!.GetValue<string>(), rbAfterCommit.Message);
    var qAfterCommit = await Assert.ThrowsAsync<InvalidOperationException>(() => tx1.Query("SELECT 1"));
    Assert.Equal(expPool["queryAfterCommitErr"]!["message"]!.GetValue<string>(), qAfterCommit.Message);

    var tx2 = await pool.Transaction();
    await tx2.Query("INSERT INTO tx_tbl VALUES (2)");
    var timeoutErr = await Assert.ThrowsAsync<InvalidOperationException>(() => pool.Query("SELECT 1"));
    Assert.Equal(expPool["timeoutErr"]!["message"]!.GetValue<string>(), timeoutErr.Message);
    await tx2.Rollback();
    Assert.Equal(
      expPool["txCountAfterRollback"]!.GetValue<long>(),
      (await pool.Query("SELECT count(*) AS n FROM tx_tbl")).Rows[0]!["n"]!.GetValue<long>());

    await Assert.ThrowsAsync<InvalidOperationException>(() =>
      dbApi.WithTransaction(async () =>
      {
        await pool.Query("INSERT INTO tx_tbl VALUES ($1)", 3);
        await dbApi.WithTransaction<int>(async () =>
        {
          await pool.Query("INSERT INTO tx_tbl VALUES (?)", 4);
          throw new InvalidOperationException("cancel");
        });
        return 0;
      }));
    Assert.Equal(
      expPool["txCountAfterNestedRollback"]!.GetValue<long>(),
      (await pool.Query("SELECT count(*) AS n FROM tx_tbl")).Rows[0]!["n"]!.GetValue<long>());

    var conn = await pool.Connect();
    await conn.Query("BEGIN");
    await conn.Query("INSERT INTO tx_tbl VALUES (99)");
    await conn.DisposeAsync();
    var qAfterRelease = await Assert.ThrowsAsync<InvalidOperationException>(() => conn.Query("SELECT 1"));
    Assert.Equal(expPool["queryAfterReleaseErr"]!["message"]!.GetValue<string>(), qAfterRelease.Message);
    Assert.Equal(
      expPool["txCountAfterConnRelease"]!.GetValue<long>(),
      (await pool.Query("SELECT count(*) AS n FROM tx_tbl")).Rows[0]!["n"]!.GetValue<long>());

    // DataStore CRUD
    await pool.Query("""
      CREATE TABLE items (
        id UUID PRIMARY KEY,
        name VARCHAR NOT NULL,
        flag BOOLEAN NOT NULL DEFAULT false,
        meta JSON,
        score INTEGER,
        created_at TIMESTAMPTZ DEFAULT now()
      )
      """);
    var store = new DuckDbStore(pool, dbApi);
    var expStore = expected["store"]!;
    var c1 = await store.Create("items", new JsonObject { ["name"] = "Duck", ["score"] = 3, ["flag"] = true, ["meta"] = new JsonObject { ["nested"] = new JsonArray(1, 2) } });
    var c2 = await store.Create("items", new JsonObject { ["name"] = "duckling", ["score"] = 1, ["flag"] = false });
    var c3 = await store.Create("items", new JsonObject { ["name"] = "GOOSE", ["score"] = 2, ["flag"] = true });
    Assert.Equal(expStore["createdAffected"]!.GetValue<long>(), c1.Affected);
    var foundById = await store.FindById("items", c1.Data!["id"]!.GetValue<string>());
    Assert.True(JsonNode.DeepEquals(expStore["foundMeta"], foundById!["meta"]));
    Assert.Null(await store.FindById("items", "0b6d3f1e-4c1a-4d6e-9a52-9e64bf0a9999"));
    Assert.Equal(expStore["gt1"]!.GetValue<int>(), (await store.FindMany("items", Json(new { where = new[] { new { field = "score", @operator = ">", value = 1 } } }))).Count);
    Assert.Equal(expStore["inEmpty"]!.GetValue<int>(), (await store.FindMany("items", Json(new { where = new[] { new { field = "score", @operator = "in", value = Array.Empty<int>() } } }))).Count);
    Assert.Equal(expStore["notInEmpty"]!.GetValue<int>(), (await store.FindMany("items", Json(new { where = new[] { new { field = "score", @operator = "not_in", value = Array.Empty<int>() } } }))).Count);
    Assert.Equal(expStore["likeCount"]!.GetValue<int>(), (await store.FindMany("items", Json(new { where = new[] { new { field = "name", @operator = "like", value = "duck%" } } }))).Count);
    await store.Create("items", new JsonObject { ["name"] = "a%b", ["score"] = 0 });
    Assert.Equal(expStore["ilikePctCount"]!.GetValue<int>(), (await store.FindMany("items", Json(new { where = new[] { new { field = "name", @operator = "ilike", value = "%" } } }))).Count);
    var ordered = await store.FindMany("items", Json(new
    {
      orderBy = new[] { new { field = "score", direction = "desc" } },
      limit = 2,
      offset = 1,
      select = new[] { "score" }
    }));
    Assert.Equal(
      expStore["orderedScores"]!.AsArray().Select(n => n!.GetValue<int>()).ToArray(),
      ordered.Select(r => r!["score"]!.GetValue<int>()).ToArray());
    var emptyUpd = await store.UpdateById("items", c1.Data!["id"]!.GetValue<string>(), new JsonObject());
    Assert.Equal(expStore["emptyUpdateAffected"]!.GetValue<long>(), emptyUpd.Affected);
    var realUpd = await store.UpdateById("items", c2.Data!["id"]!.GetValue<string>(), new JsonObject { ["name"] = "updated-duckling" });
    Assert.Equal(expStore["realUpdateName"]!.GetValue<string>(), realUpd.Data!["name"]!.GetValue<string>());
    var updMany = await store.UpdateMany("items", Json(new[] { new { field = "score", @operator = "=", value = 2 } }), new JsonObject { ["flag"] = false });
    Assert.Equal(expStore["updateManyAffected"]!.GetValue<long>(), updMany.Affected);
    var delId = await store.DeleteById("items", c3.Data!["id"]!.GetValue<string>());
    Assert.Equal(expStore["deleteByIdAffected"]!.GetValue<long>(), delId.Affected);

    var se = expStore["storeErrors"]!;
    Assert.Equal(
      se["emptyUpdateMany"]!["message"]!.GetValue<string>(),
      (await Assert.ThrowsAsync<ArgumentException>(() => store.UpdateMany("items", Json(Array.Empty<object>()), new JsonObject { ["name"] = "x" }))).Message);
    Assert.Equal(
      se["emptyDeleteMany"]!["message"]!.GetValue<string>(),
      (await Assert.ThrowsAsync<ArgumentException>(() => store.DeleteMany("items", Json(Array.Empty<object>())))).Message);
    Assert.Equal(
      se["badIdent"]!["message"]!.GetValue<string>(),
      (await Assert.ThrowsAsync<ArgumentException>(() => store.FindMany("items; DROP TABLE items"))).Message);
    Assert.Equal(
      se["listForScalar"]!["message"]!.GetValue<string>(),
      (await Assert.ThrowsAsync<ArgumentException>(() => store.FindMany("items", Json(new { where = new[] { new { field = "name", @operator = "=", value = new[] { "a" } } } })))).Message);
    Assert.Equal(
      se["scalarForIn"]!["message"]!.GetValue<string>(),
      (await Assert.ThrowsAsync<ArgumentException>(() => store.FindMany("items", Json(new { where = new[] { new { field = "name", @operator = "in", value = "a" } } })))).Message);
    Assert.Equal(
      se["badOperator"]!["message"]!.GetValue<string>(),
      (await Assert.ThrowsAsync<ArgumentException>(() => store.FindMany("items", Json(new { where = new[] { new { field = "name", @operator = "CONTAINS", value = "x" } } })))).Message);
    var missingTblErr = await Assert.ThrowsAsync<InvalidOperationException>(() => store.FindMany("missing_table"));
    Assert.EndsWith("(table \"missing_table\")", missingTblErr.Message, StringComparison.Ordinal);

    // Rolled-back table discards JSON column metadata cache
    await Assert.ThrowsAsync<InvalidOperationException>(() =>
      dbApi.WithTransaction<int>(async () =>
      {
        await pool.Query("CREATE TABLE dynamic (id INT, meta JSON)");
        var created = await store.Create("dynamic", new JsonObject { ["id"] = 1, ["meta"] = new JsonObject { ["a"] = 1 } });
        Assert.Equal(1, created.Data!["meta"]!["a"]!.GetValue<int>());
        throw new InvalidOperationException("cancel");
      }));
    await pool.Query("CREATE TABLE dynamic (id INT, meta VARCHAR)");
    var varcharRow = await store.Create("dynamic", new JsonObject { ["id"] = 1, ["meta"] = "{\"a\":1}" });
    Assert.Equal("{\"a\":1}", varcharRow.Data!["meta"]!.GetValue<string>());

    var statsBeforeEnd = pool.Stats();
    Assert.Equal(expPool["statsBeforeEnd"]!["total"]!.GetValue<int>(), statsBeforeEnd.Total);
    Assert.Equal(expPool["statsBeforeEnd"]!["idle"]!.GetValue<int>(), statsBeforeEnd.Idle);
    Assert.Equal(expPool["statsBeforeEnd"]!["waiting"]!.GetValue<int>(), statsBeforeEnd.Waiting);
    await pool.End();
    await pool.End();
    var afterEndErr = await Assert.ThrowsAsync<InvalidOperationException>(() => pool.Query("SELECT 1"));
    Assert.Equal(expPool["queryAfterEndErr"]!["message"]!.GetValue<string>(), afterEndErr.Message);

    // File-backed migrations + lifecycle
    var temp = Directory.CreateTempSubdirectory();
    try
    {
      var migDir = Path.Combine(temp.FullName, "migrations");
      var otherDir = Path.Combine(temp.FullName, "other-migrations");
      Directory.CreateDirectory(migDir);
      Directory.CreateDirectory(otherDir);
      File.WriteAllText(
        Path.Combine(migDir, "0001_pg.sql"),
        """
        CREATE TABLE pg (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), meta JSONB NOT NULL DEFAULT '{}'::jsonb, made_at TIMESTAMPTZ DEFAULT now());
        CREATE INDEX pg_meta_idx ON pg USING btree (meta);
        INSERT INTO pg (meta) VALUES ('{"ok":true}'::jsonb);
        """);
      File.WriteAllText(Path.Combine(migDir, "0002_wrapped.sql"), "BEGIN; CREATE TABLE wrapped (x INT); COMMIT;");
      File.WriteAllText(Path.Combine(otherDir, "0001_pg.sql"), "CREATE TABLE other_t (x INT);");

      var dbFile = Path.Combine(temp.FullName, "nested", "app.duckdb");
      var fp = new DuckDbPool(new DuckDbConfig(Path: dbFile));
      await DuckDbMigrator.ApplyMigrations(fp, migDir);
      await DuckDbMigrator.ApplyMigrations(fp, migDir);
      await DuckDbMigrator.ApplyMigrations(fp, otherDir, new MigrationOptions(Namespace: "other"));

      var expMig = expected["migrations"]!;
      var ledgerFiles = (await fp.Query($"SELECT file FROM \"{DuckDbMigrator.MigrationLedger}\" ORDER BY file"))
        .Rows.Select(r => r!["file"]!.GetValue<string>()).ToArray();
      Assert.Equal(expMig["ledgerFiles"]!.AsArray().Select(n => n!.GetValue<string>()).ToArray(), ledgerFiles);
      Assert.Equal(expMig["pgRowCount"]!.GetValue<long>(), (await fp.Query("SELECT count(*) AS n FROM pg")).Rows[0]!["n"]!.GetValue<long>());
      Assert.True(new FileInfo(dbFile).Length > 0);

      var badDir = Path.Combine(temp.FullName, "bad-mig");
      Directory.CreateDirectory(badDir);
      File.WriteAllText(Path.Combine(badDir, "0001_broken.sql"), "BEGIN; CREATE TABLE partial (v INT); COMMIT; SELECT missing;");
      var interiorErr = await Assert.ThrowsAsync<InvalidOperationException>(() => DuckDbMigrator.ApplyMigrations(fp, badDir));
      Assert.Contains("commit atomically", interiorErr.Message);
      Assert.Equal(
        expMig["partialTables"]!.GetValue<int>(),
        (await fp.Query("SELECT table_name FROM information_schema.tables WHERE table_name = 'partial'")).Rows.Count);
      await fp.End();
    }
    finally
    {
      temp.Delete(true);
    }
  }

  [Fact]
  public async Task MotherDuckDatabaseMatchesPublishedContract()
  {
    var expected = await Published.RunJson("embedded-database-bonds.mjs", """{"mode":"motherduck"}""");

    Assert.True(ReferenceEquals(MotherDuckCapabilities.SqlCapabilities, DuckDbCapabilities.SqlCapabilities));
    AssertCapabilitiesMatch(MotherDuckCapabilities.SqlCapabilities, expected["sqlCapabilities"]!);
    Assert.Equal(MotherDuckPool.DefaultTokenEnv, expected["defaultTokenEnv"]!.GetValue<string>());

    var envMap = new Dictionary<string, string?>(StringComparer.Ordinal);
    Func<string, string?> readEnv = k => envMap.TryGetValue(k, out var v) ? v : null;

    var cs = expected["connectionStrings"]!;
    Assert.Equal(cs["defaultConn"]!.GetValue<string>(), MotherDuckPool.ChooseConnectionString(null, readEnv));
    envMap["MOTHERDUCK_DATABASE"] = "md:from_env";
    Assert.Equal(cs["envConn"]!.GetValue<string>(), MotherDuckPool.ChooseConnectionString(null, readEnv));
    Assert.Equal(
      cs["explicitConn"]!.GetValue<string>(),
      MotherDuckPool.ChooseConnectionString(new MotherDuckConfig(ConnectionString: "md:explicit?session_name=s"), readEnv));
    envMap.Remove("MOTHERDUCK_DATABASE");

    var toks = expected["tokens"]!;
    Assert.Null(MotherDuckPool.ResolveToken(null, readEnv));
    envMap["MOTHERDUCK_TOKEN"] = "tok-env";
    envMap["OTHER_MD_TOKEN"] = "tok-other";
    Assert.Equal(toks["envToken"]!.GetValue<string>(), MotherDuckPool.ResolveToken(null, readEnv));
    Assert.Equal(toks["customEnvToken"]!.GetValue<string>(), MotherDuckPool.ResolveToken(new MotherDuckConfig(TokenEnv: "OTHER_MD_TOKEN"), readEnv));
    Assert.Equal(toks["configToken"]!.GetValue<string>(), MotherDuckPool.ResolveToken(new MotherDuckConfig(Token: "tok-config"), readEnv));

    // Missing token fails with ConfigNotConfiguredException (503, config.notConfigured) matching published message
    envMap.Clear();
    var bonds = new Bonds([]);
    var secrets = new Secrets(bonds, new InstalledBonds(["@molecule/api-database-motherduck"]));
    var analyticsSink = new RecordingAnalytics();
    bonds.Bond("analytics", analyticsSink);
    var analytics = new AnalyticsApi(bonds);
    var dbApi = new DatabaseApi(bonds);

    var unconfigured = new MotherDuckPool(env: readEnv, secrets: secrets, analytics: analytics);
    var idleStats = unconfigured.Stats()!;
    Assert.Equal(expected["statsIdle"]!["total"]!.GetValue<int>(), idleStats.Total);
    Assert.Equal(expected["statsIdle"]!["idle"]!.GetValue<int>(), idleStats.Idle);
    Assert.Equal(expected["statsIdle"]!["waiting"]!.GetValue<int>(), idleStats.Waiting);

    var missingErr = await Assert.ThrowsAsync<ConfigNotConfiguredException>(() => unconfigured.Query("SELECT 1"));
    Assert.Equal(expected["missingTokenErr"]!["statusCode"]!.GetValue<int>(), missingErr.StatusCode);
    Assert.Equal(expected["missingTokenErr"]!["errorKey"]!.GetValue<string>(), missingErr.ErrorKey);
    Assert.Equal(expected["missingTokenErr"]!["message"]!.GetValue<string>(), missingErr.Message);
    await unconfigured.End();
    var endedErr = await Assert.ThrowsAsync<InvalidOperationException>(() => unconfigured.Query("SELECT 1"));
    Assert.Equal(expected["endedErr"]!["message"]!.GetValue<string>(), endedErr.Message);

    // Lowercase motherduck_token auto-read fallback + extra config merge
    envMap["motherduck_token"] = "tok-lower";
    var (lowerCs, lowerOpts) = MotherDuckPool.ResolveConnectionOptions(
      new MotherDuckConfig(Config: new Dictionary<string, string> { ["connection_timeout"] = "5" }),
      readEnv,
      secrets);
    Assert.Equal("md:", lowerCs);
    Assert.False(lowerOpts.ContainsKey("motherduck_token"));
    Assert.Equal("5", lowerOpts["connection_timeout"]);

    // MotherDuckPool with injectable real DuckDB instance verifies query/tx/store/migrator/telemetry wiring
    envMap.Clear();
    envMap["MOTHERDUCK_TOKEN"] = "tok-live";
    string? seenConnStr = null;
    IReadOnlyDictionary<string, string>? seenOpts = null;
    var mdPool = new MotherDuckPool(
      new MotherDuckConfig(ConnectionString: "md:analytics"),
      dbApi,
      readEnv,
      secrets,
      analytics,
      instanceOpener: async (connStr, opts) =>
      {
        seenConnStr = connStr;
        seenOpts = opts;
        return await DuckDbInstanceRegistry.AcquireInstanceAsync(new DuckDbConfig(Path: ":memory:"));
      });
    dbApi.SetPool(mdPool);
    var ping = await mdPool.Query("SELECT $1::INT AS v", 7);
    Assert.Equal("md:analytics", seenConnStr);
    Assert.Equal("tok-live", seenOpts!["motherduck_token"]);
    Assert.Equal(7, ping.Rows[0]!["v"]!.GetValue<int>());

    var mdStore = MotherDuckStore.CreateStore(mdPool, dbApi);
    await mdPool.Query("CREATE TABLE events (id UUID PRIMARY KEY, label VARCHAR, meta JSON)");
    var ev = await mdStore.Create("events", new JsonObject { ["label"] = "click", ["meta"] = new JsonObject { ["n"] = 1 } });
    Assert.Equal(1, ev.Affected);
    Assert.Equal(1, ev.Data!["meta"]!["n"]!.GetValue<int>());

    analyticsSink.Events.Clear();
    analytics.ResetBondFailureThrottleForTests();
    await Assert.ThrowsAsync<InvalidOperationException>(() => mdPool.Query("SELECT * FROM no_such_md_table"));
    Assert.Contains(analyticsSink.Events, e =>
      e.Name == "bond.failure" &&
      e.Properties != null &&
      e.Properties["bond"].ToString() == "database-motherduck" &&
      e.Properties["operation"].ToString() == "query");
    await mdPool.End();
  }

  [Fact]
  public async Task PgliteDatabaseMatchesPublishedContract()
  {
    var expected = await Published.RunJson("embedded-database-bonds.mjs", """{"mode":"pglite"}""");

    AssertCapabilitiesMatch(PgliteCapabilities.SqlCapabilities, expected["sqlCapabilities"]!);

    var dirRes = expected["dataDirResolution"]!;
    Assert.Equal(PgliteInstanceRegistry.MemoryDataDir, dirRes["memoryConst"]!.GetValue<string>());
    Assert.Equal(PgliteInstanceRegistry.DefaultNodeDataDir, dirRes["defaultNodeConst"]!.GetValue<string>());
    var envMap = new Dictionary<string, string?>(StringComparer.Ordinal);
    Func<string, string?> readEnv = k => envMap.TryGetValue(k, out var v) ? v : null;
    Assert.Equal(dirRes["defaultChosen"]!.GetValue<string>(), PgliteInstanceRegistry.ChooseDataDir(null, readEnv));
    Assert.Equal(dirRes["explicitChosen"]!.GetValue<string>(), PgliteInstanceRegistry.ChooseDataDir(new PgliteConfig(DataDir: "memory://"), readEnv));
    envMap["PGLITE_DATA_DIR"] = "idb://from-env";
    Assert.Equal(dirRes["envChosen"]!.GetValue<string>(), PgliteInstanceRegistry.ChooseDataDir(null, readEnv));

    var temp = Directory.CreateTempSubdirectory();
    try
    {
      // Isolation
      await using var a = new PglitePool(new PgliteConfig(DataDir: "memory://"));
      await using var b = new PglitePool(new PgliteConfig(DataDir: "memory://"));
      await a.Query("CREATE TABLE only_in_a (v int)");
      var isoErr = await Assert.ThrowsAsync<PgliteException>(() => b.Query("SELECT * FROM only_in_a"));
      Assert.Equal(expected["isolationCode"]!.GetValue<string>(), isoErr.Code);

      // Multi-statement, rowCount, int8AsString, parsers
      var multiRes = await a.Query("CREATE TABLE m (v int); INSERT INTO m VALUES (1), (2); SELECT v FROM m ORDER BY v");
      Assert.True(JsonNode.DeepEquals(expected["multiRes"]!["rows"], multiRes.Rows));
      Assert.Equal(expected["multiRes"]!["rowCount"]!.GetValue<long>(), multiRes.RowCount);
      var ddlRes = await a.Query("CREATE TABLE n (v int)");
      Assert.Null(ddlRes.RowCount);

      var int8Default = (await a.Query("SELECT 5::int8 AS small, COUNT(*) AS c FROM m")).Rows[0]!;
      Assert.True(JsonNode.DeepEquals(expected["int8Default"], int8Default));

      await using var int8NumPool = new PglitePool(new PgliteConfig(DataDir: "memory://", Int8AsString: false));
      var int8Num = (await int8NumPool.Query("SELECT 5::int8 AS small")).Rows[0]!;
      Assert.True(JsonNode.DeepEquals(expected["int8Num"], int8Num));

      await using var parserPool = new PglitePool(new PgliteConfig(
        DataDir: "memory://",
        Parsers: new Dictionary<int, Func<string, JsonNode?>>
        {
          [1700] = v => JsonValue.Create(double.Parse(v, CultureInfo.InvariantCulture))
        }));
      var parserRow = (await parserPool.Query("SELECT 1.25::numeric AS n, 3::int8 AS b")).Rows[0]!;
      Assert.True(JsonNode.DeepEquals(expected["parserRow"], parserRow));

      // Persistence + shared ref-counted instance across pools
      var persistDir = Path.Combine(temp.FullName, "nested", "db");
      var p1 = new PglitePool(new PgliteConfig(DataDir: persistDir));
      await p1.Query("CREATE TABLE kept (v text)");
      await p1.Query("INSERT INTO kept VALUES ($1)", "still here");
      Assert.Equal(Path.GetFullPath(persistDir), p1.DataDir);
      var p2 = new PglitePool(new PgliteConfig(DataDir: persistDir));
      var expPersist = expected["persistence"]!;
      Assert.True(JsonNode.DeepEquals(expPersist["sharedCount"], (await p2.Query("SELECT COUNT(*) AS c FROM kept")).Rows[0]));
      await p1.End();
      Assert.True(JsonNode.DeepEquals(expPersist["stillOpenAfterFirstEnd"], (await p2.Query("SELECT v FROM kept")).Rows[0]));
      await p2.End();
      await using var p3 = new PglitePool(new PgliteConfig(DataDir: persistDir));
      Assert.True(JsonNode.DeepEquals(expPersist["reopenedRow"], (await p3.Query("SELECT v FROM kept")).Rows[0]));

      // Single-connection lock, connect(), transaction(), withTransaction()
      var bonds = new Bonds([]);
      var dbApi = new DatabaseApi(bonds);
      await using var lp = new PglitePool(new PgliteConfig(DataDir: "memory://", AcquireTimeoutMillis: 60), dbApi);
      dbApi.SetPool(lp);
      await lp.Query("CREATE TABLE tx_t (v int)");

      var expLock = expected["locking"]!;
      var conn = await lp.Connect();
      Assert.Equal(expLock["statsLocked"]!["idle"]!.GetValue<int>(), lp.Stats().Idle);
      var connTimeout = await Assert.ThrowsAsync<InvalidOperationException>(() => lp.Query("SELECT 1"));
      Assert.Equal(expLock["connectTimeoutErr"]!["message"]!.GetValue<string>(), connTimeout.Message);
      await conn.DisposeAsync();
      var releasedErr = await Assert.ThrowsAsync<InvalidOperationException>(() => conn.Query("SELECT 1"));
      Assert.Equal(expLock["releasedConnErr"]!["message"]!.GetValue<string>(), releasedErr.Message);
      Assert.Equal(expLock["statsIdle"]!["idle"]!.GetValue<int>(), lp.Stats().Idle);

      var tx = await lp.Transaction();
      await tx.Query("INSERT INTO tx_t VALUES (1)");
      await tx.Rollback();
      var commitAfterRb = await Assert.ThrowsAsync<InvalidOperationException>(() => tx.Commit());
      Assert.Equal(expLock["commitAfterRollbackErr"]!["message"]!.GetValue<string>(), commitAfterRb.Message);
      var queryAfterFin = await Assert.ThrowsAsync<InvalidOperationException>(() => tx.Query("SELECT 1"));
      Assert.Equal(expLock["queryAfterFinishErr"]!["message"]!.GetValue<string>(), queryAfterFin.Message);

      string? nestedMsg = null;
      await Assert.ThrowsAsync<InvalidOperationException>(() =>
        dbApi.WithTransaction<int>(async () =>
        {
          await lp.Query("INSERT INTO tx_t VALUES ($1)", 5);
          nestedMsg = (await Assert.ThrowsAsync<InvalidOperationException>(() => lp.Connect())).Message;
          throw new InvalidOperationException("abort");
        }));
      Assert.Equal(expLock["nestedConnectErr"]!["message"]!.GetValue<string>(), nestedMsg);
      Assert.Equal(expLock["txRowsAfterAbort"]!.GetValue<int>(), (await lp.Query("SELECT * FROM tx_t")).Rows.Count);

      // DataStore CRUD + UUID 22P02 + JSONB
      await lp.Exec("""
        CREATE TABLE items (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          name TEXT NOT NULL,
          meta JSONB,
          score INT
        );
        """);
      var store = new PgliteStore(lp, dbApi);
      var expStore = expected["store"]!;
      var sc1 = await store.Create("items", new JsonObject { ["name"] = "Alpha", ["meta"] = new JsonObject { ["tags"] = new JsonArray("a", "b") }, ["score"] = 10 });
      var sc2 = await store.Create("items", new JsonObject { ["name"] = "beta%", ["meta"] = new JsonObject { ["k"] = 2 }, ["score"] = 20 });
      Assert.True(JsonNode.DeepEquals(expStore["createdMeta"], sc1.Data!["meta"]));
      Assert.Equal(expStore["secondName"]!.GetValue<string>(), sc2.Data!["name"]!.GetValue<string>());
      Assert.Null(await store.FindById("items", "not-a-uuid"));
      var badUuidUpd = await store.UpdateById("items", "not-a-uuid", new JsonObject { ["name"] = "x" });
      Assert.Null(badUuidUpd.Data);
      Assert.Equal(0, badUuidUpd.Affected);
      Assert.Equal(0, (await store.DeleteById("items", "not-a-uuid")).Affected);
      Assert.Equal(expStore["inRes"]!.GetValue<int>(), (await store.FindMany("items", Json(new { where = new[] { new { field = "score", @operator = "in", value = new[] { 10 } } } }))).Count);
      Assert.Equal(expStore["inEmpty"]!.GetValue<int>(), (await store.FindMany("items", Json(new { where = new[] { new { field = "score", @operator = "in", value = Array.Empty<int>() } } }))).Count);
      Assert.Equal(expStore["notInEmpty"]!.GetValue<int>(), (await store.FindMany("items", Json(new { where = new[] { new { field = "score", @operator = "not_in", value = Array.Empty<int>() } } }))).Count);
      Assert.Equal(expStore["ilikePct"]!.GetValue<int>(), (await store.FindMany("items", Json(new { where = new[] { new { field = "name", @operator = "ilike", value = "%" } } }))).Count);
      Assert.Equal(expStore["likePat"]!.GetValue<int>(), (await store.FindMany("items", Json(new { where = new[] { new { field = "name", @operator = "like", value = "alph%" } } }))).Count);
      Assert.Equal(expStore["emptyUpdateAffected"]!.GetValue<long>(), (await store.UpdateById("items", sc1.Data!["id"]!.GetValue<string>(), new JsonObject())).Affected);

      // Migrations & idempotency
      await using var mp = new PglitePool(new PgliteConfig(DataDir: "memory://"));
      var initSql = """
        CREATE TABLE IF NOT EXISTS "todos" (
          "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          "title" TEXT NOT NULL,
          "meta" JSONB NOT NULL DEFAULT '{}'::jsonb,
          "created_at" TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        CREATE INDEX IF NOT EXISTS "todos_title_idx" ON "todos" USING btree ("title");
        """;
      var tagsSql = """
        CREATE TABLE IF NOT EXISTS "tags" ("id" UUID NOT NULL);
        ALTER TABLE "tags" ADD CONSTRAINT "tags_pkey" PRIMARY KEY ("id");
        """;
      PgliteMigration[] migs = [new("0002_tags.sql", tagsSql), new("0001_init.sql", initSql)];
      await PgliteMigrator.ApplyMigrations(mp, migs);
      await PgliteMigrator.ApplyMigrations(mp, migs);
      var expMig = expected["migrations"]!;
      var ledger = (await mp.Query($"SELECT \"file\" FROM \"{PgliteMigrator.MigrationLedger}\" ORDER BY \"file\""))
        .Rows.Select(r => r!["file"]!.GetValue<string>()).ToArray();
      Assert.Equal(expMig["ledger"]!.AsArray().Select(n => n!.GetValue<string>()).ToArray(), ledger);

      var brokenErr = await Assert.ThrowsAsync<AggregateException>(() =>
        PgliteMigrator.ApplyMigrations(mp,
        [
          new("0003_bad.sql", "CREATE TABLE oops ("),
          new("0004_worse.sql", "ALTER TABLE \"missing\" ADD COLUMN x int")
        ]));
      Assert.Contains("2 file(s)", brokenErr.Message);
      Assert.Contains("0003_bad.sql", brokenErr.Message);
      Assert.Contains("0004_worse.sql", brokenErr.Message);

      var idemp = expMig["idempotencyChecks"]!;
      Assert.Equal(idemp["dupTable"]!.GetValue<bool>(), PgliteMigrator.IsIdempotencyError(new PgliteException("42P07", "dup")));
      Assert.Equal(idemp["missingColWithPhrase"]!.GetValue<bool>(), PgliteMigrator.IsIdempotencyError(new PgliteException("42703", "column \"already exists\" does not exist")));
      Assert.Equal(idemp["invalidPartition42P16"]!.GetValue<bool>(), PgliteMigrator.IsIdempotencyError(new PgliteException("42P16", "invalid partition key")));
      Assert.Equal(idemp["multiPk42P16"]!.GetValue<bool>(), PgliteMigrator.IsIdempotencyError(new PgliteException("42P16", "multiple primary keys for table \"tags\" are not allowed")));
      Assert.Equal(idemp["syntax42601"]!.GetValue<bool>(), PgliteMigrator.IsIdempotencyError(new PgliteException("42601", "syntax error")));

      var endPool = new PglitePool(new PgliteConfig(DataDir: "memory://"));
      await endPool.Query("SELECT 1");
      await endPool.End();
      await endPool.End();
      var endErr = await Assert.ThrowsAsync<InvalidOperationException>(() => endPool.Query("SELECT 1"));
      Assert.Equal(expLock["queryAfterEndErr"]!["message"]!.GetValue<string>(), endErr.Message);
    }
    finally
    {
      temp.Delete(true);
    }
  }
}
