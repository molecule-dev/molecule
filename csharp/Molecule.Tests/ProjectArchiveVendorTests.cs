using DuckDB.NET.Data;
using Molecule.Api;
using System.Globalization;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public sealed class ProjectArchiveVendorTests
{
  static readonly JsonSerializerOptions CamelJson = new()
  {
    PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
    Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping
  };

  static async Task<string?> CaptureError(Func<Task> action)
  {
    try
    {
      await action();
      return null;
    }
    catch (Exception ex)
    {
      return ex.Message;
    }
  }

  static JsonNode ToNode<T>(T value) => JsonSerializer.SerializeToNode(value, CamelJson)!;

  sealed class FixedClock(DateTimeOffset now) : TimeProvider
  {
    public override DateTimeOffset GetUtcNow() => now;
  }

  sealed class MemoryArchiveUploads(
    bool withoutGetFile = false,
    byte[]? corruptOnRead = null,
    bool withoutId = false) : IProjectArchiveUploads
  {
    public Dictionary<string, byte[]> Store { get; } = new(StringComparer.Ordinal);
    public List<string> Deleted { get; } = [];
    public bool SupportsGetFile => !withoutGetFile;

    public Task<string> UploadAsync(
      string fieldname,
      byte[] content,
      string filename,
      string mimeType,
      CancellationToken cancel = default)
    {
      var id = withoutId ? "" : Guid.NewGuid().ToString();
      var copy = new byte[content.Length];
      Buffer.BlockCopy(content, 0, copy, 0, content.Length);
      Store[id] = copy;
      return Task.FromResult(id);
    }

    public Task<Stream?> GetFileStreamAsync(string storageId, CancellationToken cancel = default)
    {
      if (!Store.TryGetValue(storageId, out var stored)) return Task.FromResult<Stream?>(null);
      var bytes = corruptOnRead ?? stored;
      return Task.FromResult<Stream?>(new MemoryStream(bytes, writable: false));
    }

    public Task DeleteFileAsync(string storageId, CancellationToken cancel = default)
    {
      Deleted.Add(storageId);
      Store.Remove(storageId);
      return Task.CompletedTask;
    }
  }

  [Fact]
  public async Task D1ExternalStateMatchesPublishedContract()
  {
    var expected = await Published.RunJson("project-archive-vendors.mjs", """{"mode":"d1"}""");
    Assert.Equal(D1ExternalStateArchive.ProviderKind, expected["kind"]!.GetValue<string>());

    var root = Path.Combine(Path.GetTempPath(), "cs-d1-" + Guid.NewGuid().ToString("N"));
    Directory.CreateDirectory(root);
    try
    {
      var logFile = Path.Combine(root, "invocations.jsonl");
      var restoredFile = Path.Combine(root, "restored.sql");
      var stubPath = Path.Combine(root, "fake-wrangler");
      var stubScript =
        "#!/usr/bin/env node\n" +
        "const { appendFileSync, readFileSync, writeFileSync } = require('node:fs');\n" +
        "const args = process.argv.slice(2);\n" +
        $"appendFileSync({JsonSerializer.Serialize(logFile)}, JSON.stringify(args) + '\\n');\n" +
        "const cmd = args[1];\n" +
        "const dbName = args[2];\n" +
        "if (dbName === 'mol_fail') process.exit(1);\n" +
        "if (cmd === 'export') {\n" +
        "  const outIdx = args.indexOf('--output');\n" +
        "  const dest = args[outIdx + 1];\n" +
        "  if (dbName === 'mol_empty') {\n" +
        "    writeFileSync(dest, '');\n" +
        "  } else {\n" +
        "    writeFileSync(dest, 'CREATE TABLE t (id INT); INSERT INTO t VALUES (1); -- ' + dbName + '\\n');\n" +
        "  }\n" +
        "} else if (cmd === 'execute') {\n" +
        "  const fileIdx = args.indexOf('--file');\n" +
        "  const src = args[fileIdx + 1];\n" +
        $"  writeFileSync({JsonSerializer.Serialize(restoredFile)}, readFileSync(src, 'utf8'));\n" +
        "}\n";
      await File.WriteAllTextAsync(stubPath, stubScript, new UTF8Encoding(false));
      if (!OperatingSystem.IsWindows())
      {
        File.SetUnixFileMode(
          stubPath,
          UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute |
          UnixFileMode.GroupRead | UnixFileMode.GroupExecute |
          UnixFileMode.OtherRead | UnixFileMode.OtherExecute);
      }

      var workDir = Path.Combine(root, "work");
      Directory.CreateDirectory(workDir);

      var provider = new D1ExternalStateArchive(new D1ExternalStateConfig(
        DatabaseNames: _ => Task.FromResult<string[]?>(["mol_a", "mol_b"]),
        WranglerPath: stubPath));
      Assert.Equal("d1", provider.Kind);
      var cap = await provider.Capture(new("p1", workDir));

      var expCap = expected["capture"]!;
      var expRecords = expCap["records"]!.AsArray();
      Assert.Equal(expRecords.Count, cap.Records.Length);
      for (int i = 0; i < cap.Records.Length; i++)
      {
        Assert.Equal(expRecords[i]!["kind"]!.GetValue<string>(), cap.Records[i].Kind);
        Assert.Equal(expRecords[i]!["id"]!.GetValue<string>(), cap.Records[i].Id);
        Assert.Equal(expRecords[i]!["part"]!.GetValue<string>(), cap.Records[i].Part);
      }

      var expParts = expCap["parts"]!.AsArray();
      Assert.Equal(expParts.Count, cap.Parts.Length);
      for (int i = 0; i < cap.Parts.Length; i++)
      {
        Assert.Equal(expParts[i]!["path"]!.GetValue<string>(), cap.Parts[i].Path);
        Assert.Equal(expParts[i]!["kind"]!.GetValue<string>(), cap.Parts[i].Kind);
        Assert.True(JsonNode.DeepEquals(expParts[i]!["meta"], ToNode(cap.Parts[i].Meta)));
        Assert.Equal(expParts[i]!["content"]!.GetValue<string>(), Encoding.UTF8.GetString(cap.Parts[i].Content));
      }

      var localProvider = new D1ExternalStateArchive(new D1ExternalStateConfig(
        DatabaseNames: _ => Task.FromResult<string[]?>(["mol_local"]),
        WranglerPath: stubPath,
        WranglerArgs: ["--config", "wrangler.toml"],
        Remote: false));
      await localProvider.Capture(new("p1", workDir));

      var emptyCap = await new D1ExternalStateArchive(new D1ExternalStateConfig(
        DatabaseNames: _ => Task.FromResult<string[]?>([]),
        WranglerPath: stubPath)).Capture(new("p1", workDir));
      Assert.Empty(emptyCap.Parts);
      Assert.Empty(emptyCap.Records);
      Assert.Empty(expected["emptyCap"]!["parts"]!.AsArray());
      Assert.Empty(expected["emptyCap"]!["records"]!.AsArray());

      var extractDir = Path.Combine(root, "extract");
      Directory.CreateDirectory(extractDir);
      foreach (var part in cap.Parts)
      {
        var dest = Path.Combine(extractDir, part.Path);
        Directory.CreateDirectory(Path.GetDirectoryName(dest)!);
        await File.WriteAllBytesAsync(dest, part.Content);
      }

      var singleRestoreProvider = new D1ExternalStateArchive(new D1ExternalStateConfig(
        DatabaseNames: _ => Task.FromResult<string[]?>(["mol_a"]),
        WranglerPath: stubPath));
      await singleRestoreProvider.Restore(new("p1", [cap.Records[0]], p => Path.Combine(extractDir, p)));
      Assert.Equal(expected["restoredSql"]!.GetValue<string>(), await File.ReadAllTextAsync(restoredFile));

      var expErrors = expected["errors"]!;
      Assert.Equal(
        expErrors["emptyName"]!.GetValue<string>(),
        await CaptureError(() => new D1ExternalStateArchive(new(
          DatabaseNames: _ => Task.FromResult<string[]?>([""]),
          WranglerPath: stubPath)).Capture(new("p1", workDir))));
      Assert.Equal(
        expErrors["dashName"]!.GetValue<string>(),
        await CaptureError(() => new D1ExternalStateArchive(new(
          DatabaseNames: _ => Task.FromResult<string[]?>(["-bad"]),
          WranglerPath: stubPath)).Capture(new("p1", workDir))));
      Assert.Equal(
        expErrors["duplicateName"]!.GetValue<string>(),
        await CaptureError(() => new D1ExternalStateArchive(new(
          DatabaseNames: _ => Task.FromResult<string[]?>(["dup", "dup"]),
          WranglerPath: stubPath)).Capture(new("p1", workDir))));
      Assert.Equal(
        expErrors["zeroByteExport"]!.GetValue<string>(),
        await CaptureError(() => new D1ExternalStateArchive(new(
          DatabaseNames: _ => Task.FromResult<string[]?>(["mol_empty"]),
          WranglerPath: stubPath)).Capture(new("p1", workDir))));
      Assert.Equal(
        expErrors["nonzeroExit"]!.GetValue<string>(),
        await CaptureError(() => new D1ExternalStateArchive(new(
          DatabaseNames: _ => Task.FromResult<string[]?>(["mol_fail"]),
          WranglerPath: stubPath)).Capture(new("p1", workDir))));
      Assert.Equal(
        expErrors["missingBinary"]!.GetValue<string>(),
        await CaptureError(() => new D1ExternalStateArchive(new(
          DatabaseNames: _ => Task.FromResult<string[]?>(["mol_a"]),
          WranglerPath: Path.Combine(root, "no-such-wrangler"))).Capture(new("p1", workDir))));
      Assert.Equal(
        expErrors["restoreNoPart"]!.GetValue<string>(),
        await CaptureError(() => singleRestoreProvider.Restore(new(
          "p1",
          [new ExternalStateRecord(D1ExternalStateArchive.ProviderKind, "mol_a")],
          p => Path.Combine(extractDir, p)))));
      Assert.Equal(
        expErrors["restoreUnknown"]!.GetValue<string>(),
        await CaptureError(() => singleRestoreProvider.Restore(new(
          "p1",
          [new ExternalStateRecord(D1ExternalStateArchive.ProviderKind, "mol_ghost", "database/d1/mol_ghost.sql")],
          p => Path.Combine(extractDir, p)))));
      Assert.Equal(
        expErrors["restoreDuplicate"]!.GetValue<string>(),
        await CaptureError(() => singleRestoreProvider.Restore(new(
          "p1",
          [cap.Records[0], cap.Records[0]],
          p => Path.Combine(extractDir, p)))));
      Assert.Equal(
        expErrors["restoreRelativePath"]!.GetValue<string>(),
        await CaptureError(() => singleRestoreProvider.Restore(new(
          "p1",
          [cap.Records[0]],
          _ => "relative/file.sql"))));

      var actualInvocations = (await File.ReadAllLinesAsync(logFile))
        .Where(l => !string.IsNullOrWhiteSpace(l))
        .Select(l => JsonSerializer.Deserialize<string[]>(l)!)
        .ToArray();
      var expInvocations = expected["invocations"]!.AsArray();
      Assert.Equal(expInvocations.Count, actualInvocations.Length);
      for (int i = 0; i < actualInvocations.Length; i++)
      {
        var expArgs = expInvocations[i]!.AsArray().Select(n => n!.GetValue<string>()).ToArray();
        var actArgs = actualInvocations[i];
        Assert.Equal(expArgs.Length, actArgs.Length);
        for (int j = 0; j < expArgs.Length - 1; j++)
          Assert.Equal(expArgs[j], actArgs[j]);
        Assert.Equal(Path.GetFileName(expArgs[^1]), Path.GetFileName(actArgs[^1]));
      }
    }
    finally
    {
      if (Directory.Exists(root)) Directory.Delete(root, recursive: true);
    }
  }

  [Fact]
  public async Task MotherDuckExternalStateMatchesPublishedContract()
  {
    var expected = await Published.RunJson("project-archive-vendors.mjs", """{"mode":"motherduck"}""");
    Assert.Equal(MotherDuckExternalStateArchive.ProviderKind, expected["kind"]!.GetValue<string>());

    var root = Path.Combine(Path.GetTempPath(), "cs-md-es-" + Guid.NewGuid().ToString("N"));
    Directory.CreateDirectory(root);
    try
    {
      var workDir = Path.Combine(root, "work");
      Directory.CreateDirectory(workDir);
      var schemaFile = Path.Combine(root, "schema.sql");
      await File.WriteAllTextAsync(schemaFile, "CREATE TABLE t (a INT);");
      Func<string, string?> emptyEnv = _ => null;

      var emptyCap = await new MotherDuckExternalStateArchive(new(
        Databases: _ => Task.FromResult<string[]?>([]),
        Token: "tok-valid",
        Env: emptyEnv)).Capture(new("p1", workDir));
      Assert.Empty(emptyCap.Parts);
      Assert.Empty(emptyCap.Records);
      Assert.Empty(expected["emptyCap"]!["parts"]!.AsArray());
      Assert.Empty(expected["emptyCap"]!["records"]!.AsArray());

      var expErrors = expected["errors"]!;
      Assert.Equal(
        expErrors["missingToken"]!.GetValue<string>(),
        await CaptureError(() => new MotherDuckExternalStateArchive(new(
          Databases: _ => Task.FromResult<string[]?>(["db"]),
          Env: emptyEnv)).Capture(new("p1", workDir))));
      Assert.Equal(
        expErrors["missingCustomToken"]!.GetValue<string>(),
        await CaptureError(() => new MotherDuckExternalStateArchive(new(
          Databases: _ => Task.FromResult<string[]?>(["db"]),
          TokenEnv: "CUSTOM_MD_TOKEN",
          Env: emptyEnv)).Capture(new("p1", workDir))));
      Assert.Equal(
        expErrors["emptyArrayElem"]!.GetValue<string>(),
        await CaptureError(() => new MotherDuckExternalStateArchive(new(
          Databases: _ => Task.FromResult<string[]?>([""]),
          Token: "tok",
          Env: emptyEnv)).Capture(new("p1", workDir))));
      Assert.Equal(
        expErrors["invalidSlashName"]!.GetValue<string>(),
        await CaptureError(() => new MotherDuckExternalStateArchive(new(
          Databases: _ => Task.FromResult<string[]?>(["bad/name"]),
          Token: "tok",
          Env: emptyEnv)).Capture(new("p1", workDir))));
      Assert.Equal(
        expErrors["invalidSpaceName"]!.GetValue<string>(),
        await CaptureError(() => new MotherDuckExternalStateArchive(new(
          Databases: _ => Task.FromResult<string[]?>([" bad"]),
          Token: "tok",
          Env: emptyEnv)).Capture(new("p1", workDir))));
      Assert.Equal(
        expErrors["invalidBareMd"]!.GetValue<string>(),
        await CaptureError(() => new MotherDuckExternalStateArchive(new(
          Databases: _ => Task.FromResult<string[]?>(["md:"]),
          Token: "tok",
          Env: emptyEnv)).Capture(new("p1", workDir))));
      Assert.Equal(
        expErrors["duplicateNormalized"]!.GetValue<string>(),
        await CaptureError(() => new MotherDuckExternalStateArchive(new(
          Databases: _ => Task.FromResult<string[]?>(["md:app", "app"]),
          Token: "tok",
          Env: emptyEnv)).Capture(new("p1", workDir))));

      const string kind = MotherDuckExternalStateArchive.ProviderKind;
      Assert.Equal(
        expErrors["restoreUnknown"]!.GetValue<string>(),
        await CaptureError(() => new MotherDuckExternalStateArchive(new(
          Databases: _ => Task.FromResult<string[]?>([]),
          Token: "tok",
          Env: emptyEnv)).Restore(new(
            "p1",
            [new ExternalStateRecord(kind, "other:schema.sql", "database/motherduck/other/schema.sql", new() { ["database"] = "other" })],
            _ => schemaFile))));
      Assert.Equal(
        expErrors["restoreNoPart"]!.GetValue<string>(),
        await CaptureError(() => new MotherDuckExternalStateArchive(new(
          Databases: _ => Task.FromResult<string[]?>(["db"]),
          Token: "tok",
          Env: emptyEnv)).Restore(new(
            "p1",
            [new ExternalStateRecord(kind, "db:schema.sql", null, new() { ["database"] = "db" })],
            _ => schemaFile))));
      Assert.Equal(
        expErrors["restoreTraversalFile"]!.GetValue<string>(),
        await CaptureError(() => new MotherDuckExternalStateArchive(new(
          Databases: _ => Task.FromResult<string[]?>(["db"]),
          Token: "tok",
          Env: emptyEnv)).Restore(new(
            "p1",
            [new ExternalStateRecord(kind, "db:../escape.sql", "database/motherduck/db/schema.sql", new() { ["database"] = "db" })],
            _ => schemaFile))));
      Assert.Equal(
        expErrors["restoreRelativePartPath"]!.GetValue<string>(),
        await CaptureError(() => new MotherDuckExternalStateArchive(new(
          Databases: _ => Task.FromResult<string[]?>(["db"]),
          Token: "tok",
          Env: emptyEnv)).Restore(new(
            "p1",
            [new ExternalStateRecord(kind, "db:schema.sql", "database/motherduck/db/schema.sql", new() { ["database"] = "db" })],
            _ => "relative/schema.sql"))));
      Assert.Equal(
        expErrors["restoreMissingLoadScript"]!.GetValue<string>(),
        await CaptureError(() => new MotherDuckExternalStateArchive(new(
          Databases: _ => Task.FromResult<string[]?>(["db"]),
          Token: "tok",
          Env: emptyEnv)).Restore(new(
            "p1",
            [new ExternalStateRecord(kind, "db:schema.sql", "database/motherduck/db/schema.sql", new() { ["database"] = "db" })],
            _ => schemaFile))));
      Assert.Equal(
        expErrors["restoreDuplicateFile"]!.GetValue<string>(),
        await CaptureError(() => new MotherDuckExternalStateArchive(new(
          Databases: _ => Task.FromResult<string[]?>(["db"]),
          Token: "tok",
          Env: emptyEnv)).Restore(new(
            "p1",
            [
              new ExternalStateRecord(kind, "db:schema.sql", "database/motherduck/db/schema.sql", new() { ["database"] = "db" }),
              new ExternalStateRecord(kind, "db:schema.sql", "database/motherduck/db/schema.sql", new() { ["database"] = "db" })
            ],
            _ => schemaFile))));

      // Real DuckDB Parquet EXPORT DATABASE -> Capture -> Restore -> IMPORT DATABASE round-trip
      var srcDbPath = Path.Combine(root, "source.duckdb");
      await using (var srcConn = new DuckDBConnection($"DataSource={srcDbPath}"))
      {
        await srcConn.OpenAsync();
        await using var cmd = srcConn.CreateCommand();
        cmd.CommandText = "CREATE TABLE metrics (id INTEGER, label VARCHAR, amount DOUBLE); " +
                          "INSERT INTO metrics VALUES (1, 'alpha', 12.5), (2, 'beta', 99.75);";
        await cmd.ExecuteNonQueryAsync();
      }

      string? capturedDatabase = null;
      string? capturedToken = null;
      var captureProvider = new MotherDuckExternalStateArchive(new(
        Databases: _ => Task.FromResult<string[]?>(["md:analytics"]),
        Token: "tok-real",
        Env: emptyEnv,
        ConnectionRunnerFactory: (database, token, _) => async sql =>
        {
          capturedDatabase = database;
          capturedToken = token;
          await using var conn = new DuckDBConnection($"DataSource={srcDbPath}");
          await conn.OpenAsync();
          await using var cmd = conn.CreateCommand();
          cmd.CommandText = sql;
          await cmd.ExecuteNonQueryAsync();
        }));

      var realCap = await captureProvider.Capture(new("p1", workDir));
      Assert.Equal("analytics", capturedDatabase);
      Assert.Equal("tok-real", capturedToken);
      Assert.Contains(realCap.Parts, p => p.Path == "database/motherduck/analytics/schema.sql");
      Assert.Contains(realCap.Parts, p => p.Path == "database/motherduck/analytics/load.sql");
      Assert.Contains(realCap.Parts, p => p.Path.EndsWith(".parquet", StringComparison.Ordinal));
      Assert.All(realCap.Parts, p =>
      {
        Assert.Equal("database", p.Kind);
        Assert.Equal("motherduck", p.Meta!["engine"]);
        Assert.Equal("analytics", p.Meta["database"]);
      });
      Assert.Equal(realCap.Parts.Length, realCap.Records.Length);

      var extractDir = Path.Combine(root, "extract");
      foreach (var part in realCap.Parts)
      {
        var dest = Path.Combine(extractDir, part.Path);
        Directory.CreateDirectory(Path.GetDirectoryName(dest)!);
        await File.WriteAllBytesAsync(dest, part.Content);
      }

      var destDbPath = Path.Combine(root, "restored.duckdb");
      string? importSqlCaptured = null;
      var restoreProvider = new MotherDuckExternalStateArchive(new(
        Databases: _ => Task.FromResult<string[]?>(["analytics"]),
        Token: "tok-real",
        Env: emptyEnv,
        ConnectionRunnerFactory: (_, _, _) => async sql =>
        {
          importSqlCaptured = sql;
          var importIdx = sql.IndexOf("IMPORT DATABASE ", StringComparison.Ordinal);
          Assert.True(importIdx > 0);
          var localImportSql = sql[importIdx..];
          await using var conn = new DuckDBConnection($"DataSource={destDbPath}");
          await conn.OpenAsync();
          await using var cmd = conn.CreateCommand();
          cmd.CommandText = localImportSql;
          await cmd.ExecuteNonQueryAsync();
        }));

      await restoreProvider.Restore(new("p1", realCap.Records, p => Path.Combine(extractDir, p)));
      Assert.StartsWith("CREATE DATABASE IF NOT EXISTS \"analytics\"; USE \"analytics\"; IMPORT DATABASE '", importSqlCaptured);

      await using (var verifyConn = new DuckDBConnection($"DataSource={destDbPath}"))
      {
        await verifyConn.OpenAsync();
        await using var cmd = verifyConn.CreateCommand();
        cmd.CommandText = "SELECT id, label, amount FROM metrics ORDER BY id";
        await using var reader = await cmd.ExecuteReaderAsync();
        List<(int Id, string Label, double Amount)> rows = [];
        while (await reader.ReadAsync())
          rows.Add((reader.GetInt32(0), reader.GetString(1), reader.GetDouble(2)));
        Assert.Equal([(1, "alpha", 12.5), (2, "beta", 99.75)], rows);
      }
    }
    finally
    {
      if (Directory.Exists(root)) Directory.Delete(root, recursive: true);
    }
  }

  [Fact]
  public async Task PgliteExternalStateMatchesPublishedContract()
  {
    var expected = await Published.RunJson("project-archive-vendors.mjs", """{"mode":"pglite"}""");
    Assert.Equal(PgliteExternalStateArchive.ProviderKind, expected["kind"]!.GetValue<string>());
    Assert.Equal(PgliteExternalStateArchive.DumpFormat, expected["dumpFormat"]!.GetValue<string>());

    var expRoot = expected["root"]!.GetValue<string>();
    var expDumpBytes = expected["dumpBytes"]!.GetValue<long>();

    var root = Path.Combine(Path.GetTempPath(), "cs-pglite-es-" + Guid.NewGuid().ToString("N"));
    var workDir = Path.Combine(root, "work");
    var extractDir = Path.Combine(root, "extract");
    Directory.CreateDirectory(workDir);
    Directory.CreateDirectory(extractDir);
    List<PglitePool> pools = [];
    try
    {
      var dataDir = Path.Combine(root, "p1", "pglite");
      var pool = new PglitePool(new PgliteConfig(DataDir: dataDir));
      pools.Add(pool);
      await pool.Exec("""
        CREATE SCHEMA billing;
        CREATE TABLE notes (id serial PRIMARY KEY, body text, data jsonb, blob bytea);
        CREATE TABLE billing.invoices (id int PRIMARY KEY, total numeric(10,2));
        CREATE INDEX notes_body ON notes (body);
        """);
      await pool.Query(
        "INSERT INTO notes (body, data, blob) VALUES ($1, $2, $3)",
        "hello",
        "{\"k\":1}",
        new byte[] { 1, 2, 3 });
      await pool.Query(
        "INSERT INTO notes (body, data, blob) VALUES ($1, $2, $3)",
        "world",
        "{\"k\":2}",
        new byte[] { 4, 5, 6 });
      await pool.Query("INSERT INTO billing.invoices VALUES (1, 12.50), (2, 99.99)");

      var provider = new PgliteExternalStateArchive(new(DataDirs: _ => Task.FromResult<string[]?>([dataDir])));
      var cap = await provider.Capture(new("p1", workDir));
      Assert.Single(cap.Records);
      Assert.Single(cap.Parts);

      string PartPath(string p) => Path.Combine(extractDir, p);
      foreach (var part in cap.Parts)
      {
        var dest = PartPath(part.Path);
        Directory.CreateDirectory(Path.GetDirectoryName(dest)!);
        await File.WriteAllBytesAsync(dest, part.Content);
      }

      var actualDumpBytes = cap.Parts[0].Content.Length;
      string NormalizeExpected(string msg) =>
        msg
          .Replace(expRoot, root, StringComparison.Ordinal)
          .Replace(
            $"({expDumpBytes.ToString(CultureInfo.InvariantCulture)} bytes, expected {expDumpBytes.ToString(CultureInfo.InvariantCulture)})",
            $"({actualDumpBytes.ToString(CultureInfo.InvariantCulture)} bytes, expected {actualDumpBytes.ToString(CultureInfo.InvariantCulture)})",
            StringComparison.Ordinal);

      var expMeta = expected["recordMeta"]!;
      Assert.Equal(expMeta["kind"]!.GetValue<string>(), cap.Records[0].Kind);
      Assert.Equal(expMeta["partPrefix"]!.GetValue<bool>(), cap.Records[0].Part!.StartsWith("database/pglite/", StringComparison.Ordinal));
      Assert.Equal(expMeta["partSuffix"]!.GetValue<bool>(), cap.Records[0].Part!.EndsWith(".tar.gz", StringComparison.Ordinal));
      Assert.Equal(expMeta["format"]!.GetValue<string>(), cap.Records[0].Detail!["format"]!.ToString());
      Assert.True(JsonNode.DeepEquals(expMeta["tables"], JsonNode.Parse(cap.Records[0].Detail!["tables"]!.ToString()!)));
      Assert.Equal(
        expMeta["shaMatches"]!.GetValue<bool>(),
        cap.Records[0].Detail!["sha256"]!.ToString() == PgliteExternalStateArchive.Sha256Hex(cap.Parts[0].Content));
      Assert.Equal(expMeta["partMetaEngine"]!.GetValue<string>(), cap.Parts[0].Meta!["engine"]);
      Assert.Equal(expMeta["partMetaFormat"]!.GetValue<string>(), cap.Parts[0].Meta!["format"]);

      var occupiedErr = await CaptureError(() => provider.Restore(new("p1", cap.Records, PartPath)));

      // Destroy and restore into absent folder
      await pool.End();
      pools.RemoveAt(pools.Count - 1);
      Directory.Delete(Path.Combine(root, "p1"), recursive: true);

      await provider.Restore(new("p1", cap.Records, PartPath));
      var reopened = new PglitePool(new PgliteConfig(DataDir: dataDir));
      pools.Add(reopened);
      var restoredNotes = await reopened.Query("SELECT id, body, data, encode(blob, 'hex') AS blob FROM notes ORDER BY id");
      var restoredInvoices = await reopened.Query("SELECT id, total FROM billing.invoices ORDER BY id");
      Assert.True(JsonNode.DeepEquals(expected["restoredNotes"], restoredNotes.Rows));
      Assert.True(JsonNode.DeepEquals(expected["restoredInvoices"], restoredInvoices.Rows));

      await reopened.Query("INSERT INTO notes (body) VALUES ('after')");
      var nextMaxId = Molecule.Core.ResourceJsonHelper.ReadInt((await reopened.Query("SELECT max(id)::int AS m FROM notes")).Rows[0]!["m"]);
      var hasIndex = (await reopened.Query("SELECT 1 FROM pg_indexes WHERE indexname = 'notes_body'")).Rows.Count;
      Assert.Equal(expected["nextMaxId"]!.GetValue<int>(), nextMaxId);
      Assert.Equal(expected["hasIndex"]!.GetValue<int>(), hasIndex);

      await reopened.End();
      pools.RemoveAt(pools.Count - 1);
      Directory.Delete(Path.Combine(root, "p1"), recursive: true);

      // Declared memory:// and empty
      var memProvider = new PgliteExternalStateArchive(new(DataDirs: _ => Task.FromResult<string[]?>([PgliteInstanceRegistry.MemoryDataDir])));
      var memCap = await memProvider.Capture(new("p1", workDir));
      await memProvider.Restore(new("p1", memCap.Records, PartPath));
      Assert.Empty(memCap.Parts);
      Assert.Single(memCap.Records);
      Assert.Equal(expected["memCap"]!["records"]![0]!["kind"]!.GetValue<string>(), memCap.Records[0].Kind);
      Assert.Equal(expected["memCap"]!["records"]![0]!["id"]!.GetValue<string>(), memCap.Records[0].Id);
      Assert.Null(memCap.Records[0].Part);
      Assert.Equal(false, memCap.Records[0].Detail!["durable"]);

      var emptyCap = await new PgliteExternalStateArchive(new(DataDirs: _ => Task.FromResult<string[]?>([]))).Capture(new("p1", workDir));
      Assert.Empty(emptyCap.Parts);
      Assert.Empty(emptyCap.Records);

      // Tamper & validation errors
      var badPath = PartPath(cap.Parts[0].Path);
      var origBytes = cap.Parts[0].Content;
      var corrupted = new byte[origBytes.Length];
      Buffer.BlockCopy(origBytes, 0, corrupted, 0, origBytes.Length);
      corrupted[corrupted.Length >> 1] ^= 0xff;
      await File.WriteAllBytesAsync(badPath, corrupted);
      var checksumErr = await CaptureError(() => provider.Restore(new("p1", cap.Records, PartPath)));

      var truncated = origBytes[..Math.Min(64, origBytes.Length)];
      await File.WriteAllBytesAsync(badPath, truncated);
      var forgedDetail = new Dictionary<string, object?>(cap.Records[0].Detail!)
      {
        ["sha256"] = PgliteExternalStateArchive.Sha256Hex(truncated),
        ["bytes"] = truncated.Length
      };
      var forgedRecord = cap.Records[0] with { Detail = forgedDetail };
      var invalidGzipErr = await CaptureError(() => provider.Restore(new("p1", [forgedRecord], PartPath)));

      await File.WriteAllBytesAsync(badPath, origBytes);
      var tamperedDetail = new Dictionary<string, object?>(cap.Records[0].Detail!)
      {
        ["tables"] = "{\"\\\"billing\\\".\\\"invoices\\\"\":\"2\",\"\\\"public\\\".\\\"notes\\\"\":\"99\",\"sequence \\\"public\\\".\\\"notes_id_seq\\\"\":\"2\"}"
      };
      var tamperedCounts = cap.Records[0] with { Detail = tamperedDetail };
      var rowCountMismatchErr = await CaptureError(() => provider.Restore(new("p1", [tamperedCounts], PartPath)));
      Assert.Equal(expected["folderCleanedAfterMismatch"]!.GetValue<bool>(), !Directory.Exists(dataDir));

      var expErrors = expected["errors"]!;
      Assert.Equal(NormalizeExpected(expErrors["occupiedErr"]!.GetValue<string>()), occupiedErr);
      Assert.Equal(NormalizeExpected(expErrors["checksumErr"]!.GetValue<string>()), checksumErr);
      Assert.Equal(expErrors["invalidGzipErr"]!.GetValue<string>(), invalidGzipErr);
      Assert.Equal(NormalizeExpected(expErrors["rowCountMismatchErr"]!.GetValue<string>()), rowCountMismatchErr);
      Assert.Equal(
        expErrors["emptyElem"]!.GetValue<string>(),
        await CaptureError(() => new PgliteExternalStateArchive(new(DataDirs: _ => Task.FromResult<string[]?>([""]))).Capture(new("p1", workDir))));
      Assert.Equal(
        expErrors["badScheme"]!.GetValue<string>(),
        await CaptureError(() => new PgliteExternalStateArchive(new(DataDirs: _ => Task.FromResult<string[]?>(["idb://app"]))).Capture(new("p1", workDir))));
      Assert.Equal(
        expErrors["duplicateDir"]!.GetValue<string>(),
        await CaptureError(() => new PgliteExternalStateArchive(new(DataDirs: _ => Task.FromResult<string[]?>(["/a/b", "/a/./b"]))).Capture(new("p1", workDir))));
      Assert.Equal(
        NormalizeExpected(expErrors["missingDir"]!.GetValue<string>()),
        await CaptureError(() => new PgliteExternalStateArchive(new(DataDirs: _ => Task.FromResult<string[]?>([Path.Combine(root, "absent")]))).Capture(new("p1", workDir))));
      Assert.Equal(
        NormalizeExpected(expErrors["missingDump"]!.GetValue<string>()),
        await CaptureError(() => provider.Restore(new("p1", cap.Records, _ => Path.Combine(root, "does-not-exist.tar.gz")))));
      Assert.Equal(
        NormalizeExpected(expErrors["undeclaredRestore"]!.GetValue<string>()),
        await CaptureError(() => new PgliteExternalStateArchive(new(DataDirs: _ => Task.FromResult<string[]?>([Path.Combine(root, "elsewhere")]))).Restore(new("p1", cap.Records, PartPath))));
      Assert.Equal(
        expErrors["memoryWithPart"]!.GetValue<string>(),
        await CaptureError(() => memProvider.Restore(new(
          "p1",
          [new ExternalStateRecord(PgliteExternalStateArchive.ProviderKind, PgliteInstanceRegistry.MemoryDataDir, "x", new() { ["durable"] = false })],
          PartPath))));
    }
    finally
    {
      for (int i = pools.Count - 1; i >= 0; i--) await pools[i].End();
      if (Directory.Exists(root)) Directory.Delete(root, recursive: true);
    }
  }

  [Fact]
  public async Task ObjectStorageArchiveMatchesPublishedContract()
  {
    var expected = await Published.RunJson("project-archive-vendors.mjs", """{"mode":"object-storage"}""");
    Assert.Equal(ProjectArchiveArtifact.ArchiveFormatVersion, expected["formatVersion"]!.GetValue<int>());

    // Direction 1: JS artifact -> C# status() and restore()
    var jsArtifactBytes = Convert.FromBase64String(expected["artifactB64"]!.GetValue<string>());
    var jsReadUploads = new MemoryArchiveUploads();
    jsReadUploads.Store["js-artifact-id"] = jsArtifactBytes;
    var jsReader = new ObjectStorageProjectArchive(new(Uploads: jsReadUploads));

    var jsStatus = await jsReader.Status("js-artifact-id");
    Assert.NotNull(jsStatus);
    Assert.Equal(expected["status"]!["projectId"]!.GetValue<string>(), jsStatus.ProjectId);
    Assert.Equal(expected["status"]!["archivedAt"]!.GetValue<string>(), jsStatus.ArchivedAt);
    Assert.Equal(jsArtifactBytes.Length, jsStatus.Bytes);
    Assert.True(JsonNode.DeepEquals(expected["status"]!["manifest"], ToNode(jsStatus.Manifest)));

    var jsRestored = await jsReader.Restore(new("proj-dest", "js-artifact-id"));
    Assert.Equal(expected["restored"]!["projectId"]!.GetValue<string>(), jsRestored.ProjectId);
    Assert.True(JsonNode.DeepEquals(expected["restored"]!["manifest"], ToNode(jsRestored.Manifest)));

    var expRestoredParts = expected["restored"]!["parts"]!.AsArray();
    Assert.Equal(expRestoredParts.Count, jsRestored.Parts.Length);
    for (int i = 0; i < jsRestored.Parts.Length; i++)
    {
      var expPart = expRestoredParts[i]!;
      var actPart = jsRestored.Parts[i];
      Assert.Equal(expPart["path"]!.GetValue<string>(), actPart.Path);
      Assert.Equal(expPart["mode"]!.GetValue<int>(), actPart.Mode);
      Assert.Equal(expPart["kind"]?.GetValue<string>(), actPart.Kind);
      Assert.True(JsonNode.DeepEquals(expPart["meta"], actPart.Meta == null ? null : ToNode(actPart.Meta)));
      Assert.Equal(expPart["contentB64"]!.GetValue<string>(), Convert.ToBase64String(actPart.Content));
    }

    // Direction 2: C# archive() -> exact digest parity + JS status() and restore()
    static byte[] Utf8(string s) => Encoding.UTF8.GetBytes(s);
    byte[] jaContent =
    [
      0x7b, 0x22, 0x68, 0x69, 0x22, 0x3a, 0x22, 0xe3, 0x81, 0x93, 0xe3, 0x82,
      0x93, 0xe3, 0x81, 0xab, 0xe3, 0x81, 0xa1, 0xe3, 0x81, 0xaf, 0x20, 0xf0,
      0x9f, 0x8e, 0x89, 0x22, 0x7d
    ];
    ProjectArchivePart[] inputParts =
    [
      new("source/package.json", Utf8("{\"name\":\"demo\"}"), Kind: "source"),
      new("source/src/app/i18n/ja.json", jaContent, Kind: "source"),
      new("source/bin/tool", Utf8("#!/bin/sh\nexit 0\n"), Mode: 0x9ED, Kind: "source"), // 0o4755 -> masked to 0o755
      new("source/empty.ts", [], Kind: "source"),
      new("config/.env", Utf8("FOO=bar\n")),
      new("manifest.json", Utf8("{\"caller\":true}")),
      new(
        "database/main.dump",
        [0x50, 0x47, 0x44, 0x4d, 0x50, 0x00, 0xff, 0x10],
        Kind: "database",
        Meta: new() { ["engine"] = "postgresql", ["format"] = "pg_custom", ["database"] = "main" }),
      new(
        "repos/api.bundle",
        [0x23, 0x20, 0x76, 0x32, 0x0a, 0x01, 0x02],
        Kind: "repo",
        Meta: new() { ["remote"] = "origin", ["headSha"] = new string('a', 40) })
    ];

    var uploads = new MemoryArchiveUploads();
    var clock = new FixedClock(new DateTimeOffset(2026, 7, 25, 0, 0, 0, TimeSpan.Zero));
    var archiver = new ObjectStorageProjectArchive(new(Uploads: uploads, Clock: clock));
    var archived = await archiver.Archive(new(
      "proj-sample",
      inputParts,
      Metadata: new() { ["tier"] = "free", ["region"] = "us-east-1" },
      RequiredPaths: ["source/package.json", "database/main.dump"]));

    Assert.Equal(expected["archived"]!["projectId"]!.GetValue<string>(), archived.ProjectId);
    Assert.True(archived.Verified);
    Assert.True(JsonNode.DeepEquals(expected["archived"]!["manifest"], ToNode(archived.Manifest)));
    Assert.Equal(
      expected["archived"]!["manifest"]!["parts"]!["sha256"]!.GetValue<string>(),
      archived.Manifest.Parts.Sha256);
    Assert.True(JsonNode.DeepEquals(expected["archived"]!["verification"], ToNode(archived.Verification)));
    Assert.True(JsonNode.DeepEquals(expected["archived"]!["orphanCleanup"], ToNode(archived.OrphanCleanup)));

    // Verify published npm reads and restores the exact .tar.gz written by C#
    var csArtifactBytes = uploads.Store[archived.StorageId];
    var jsVerify = await Published.RunJson(
      "project-archive-vendors.mjs",
      JsonSerializer.Serialize(new
      {
        mode = "object-storage",
        verifyArtifactB64 = Convert.ToBase64String(csArtifactBytes)
      }));
    Assert.True(JsonNode.DeepEquals(expected["archived"]!["manifest"], jsVerify["status"]!["manifest"]));
    Assert.Equal("dest-proj", jsVerify["restored"]!["projectId"]!.GetValue<string>());
    Assert.True(JsonNode.DeepEquals(expected["restored"]!["parts"], jsVerify["restored"]!["parts"]));

    Assert.Null(await archiver.Status("nonexistent-id"));
    Assert.Null(expected["missingStatus"]);
    await archiver.Remove(archived.StorageId);
    Assert.Null(await archiver.Status(archived.StorageId));
    Assert.Null(expected["statusAfterRemove"]);

    // Unverified / orphan cleanup cases
    var corruptUploads = new MemoryArchiveUploads(corruptOnRead: Utf8("corrupt-bytes"));
    var corruptRes = await new ObjectStorageProjectArchive(new(Uploads: corruptUploads)).Archive(new(
      "proj-corrupt",
      [new ProjectArchivePart("a.txt", Utf8("hi"))]));
    Assert.Equal(expected["corruptRes"]!["verified"]!.GetValue<bool>(), corruptRes.Verified);
    Assert.True(corruptRes.Verification.Downloaded);
    Assert.False(corruptRes.Verification.ChecksumMatched);
    Assert.False(corruptRes.Verification.ManifestParsed);
    Assert.False(corruptRes.Verification.EntriesMatched);
    Assert.False(corruptRes.Verification.DigestMatched);
    Assert.Contains(corruptRes.StorageId, corruptRes.Verification.Error);
    Assert.Contains(ProjectArchiveArtifact.Sha256Hex(Utf8("corrupt-bytes")), corruptRes.Verification.Error);
    Assert.True(JsonNode.DeepEquals(expected["corruptRes"]!["orphanCleanup"], ToNode(corruptRes.OrphanCleanup)));
    Assert.Equal(expected["corruptRes"]!["deletedCount"]!.GetValue<int>(), corruptUploads.Deleted.Count);

    var noVerifyRes = await new ObjectStorageProjectArchive(new(Uploads: new MemoryArchiveUploads(), VerifyOnArchive: false)).Archive(new(
      "proj-noverify",
      [new ProjectArchivePart("a.txt", Utf8("hi"))]));
    Assert.Equal(expected["noVerifyRes"]!["verified"]!.GetValue<bool>(), noVerifyRes.Verified);
    Assert.True(JsonNode.DeepEquals(expected["noVerifyRes"]!["verification"], ToNode(noVerifyRes.Verification)));
    Assert.True(JsonNode.DeepEquals(expected["noVerifyRes"]!["orphanCleanup"], ToNode(noVerifyRes.OrphanCleanup)));

    var writeOnlyRes = await new ObjectStorageProjectArchive(new(Uploads: new MemoryArchiveUploads(withoutGetFile: true))).Archive(new(
      "proj-writeonly",
      [new ProjectArchivePart("a.txt", Utf8("hi"))]));
    Assert.Equal(expected["writeOnlyRes"]!["verified"]!.GetValue<bool>(), writeOnlyRes.Verified);
    Assert.False(writeOnlyRes.Verification.Downloaded);
    Assert.Contains($"The bonded uploads provider does not implement getFile(), so the archive at \"{writeOnlyRes.StorageId}\"", writeOnlyRes.Verification.Error);
    Assert.True(JsonNode.DeepEquals(expected["writeOnlyRes"]!["orphanCleanup"], ToNode(writeOnlyRes.OrphanCleanup)));

    var allowEmptyRes = await new ObjectStorageProjectArchive(new(Uploads: new MemoryArchiveUploads(), AllowEmpty: true)).Archive(new(
      "proj-empty",
      []));
    Assert.Equal(expected["allowEmptyRes"]!["verified"]!.GetValue<bool>(), allowEmptyRes.Verified);
    Assert.Equal(expected["allowEmptyRes"]!["count"]!.GetValue<int>(), allowEmptyRes.Manifest.Parts.Count);

    // All 15 validation & guard error messages verbatim
    var expErrors = expected["errors"]!;
    Assert.Equal(
      expErrors["emptyDefault"]!.GetValue<string>(),
      await CaptureError(() => archiver.Archive(new("p", []))));
    Assert.Equal(
      expErrors["minPartsZero"]!.GetValue<string>(),
      await CaptureError(() => archiver.Archive(new("p", [new("a.txt", Utf8("x"))], MinParts: 0))));
    Assert.Equal(
      expErrors["minPartsFloor"]!.GetValue<string>(),
      await CaptureError(() => archiver.Archive(new("p", [new("a.txt", Utf8("x"))], MinParts: 3))));
    Assert.Equal(
      expErrors["missingRequired"]!.GetValue<string>(),
      await CaptureError(() => archiver.Archive(new("p", [new("a.txt", Utf8("x"))], RequiredPaths: ["a.txt", "b.txt"]))));
    Assert.Equal(
      expErrors["absPath"]!.GetValue<string>(),
      await CaptureError(() => archiver.Archive(new("p", [new("/etc/passwd", Utf8("x"))]))));
    Assert.Equal(
      expErrors["traversal"]!.GetValue<string>(),
      await CaptureError(() => archiver.Archive(new("p", [new("src/../../etc/passwd", Utf8("x"))]))));
    Assert.Equal(
      expErrors["drivePath"]!.GetValue<string>(),
      await CaptureError(() => archiver.Archive(new("p", [new("C:\\Windows\\x", Utf8("x"))]))));
    Assert.Equal(
      expErrors["backslash"]!.GetValue<string>(),
      await CaptureError(() => archiver.Archive(new("p", [new("src\\main.ts", Utf8("x"))]))));
    Assert.Equal(
      expErrors["paddedSegment"]!.GetValue<string>(),
      await CaptureError(() => archiver.Archive(new("p", [new("src/ main.ts", Utf8("x"))]))));
    Assert.Equal(
      expErrors["emptySegment"]!.GetValue<string>(),
      await CaptureError(() => archiver.Archive(new("p", [new("src//main.ts", Utf8("x"))]))));
    Assert.Equal(
      expErrors["caseCollision"]!.GetValue<string>(),
      await CaptureError(() => archiver.Archive(new("p", [new("App.tsx", Utf8("1")), new("app.tsx", Utf8("2"))]))));
    var nfcComposed = new string(['c', 'a', 'f', (char)0x00e9, '.', 'm', 'd']);
    var nfcDecomposed = new string(['c', 'a', 'f', 'e', (char)0x0301, '.', 'm', 'd']);
    Assert.Equal(
      expErrors["nfcCollision"]!.GetValue<string>(),
      await CaptureError(() => archiver.Archive(new("p", [new(nfcComposed, Utf8("1")), new(nfcDecomposed, Utf8("2"))]))));
    Assert.Equal(
      expErrors["restoreEmptyId"]!.GetValue<string>(),
      await CaptureError(() => archiver.Restore(new("p", ""))));
    Assert.Equal(
      expErrors["removeEmptyId"]!.GetValue<string>(),
      await CaptureError(() => archiver.Remove("")));
    Assert.Equal(
      expErrors["restoreMissing"]!.GetValue<string>(),
      await CaptureError(() => archiver.Restore(new("p", "missing-id"))));

    // Deep tamper & security invariants on ValidateArtifact / UstarTar
    var validEntries = UstarTar.ParseTar(UstarTar.GunzipBytes(csArtifactBytes));
    var manifestJson = JsonNode.Parse(validEntries.First(e => e.Path == "manifest.json").Content)!.AsObject();

    // 1. Relabelled kind in manifest fails parts digest
    var relabelled = manifestJson.DeepClone().AsObject();
    relabelled["entries"]![0]!["kind"] = "repo";
    var relabelledArtifact = UstarTar.GzipBytes(UstarTar.CreateTar(
      validEntries.Select(e => e.Path == "manifest.json"
        ? e with { Content = Utf8(relabelled.ToJsonString()) }
        : e).ToArray()));
    var relabelErr = Assert.Throws<InvalidDataException>(() =>
      ProjectArchiveArtifact.ValidateArtifact(relabelledArtifact, "tamper-kind"));
    Assert.Contains("failed its parts digest check", relabelErr.Message);

    // 2. Forged projectId in manifest header fails parts digest
    var forgedProj = manifestJson.DeepClone().AsObject();
    forgedProj["projectId"] = "other-project";
    var forgedProjArtifact = UstarTar.GzipBytes(UstarTar.CreateTar(
      validEntries.Select(e => e.Path == "manifest.json"
        ? e with { Content = Utf8(forgedProj.ToJsonString()) }
        : e).ToArray()));
    var forgedProjErr = Assert.Throws<InvalidDataException>(() =>
      ProjectArchiveArtifact.ValidateArtifact(forgedProjArtifact, "tamper-project"));
    Assert.Contains("failed its parts digest check", forgedProjErr.Message);

    // 3. Undeclared extra key in manifest refused
    var extraKey = manifestJson.DeepClone().AsObject();
    extraKey["evil"] = "drop-tables";
    var extraKeyArtifact = UstarTar.GzipBytes(UstarTar.CreateTar(
      validEntries.Select(e => e.Path == "manifest.json"
        ? e with { Content = Utf8(extraKey.ToJsonString()) }
        : e).ToArray()));
    var extraKeyErr = Assert.Throws<InvalidDataException>(() =>
      ProjectArchiveArtifact.ValidateArtifact(extraKeyArtifact, "tamper-key"));
    Assert.Contains("undeclared key(s) \"evil\"", extraKeyErr.Message);

    // 4. Stowaway directory member refused
    var withDirArtifact = UstarTar.GzipBytes(UstarTar.CreateTar(
      [.. validEntries, new UstarTarEntry("parts/extra-dir", [], Type: "directory")]));
    var dirErr = Assert.Throws<InvalidDataException>(() =>
      ProjectArchiveArtifact.ValidateArtifact(withDirArtifact, "tamper-dir"));
    Assert.Contains("DIRECTORY member", dirErr.Message);

    // 5. Decompression bomb cap enforced
    var bomb = UstarTar.GzipBytes(new byte[64 * 1024]);
    var bombErr = Assert.Throws<InvalidDataException>(() =>
      UstarTar.GunzipBytes(bomb, new UstarTarLimits(1024)));
    Assert.StartsWith("Refusing to decompress:", bombErr.Message);
  }
}
