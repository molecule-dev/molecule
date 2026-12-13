using DuckDB.NET.Data;
using Molecule.Core;
using System.Diagnostics;
using System.Globalization;
using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace Molecule.Api;

// ============================================================================
// Shared Project Archive v3 Contracts
// ============================================================================

public sealed record ExternalStatePart(
  string Path,
  byte[] Content,
  int? Mode = null,
  string? Kind = null,
  Dictionary<string, string>? Meta = null);

public sealed record ExternalStateRecord(
  string Kind,
  string Id,
  string? Part = null,
  Dictionary<string, object?>? Detail = null);

public sealed record ExternalStateCapture(
  ExternalStatePart[] Parts,
  ExternalStateRecord[] Records);

public sealed record ExternalStateCaptureInput(string ProjectId, string WorkDir);

public sealed record ExternalStateRestoreInput(
  string ProjectId,
  IReadOnlyList<ExternalStateRecord> Records,
  Func<string, string> PartPath);

public interface IProjectExternalStateProvider : IExternalState
{
  Task<ExternalStateCapture> Capture(ExternalStateCaptureInput input, CancellationToken cancel = default);
  Task Restore(ExternalStateRestoreInput input, CancellationToken cancel = default);
}

internal static class ArchiveUriEncoding
{
  internal static string EncodeUriComponent(string value) =>
    Uri.EscapeDataString(value)
      .Replace("%21", "!", StringComparison.Ordinal)
      .Replace("%27", "'", StringComparison.Ordinal)
      .Replace("%28", "(", StringComparison.Ordinal)
      .Replace("%29", ")", StringComparison.Ordinal)
      .Replace("%2A", "*", StringComparison.Ordinal);

  internal static bool IsRegularFile(string path)
  {
    if (!File.Exists(path)) return false;
    var info = new FileInfo(path);
    return info.LinkTarget == null && (info.Attributes & FileAttributes.Directory) == 0;
  }

  internal static string Sha256Hex(byte[] bytes) =>
    Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();
}

// ============================================================================
// @molecule/api-project-archive-external-state-d1
// ============================================================================

public sealed record D1ExternalStateConfig(
  Func<string, Task<string[]?>> DatabaseNames,
  string WranglerPath = "wrangler",
  string[]? WranglerArgs = null,
  bool Remote = true);

public sealed class D1ExternalStateArchive(D1ExternalStateConfig config) : IProjectExternalStateProvider
{
  public const string ProviderKind = "d1";
  const string PartPrefix = "database/d1/";
  const int ToolTimeoutMs = 30 * 60_000;

  static readonly Regex ControlCharPattern = new(@"[\u0000-\u001f]", RegexOptions.CultureInvariant);

  public string Kind => ProviderKind;

  async Task<string[]> ResolveNamesAsync(string projectId)
  {
    var names = await config.DatabaseNames(projectId);
    if (names == null || names.Any(n => string.IsNullOrEmpty(n) || n.StartsWith('-') || ControlCharPattern.IsMatch(n)))
    {
      throw new InvalidOperationException(
        $"databaseNames({JsonSerializer.Serialize(projectId)}) must return an array of D1 database names; " +
        $"it returned [object {(names == null ? "Null" : "Array")}]. Refusing to read that as " +
        "\"this project owns no database\" — the caller destroys the project on a successful capture.");
    }
    if (names.Distinct(StringComparer.Ordinal).Count() != names.Length)
      throw new InvalidOperationException("databaseNames returned a duplicate D1 database name.");
    return names.ToArray();
  }

  static string PartPathFor(string name) =>
    $"{PartPrefix}{ArchiveUriEncoding.EncodeUriComponent(name)}.sql";

  string[] BaseArgs()
  {
    List<string> args = [config.Remote ? "--remote" : "--local"];
    if (config.WranglerArgs != null) args.AddRange(config.WranglerArgs);
    return args.ToArray();
  }

  async Task RunWranglerAsync(string[] args, CancellationToken cancel)
  {
    var command = string.IsNullOrEmpty(config.WranglerPath) ? "wrangler" : config.WranglerPath;
    var tool = Path.GetFileName(command);
    var start = new ProcessStartInfo(command)
    {
      UseShellExecute = false,
      RedirectStandardInput = false,
      RedirectStandardOutput = true,
      RedirectStandardError = true
    };
    foreach (var arg in args) start.ArgumentList.Add(arg);

    Process child;
    try
    {
      child = Process.Start(start) ?? throw new IOException($"Could not start the {tool} database archive tool.");
    }
    catch (Exception error) when (error is not IOException)
    {
      throw new IOException($"Could not start the {tool} database archive tool.", error);
    }

    using (child)
    {
      using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(cancel);
      timeoutCts.CancelAfter(ToolTimeoutMs);
      using var killReg = timeoutCts.Token.Register(() =>
      {
        try { child.Kill(entireProcessTree: true); }
        catch (Exception) { }
      });

      // Drain and discard stdout/stderr without logging private output.
      var outDrain = child.StandardOutput.BaseStream.CopyToAsync(Stream.Null, timeoutCts.Token);
      var errDrain = child.StandardError.BaseStream.CopyToAsync(Stream.Null, timeoutCts.Token);
      try
      {
        await child.WaitForExitAsync(timeoutCts.Token);
        await Task.WhenAll(outDrain, errDrain);
      }
      catch (OperationCanceledException) when (!cancel.IsCancellationRequested)
      {
        throw new IOException($"Database archive tool {tool} terminated with SIGKILL.");
      }

      if (child.ExitCode != 0)
        throw new IOException($"Database archive tool {tool} exited with status {child.ExitCode}.");
    }
  }

  async Task<long> DumpToFileAsync(string[] args, string destPath, CancellationToken cancel)
  {
    await RunWranglerAsync(args, cancel);
    if (!ArchiveUriEncoding.IsRegularFile(destPath))
      throw new IOException("Wrangler did not produce the D1 SQL export.");
    return new FileInfo(destPath).Length;
  }

  public async Task<ExternalStateCapture> Capture(ExternalStateCaptureInput input, CancellationToken cancel = default)
  {
    var names = await ResolveNamesAsync(input.ProjectId);
    if (names.Length == 0) return new([], []);

    List<ExternalStatePart> parts = [];
    List<ExternalStateRecord> records = [];
    var scratch = Path.Combine(input.WorkDir, "d1-" + Guid.NewGuid().ToString("N"));
    Directory.CreateDirectory(scratch);
    try
    {
      foreach (var name in names)
      {
        var dumpPath = Path.Combine(scratch, $"{ArchiveUriEncoding.EncodeUriComponent(name)}.sql");
        string[] args = ["d1", "export", name, .. BaseArgs(), "--output", dumpPath];
        var bytes = await DumpToFileAsync(args, dumpPath, cancel);
        var content = await File.ReadAllBytesAsync(dumpPath, cancel);
        if (content.Length != bytes)
        {
          throw new IOException(
            $"the export of D1 database {name} is {content.Length} bytes on disk but " +
            $"{bytes} were streamed. Refusing to archive a file that changed under us.");
        }
        if (content.Length == 0)
        {
          throw new InvalidOperationException(
            $"the export of D1 database {name} is empty. Refusing to treat a zero-byte export " +
            "as an empty database — check the name, CLOUDFLARE_ACCOUNT_ID and the API token.");
        }
        var partPath = PartPathFor(name);
        parts.Add(new(partPath, content, Kind: "database", Meta: new() { ["engine"] = ProviderKind, ["source"] = name }));
        records.Add(new(ProviderKind, name, partPath));
      }
    }
    finally
    {
      if (Directory.Exists(scratch)) Directory.Delete(scratch, recursive: true);
    }

    return new(parts.ToArray(), records.ToArray());
  }

  public async Task Restore(ExternalStateRestoreInput input, CancellationToken cancel = default)
  {
    var names = (await ResolveNamesAsync(input.ProjectId)).ToHashSet(StringComparer.Ordinal);
    Dictionary<string, string> destinations = new(StringComparer.Ordinal);

    foreach (var record in input.Records)
    {
      if (string.IsNullOrEmpty(record.Part))
        throw new InvalidDataException($"the archive records D1 database {record.Id} with no export to restore from");
      if (!names.Contains(record.Id))
      {
        throw new InvalidDataException(
          $"the archive holds the D1 database {record.Id}, but databaseNames({JsonSerializer.Serialize(input.ProjectId)}) " +
          "does not name it. Refusing to report the project restored while one of its " +
          "databases has nowhere to go.");
      }
      if (record.Kind != ProviderKind || destinations.ContainsKey(record.Id))
        throw new InvalidDataException("The archived D1 database has an unexpected or duplicate destination.");
      var path = input.PartPath(record.Part);
      if (!Path.IsPathRooted(path) || !ArchiveUriEncoding.IsRegularFile(path))
        throw new InvalidDataException("The D1 part resolver must name an absolute file path.");
      destinations[record.Id] = path;
    }

    foreach (var (name, path) in destinations)
    {
      string[] args = ["d1", "execute", name, .. BaseArgs(), "--file", path];
      await RunWranglerAsync(args, cancel);
    }
  }
}

// ============================================================================
// @molecule/api-project-archive-external-state-motherduck
// ============================================================================

public sealed record MotherDuckExternalStateConfig(
  Func<string, Task<string[]?>> Databases,
  string? Token = null,
  string? TokenEnv = null,
  IReadOnlyDictionary<string, string>? Config = null,
  Func<string, string?>? Env = null,
  Func<string, string, IReadOnlyDictionary<string, string>?, Func<string, Task>>? ConnectionRunnerFactory = null);

public sealed class MotherDuckExternalStateArchive(MotherDuckExternalStateConfig config) : IProjectExternalStateProvider
{
  public const string ProviderKind = "motherduck";
  const string PartPrefix = "database/motherduck/";
  const string DefaultTokenEnv = "MOTHERDUCK_TOKEN";
  const string TokenHelpUrl =
    "https://motherduck.com/docs/key-tasks/authenticating-and-connecting-to-motherduck/authenticating-to-motherduck";

  static readonly Regex MdPrefix = new(@"^md:", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex BadDbChars = new(@"[:/\\?#]", RegexOptions.CultureInvariant);
  static readonly Regex DrivePrefix = new(@"^[a-zA-Z]:", RegexOptions.CultureInvariant);

  public string Kind => ProviderKind;

  public static string BareName(string name) => MdPrefix.Replace(name, "");

  async Task<string[]> ResolveDatabasesAsync(string projectId)
  {
    var names = await config.Databases(projectId);
    if (names == null || names.Any(string.IsNullOrEmpty))
    {
      throw new InvalidOperationException(
        $"databases({JsonSerializer.Serialize(projectId)}) must return an array of database names; " +
        $"it returned [object {(names == null ? "Null" : "Array")}]. Refusing to read that as " +
        "\"this project owns no database\" — the caller destroys the project on a successful capture.");
    }
    var normalized = names.Select(BareName).ToArray();
    if (normalized.Any(n =>
          string.IsNullOrEmpty(n) ||
          n != n.Trim() ||
          BadDbChars.IsMatch(n) ||
          n.Contains('\0') ||
          n is "." or ".."))
    {
      throw new ArgumentException("Invalid MotherDuck database name.");
    }
    if (normalized.Distinct(StringComparer.Ordinal).Count() != normalized.Length)
      throw new ArgumentException("The MotherDuck database list has duplicate names.");
    return normalized;
  }

  string ResolveToken()
  {
    if (!string.IsNullOrEmpty(config.Token)) return config.Token;
    var envName = config.TokenEnv ?? DefaultTokenEnv;
    var token = (config.Env ?? Environment.GetEnvironmentVariable)(envName);
    if (string.IsNullOrEmpty(token))
    {
      throw new InvalidOperationException(
        $"{envName} is not set — a MotherDuck capture/export cannot run. " +
        $"Create a token at {TokenHelpUrl} (UI: Settings → \"+ Create token\") and pass it " +
        "or set the env var.");
    }
    return token;
  }

  static void AssertArchiveFile(string path)
  {
    if (string.IsNullOrEmpty(path) ||
        path.Contains('\0') ||
        path.Contains('\\') ||
        DrivePrefix.IsMatch(path) ||
        path.Split('/').Any(seg => string.IsNullOrEmpty(seg) || seg is "." or ".." || seg != seg.Trim()))
    {
      throw new ArgumentException("Archive paths must be canonical relative POSIX file paths.");
    }
  }

  static void AssertExportScripts(IEnumerable<string> files)
  {
    var set = files.ToHashSet(StringComparer.Ordinal);
    if (!set.Contains("schema.sql") || !set.Contains("load.sql"))
      throw new InvalidDataException("The MotherDuck export is missing its schema or load script.");
  }

  static List<string> FilesUnder(string dir)
  {
    List<string> output = [];
    foreach (var entry in new DirectoryInfo(dir).EnumerateFileSystemInfos())
    {
      if (entry.LinkTarget != null || (entry.Attributes & FileAttributes.ReparsePoint) != 0)
        throw new IOException("The MotherDuck export contains a symbolic link.");
      if (entry is DirectoryInfo subDir)
      {
        foreach (var nested in FilesUnder(subDir.FullName))
          output.Add($"{entry.Name}/{nested}");
      }
      else if (entry is FileInfo)
      {
        output.Add(entry.Name);
      }
    }
    return output;
  }

  async Task RunDuckDbSqlAsync(string database, string token, string sql, CancellationToken cancel)
  {
    if (config.ConnectionRunnerFactory != null)
    {
      var runner = config.ConnectionRunnerFactory(database, token, config.Config);
      await runner(sql);
      return;
    }

    var opts = new Dictionary<string, string>(StringComparer.Ordinal);
    if (config.Config != null)
    {
      foreach (var (k, v) in config.Config) opts[k] = v;
    }
    opts["motherduck_token"] = token;
    var connStr = DuckDbInstanceRegistry.BuildConnectionString(string.IsNullOrEmpty(database) ? "md:" : $"md:{database}", opts);
    await using var conn = new DuckDBConnection(connStr);
    await conn.OpenAsync(cancel);
    await using var cmd = conn.CreateCommand();
    cmd.CommandText = sql;
    await cmd.ExecuteNonQueryAsync(cancel);
  }

  public async Task<ExternalStateCapture> Capture(ExternalStateCaptureInput input, CancellationToken cancel = default)
  {
    var databases = await ResolveDatabasesAsync(input.ProjectId);
    var token = ResolveToken();

    List<ExternalStatePart> parts = [];
    List<ExternalStateRecord> records = [];
    if (databases.Length == 0) return new([], []);

    var stage = Path.Combine(input.WorkDir, "motherduck-" + Guid.NewGuid().ToString("N"));
    Directory.CreateDirectory(stage);
    try
    {
      for (int index = 0; index < databases.Length; index++)
      {
        var database = databases[index];
        var exportDir = Path.Combine(stage, index.ToString(CultureInfo.InvariantCulture));
        try
        {
          var sql = $"EXPORT DATABASE '{exportDir.Replace("'", "''", StringComparison.Ordinal)}' (FORMAT PARQUET)";
          await RunDuckDbSqlAsync(database, token, sql, cancel);
        }
        catch (Exception)
        {
          // Deliberately do not forward DuckDB error messages that could quote credentials.
          throw new IOException("MotherDuck could not export a configured database.");
        }

        var files = FilesUnder(exportDir);
        files.Sort(StringComparer.Ordinal);
        AssertExportScripts(files);
        foreach (var file in files)
        {
          AssertArchiveFile(file);
          var content = await File.ReadAllBytesAsync(Path.Combine(exportDir, file), cancel);
          var partPath = $"{PartPrefix}{ArchiveUriEncoding.EncodeUriComponent(database)}/{file}";
          parts.Add(new(
            partPath,
            content,
            Kind: "database",
            Meta: new() { ["engine"] = ProviderKind, ["database"] = database, ["file"] = file }));
          records.Add(new(
            ProviderKind,
            $"{database}:{file}",
            partPath,
            new() { ["database"] = database }));
        }
      }
    }
    finally
    {
      if (Directory.Exists(stage)) Directory.Delete(stage, recursive: true);
    }

    return new(parts.ToArray(), records.ToArray());
  }

  public async Task Restore(ExternalStateRestoreInput input, CancellationToken cancel = default)
  {
    var databases = await ResolveDatabasesAsync(input.ProjectId);
    var token = ResolveToken();

    var grouped = new Dictionary<string, Dictionary<string, string>>(StringComparer.Ordinal);
    foreach (var record in input.Records)
    {
      string? database = record.Detail != null && record.Detail.TryGetValue("database", out var dbObj) ? dbObj as string : null;
      if (record.Kind != ProviderKind ||
          string.IsNullOrEmpty(database) ||
          !databases.Contains(database, StringComparer.Ordinal) ||
          !record.Id.StartsWith($"{database}:", StringComparison.Ordinal))
      {
        throw new InvalidDataException(
          $"the archive holds the MotherDuck database {(string.IsNullOrEmpty(database) ? "(unnamed)" : database)}, but " +
          $"databases({JsonSerializer.Serialize(input.ProjectId)}) does not name it. Refusing to " +
          "report the project restored while one of its databases has nowhere to go.");
      }
      if (string.IsNullOrEmpty(record.Part))
      {
        throw new InvalidDataException(
          $"the archive records MotherDuck database {database} file {record.Id} with no copy to restore from");
      }
      var file = record.Id[(database.Length + 1)..];
      AssertArchiveFile(file);
      AssertArchiveFile(record.Part);
      var source = input.PartPath(record.Part);
      if (!Path.IsPathRooted(source) || !ArchiveUriEncoding.IsRegularFile(source))
        throw new InvalidDataException("The MotherDuck part resolver must name an absolute file path.");
      if (!grouped.TryGetValue(database, out var bucket))
      {
        bucket = new Dictionary<string, string>(StringComparer.Ordinal);
        grouped[database] = bucket;
      }
      if (bucket.ContainsKey(file))
        throw new InvalidDataException("The MotherDuck restore contains a duplicate file.");
      bucket[file] = source;
    }

    foreach (var files in grouped.Values) AssertExportScripts(files.Keys);

    foreach (var (database, files) in grouped)
    {
      var importDir = Path.Combine(Path.GetTempPath(), "mol-motherduck-" + Guid.NewGuid().ToString("N"));
      Directory.CreateDirectory(importDir);
      try
      {
        foreach (var (file, source) in files)
        {
          var content = await File.ReadAllBytesAsync(source, cancel);
          var dest = Path.Combine(importDir, file);
          Directory.CreateDirectory(Path.GetDirectoryName(dest)!);
          await File.WriteAllBytesAsync(dest, content, cancel);
        }
        try
        {
          var name = database.Replace("\"", "\"\"", StringComparison.Ordinal);
          var sql =
            $"CREATE DATABASE IF NOT EXISTS \"{name}\"; USE \"{name}\"; " +
            $"IMPORT DATABASE '{importDir.Replace("'", "''", StringComparison.Ordinal)}'";
          await RunDuckDbSqlAsync("", token, sql, cancel);
        }
        catch (Exception)
        {
          throw new IOException("MotherDuck could not import the archived database.");
        }
      }
      finally
      {
        if (Directory.Exists(importDir)) Directory.Delete(importDir, recursive: true);
      }
    }
  }
}

// ============================================================================
// @molecule/api-project-archive-external-state-pglite
// ============================================================================

public sealed class JoinedPgliteInstanceException(string dataDir) : InvalidOperationException(
  $"the PGlite data directory {dataDir} is already open in this process, so the archived " +
  "database cannot be loaded into it. End the pools using it and restore again.");

public sealed record PgliteExternalStateConfig(
  Func<string, Task<string[]?>> DataDirs,
  int AcquireTimeoutMillis = 30_000,
  long MaxDataDirBytes = 2L * 1024 * 1024 * 1024);

public sealed record PgliteDataDirDump(
  byte[] Bytes,
  Dictionary<string, string> Tables,
  string PostgresVersion);

public sealed class PgliteExternalStateArchive(PgliteExternalStateConfig config) : IProjectExternalStateProvider
{
  public const string ProviderKind = "pglite";
  public const string DumpFormat = "pglite-datadir-tar-gzip";
  const string PartPrefix = "database/pglite/";

  static readonly Regex SchemePattern = new(@"^[a-z][a-z0-9+.-]*://", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex Sha256HexPattern = new(@"^[0-9a-f]{64}$", RegexOptions.CultureInvariant);

  public string Kind => ProviderKind;

  public static string Sha256Hex(byte[] bytes) => ArchiveUriEncoding.Sha256Hex(bytes);

  static string QuoteIdent(string name) => $"\"{name.Replace("\"", "\"\"", StringComparison.Ordinal)}\"";

  public static string CanonicalCounts(IReadOnlyDictionary<string, string> counts)
  {
    var pairs = counts
      .OrderBy(kv => kv.Key, StringComparer.Ordinal)
      .Select(kv => new[] { kv.Key, kv.Value })
      .ToArray();
    return JsonSerializer.Serialize(pairs, SqlMigrations.CompactJson);
  }

  public static async Task<Dictionary<string, string>> CountTablesAsync(PgliteInstance instance)
  {
    var res = await instance.Engine.QueryAsync(
      """
      SELECT n.nspname AS schema, c.relname AS name, c.relkind::text AS kind
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind IN ('r', 'S')
         AND n.nspname <> 'information_schema'
         AND n.nspname NOT LIKE 'pg\_%'
       ORDER BY 1, 2
      """,
      null);
    var counts = new Dictionary<string, string>(StringComparer.Ordinal);
    foreach (var node in res.Rows)
    {
      if (node is not JsonObject row) continue;
      var schema = row["schema"]!.ToString();
      var name = row["name"]!.ToString();
      var kind = row["kind"]!.ToString();
      var rel = $"{QuoteIdent(schema)}.{QuoteIdent(name)}";
      if (kind == "S")
      {
        var seqRes = await instance.Engine.QueryAsync(
          $"SELECT CASE WHEN is_called THEN last_value::text ELSE 'unused' END AS n FROM {rel}",
          null);
        counts[$"sequence {rel}"] = seqRes.Rows.FirstOrDefault()?["n"]?.ToString() ?? "unknown";
      }
      else
      {
        var tblRes = await instance.Engine.QueryAsync($"SELECT count(*)::text AS n FROM {rel}", null);
        counts[rel] = tblRes.Rows.FirstOrDefault()?["n"]?.ToString() ?? "0";
      }
    }
    return counts;
  }

  public static async Task<PgliteDataDirDump> DumpDataDirAsync(string dataDir, int timeoutMillis)
  {
    var instance = await PgliteInstanceRegistry.AcquireInstanceAsync(new PgliteConfig(DataDir: dataDir, AcquireTimeoutMillis: timeoutMillis));
    try
    {
      Action release;
      try { release = await instance.Lock.Acquire("project-archive capture", timeoutMillis); }
      catch (Exception error)
      {
        throw new InvalidOperationException(
          $"could not get the connection to the PGlite database at {dataDir} within " +
          $"{timeoutMillis} ms to capture it",
          error);
      }
      try
      {
        var verRes = await instance.Engine.QueryAsync("SELECT current_setting('server_version') AS v", null);
        var tables = await CountTablesAsync(instance);
        await instance.Engine.ExecAsync("CHECKPOINT");
        var bytes = await instance.Engine.DumpDataDirGzipAsync();
        if (bytes.Length == 0)
          throw new IOException($"PGlite produced an empty dump of {dataDir}");
        var version = verRes.Rows.FirstOrDefault()?["v"]?.ToString() ?? "unknown";
        return new(bytes, tables, version);
      }
      finally
      {
        release();
      }
    }
    finally
    {
      await PgliteInstanceRegistry.ReleaseInstanceAsync(instance);
    }
  }

  static readonly uint[] Crc32Table = BuildCrc32Table();

  static uint[] BuildCrc32Table()
  {
    var table = new uint[256];
    for (uint i = 0; i < 256; i++)
    {
      var c = i;
      for (int k = 0; k < 8; k++) c = (c & 1) != 0 ? 0xEDB88320u ^ (c >> 1) : c >> 1;
      table[i] = c;
    }
    return table;
  }

  static uint ComputeCrc32(ReadOnlySpan<byte> data)
  {
    uint crc = 0xFFFFFFFFu;
    foreach (var b in data) crc = Crc32Table[(crc ^ b) & 0xFF] ^ (crc >> 8);
    return ~crc;
  }

  public static byte[] InflateDump(byte[] gz, long maxBytes)
  {
    try
    {
      if (gz.Length < 18 || gz[0] != 0x1f || gz[1] != 0x8b)
        throw new InvalidDataException("Missing gzip header or trailer.");
      using var input = new MemoryStream(gz, writable: false);
      using var gzip = new GZipStream(input, CompressionMode.Decompress);
      using var output = new MemoryStream();
      var buffer = new byte[65_536];
      long total = 0;
      int read;
      while ((read = gzip.Read(buffer, 0, buffer.Length)) > 0)
      {
        total += read;
        if (total > maxBytes)
          throw new InvalidDataException($"Gzip stream exceeded {maxBytes} bytes.");
        output.Write(buffer, 0, read);
      }
      var result = output.ToArray();
      var expectedCrc = System.Buffers.Binary.BinaryPrimitives.ReadUInt32LittleEndian(gz.AsSpan(gz.Length - 8, 4));
      var expectedSize = System.Buffers.Binary.BinaryPrimitives.ReadUInt32LittleEndian(gz.AsSpan(gz.Length - 4, 4));
      if (expectedSize != (uint)(result.LongLength & 0xFFFFFFFFL) || expectedCrc != ComputeCrc32(result))
        throw new InvalidDataException("Truncated or corrupt gzip trailer.");
      return result;
    }
    catch (Exception error)
    {
      throw new InvalidDataException(
        $"the PGlite dump is not a valid gzip stream of at most {maxBytes} bytes",
        error);
    }
  }

  public static async Task<Dictionary<string, string>> CountLoadedDumpAsync(byte[] tar)
  {
    var instance = await PgliteInstanceRegistry.AcquireInstanceAsync(
      new PgliteConfig(DataDir: PgliteInstanceRegistry.MemoryDataDir, LoadDataDir: tar));
    try { return await CountTablesAsync(instance); }
    finally { await PgliteInstanceRegistry.ReleaseInstanceAsync(instance); }
  }

  public static async Task<Dictionary<string, string>> LoadDataDirAsync(string dataDir, byte[] tar, int timeoutMillis)
  {
    var instance = await PgliteInstanceRegistry.AcquireInstanceAsync(
      new PgliteConfig(DataDir: dataDir, AcquireTimeoutMillis: timeoutMillis, LoadDataDir: tar));
    try
    {
      if (instance.Refs > 1) throw new JoinedPgliteInstanceException(dataDir);
      var release = await instance.Lock.Acquire("project-archive restore", timeoutMillis);
      try { return await CountTablesAsync(instance); }
      finally { release(); }
    }
    finally
    {
      await PgliteInstanceRegistry.ReleaseInstanceAsync(instance);
    }
  }

  sealed record DeclaredEntry(bool IsMemory, string Path);

  async Task<DeclaredEntry[]> ResolveDeclaredAsync(string projectId)
  {
    var dirs = await config.DataDirs(projectId);
    if (dirs == null || dirs.Any(string.IsNullOrEmpty))
    {
      throw new InvalidOperationException(
        $"dataDirs({JsonSerializer.Serialize(projectId)}) must return an array of data directories; " +
        $"it returned [object {(dirs == null ? "Null" : "Array")}]. Refusing to read that as " +
        "\"this project owns no database\" — the caller destroys the project on a successful capture.");
    }
    HashSet<string> seen = new(StringComparer.Ordinal);
    List<DeclaredEntry> declared = [];
    foreach (var dir in dirs)
    {
      DeclaredEntry entry;
      if (dir == PgliteInstanceRegistry.MemoryDataDir)
      {
        entry = new(true, PgliteInstanceRegistry.MemoryDataDir);
      }
      else if (SchemePattern.IsMatch(dir))
      {
        throw new ArgumentException(
          $"dataDirs({JsonSerializer.Serialize(projectId)}) named {dir}, which a server cannot reach. " +
          $"Only filesystem paths and \"{PgliteInstanceRegistry.MemoryDataDir}\" can be archived.");
      }
      else
      {
        entry = new(false, Path.GetFullPath(dir));
      }
      if (!seen.Add(entry.Path))
      {
        throw new ArgumentException(
          $"dataDirs({JsonSerializer.Serialize(projectId)}) named {entry.Path} twice. Each database must be declared once.");
      }
      declared.Add(entry);
    }
    return declared.ToArray();
  }

  static string PartPathFor(string dataDir) =>
    $"{PartPrefix}{ArchiveUriEncoding.EncodeUriComponent(dataDir)}.tar.gz";

  static void AssertDataDir(string dataDir, string projectId)
  {
    var marker = Path.Combine(dataDir, "PG_VERSION");
    if (!ArchiveUriEncoding.IsRegularFile(marker))
    {
      throw new FileNotFoundException(
        $"dataDirs named {dataDir} for project {projectId}, but there is no PGlite data " +
        "directory there. Refusing to treat a missing configured database as an absent one.");
    }
  }

  static void AssertSameCounts(IReadOnlyDictionary<string, string> expected, IReadOnlyDictionary<string, string> actual, string what)
  {
    var expStr = CanonicalCounts(expected);
    var actStr = CanonicalCounts(actual);
    if (expStr != actStr)
    {
      throw new InvalidDataException(
        $"{what}: row counts do not match. Expected {expStr}, found {actStr}.");
    }
  }

  static (string Sha256, long Bytes, Dictionary<string, string> Tables) ReadDetail(ExternalStateRecord record)
  {
    var detail = record.Detail ?? [];
    detail.TryGetValue("format", out var formatObj);
    if (formatObj is not string format || format != DumpFormat)
    {
      throw new InvalidDataException(
        $"the archive records {record.Id} in format {formatObj?.ToString() ?? "undefined"}; this provider reads {DumpFormat}");
    }
    detail.TryGetValue("sha256", out var shaObj);
    if (shaObj is not string sha256 || !Sha256HexPattern.IsMatch(sha256))
      throw new InvalidDataException($"the archive records {record.Id} without a valid sha256");

    detail.TryGetValue("bytes", out var bytesObj);
    long bytes;
    if (bytesObj is int bi) bytes = bi;
    else if (bytesObj is long bl) bytes = bl;
    else if (bytesObj is JsonElement je && je.ValueKind == JsonValueKind.Number && je.TryGetInt64(out var jl)) bytes = jl;
    else bytes = -1;
    if (bytes <= 0)
      throw new InvalidDataException($"the archive records {record.Id} without a valid byte size");

    detail.TryGetValue("tables", out var tablesObj);
    JsonNode? parsed;
    try { parsed = JsonNode.Parse(tablesObj?.ToString() ?? ""); }
    catch (Exception error)
    {
      throw new InvalidDataException($"the archive records {record.Id} with unreadable row counts", error);
    }
    if (parsed is not JsonObject obj)
      throw new InvalidDataException($"the archive records {record.Id} with malformed row counts");

    Dictionary<string, string> tables = new(StringComparer.Ordinal);
    foreach (var (k, v) in obj)
    {
      if (v is not JsonValue jv || jv.GetValueKind() != JsonValueKind.String)
        throw new InvalidDataException($"the archive records {record.Id} with malformed row counts");
      tables[k] = jv.GetValue<string>();
    }
    return (sha256, bytes, tables);
  }

  static string FolderState(string dataDir)
  {
    if (File.Exists(dataDir)) return "occupied";
    if (!Directory.Exists(dataDir)) return "absent";
    return Directory.EnumerateFileSystemEntries(dataDir).Any() ? "occupied" : "empty";
  }

  public async Task<ExternalStateCapture> Capture(ExternalStateCaptureInput input, CancellationToken cancel = default)
  {
    var declared = await ResolveDeclaredAsync(input.ProjectId);
    foreach (var entry in declared)
    {
      if (!entry.IsMemory) AssertDataDir(entry.Path, input.ProjectId);
    }

    List<ExternalStatePart> parts = [];
    List<ExternalStateRecord> records = [];

    foreach (var entry in declared)
    {
      if (entry.IsMemory)
      {
        records.Add(new(ProviderKind, PgliteInstanceRegistry.MemoryDataDir, null, new() { ["durable"] = false }));
        continue;
      }

      var dataDir = entry.Path;
      var dump = await DumpDataDirAsync(dataDir, config.AcquireTimeoutMillis);
      var sha256 = Sha256Hex(dump.Bytes);

      var scratch = Path.Combine(input.WorkDir, $"{ArchiveUriEncoding.EncodeUriComponent(dataDir)}.tar.gz");
      await File.WriteAllBytesAsync(scratch, dump.Bytes, cancel);
      var content = await File.ReadAllBytesAsync(scratch, cancel);
      if (content.Length != dump.Bytes.Length || Sha256Hex(content) != sha256)
      {
        throw new IOException(
          $"the dump of {dataDir} changed between being written and read back. Refusing to archive it.");
      }

      var inflated = InflateDump(content, config.MaxDataDirBytes);
      var loaded = await CountLoadedDumpAsync(inflated);
      AssertSameCounts(dump.Tables, loaded, $"the dump of {dataDir} does not load back intact");

      var partPath = PartPathFor(dataDir);
      parts.Add(new(
        partPath,
        content,
        Kind: "database",
        Meta: new()
        {
          ["engine"] = ProviderKind,
          ["dataDir"] = dataDir,
          ["format"] = DumpFormat,
          ["sha256"] = sha256
        }));
      records.Add(new(
        ProviderKind,
        dataDir,
        partPath,
        new()
        {
          ["format"] = DumpFormat,
          ["sha256"] = sha256,
          ["bytes"] = content.Length,
          ["tables"] = JsonSerializer.Serialize(dump.Tables, SqlMigrations.CompactJson),
          ["postgresVersion"] = dump.PostgresVersion
        }));
    }

    return new(parts.ToArray(), records.ToArray());
  }

  public async Task Restore(ExternalStateRestoreInput input, CancellationToken cancel = default)
  {
    var declared = await ResolveDeclaredAsync(input.ProjectId);
    var folders = declared.Where(d => !d.IsMemory).Select(d => d.Path).ToHashSet(StringComparer.Ordinal);
    var memoryDeclared = declared.Any(d => d.IsMemory);

    List<(string DataDir, byte[] Tar, Dictionary<string, string> Tables)> plans = [];
    foreach (var record in input.Records)
    {
      if (record.Id == PgliteInstanceRegistry.MemoryDataDir)
      {
        bool durableFalse = record.Detail != null &&
                            record.Detail.TryGetValue("durable", out var dur) &&
                            (dur is false || (dur is JsonElement je && je.ValueKind == JsonValueKind.False));
        if (!string.IsNullOrEmpty(record.Part) || !durableFalse)
          throw new InvalidDataException("the archive records an in-memory database with data attached");
        if (!memoryDeclared)
        {
          throw new InvalidDataException(
            $"the archive records an in-memory database, but dataDirs({JsonSerializer.Serialize(input.ProjectId)}) " +
            $"does not declare \"{PgliteInstanceRegistry.MemoryDataDir}\"");
        }
        continue;
      }

      if (string.IsNullOrEmpty(record.Part))
        throw new InvalidDataException($"the archive records database {record.Id} with no dump to restore from");
      if (!folders.Contains(record.Id))
      {
        throw new InvalidDataException(
          $"the archive holds the database {record.Id}, but dataDirs({JsonSerializer.Serialize(input.ProjectId)}) " +
          "does not name it. Refusing to report the project restored while one of its " +
          "databases has nowhere to go.");
      }

      var (sha256, bytes, tables) = ReadDetail(record);
      byte[] content;
      try { content = await File.ReadAllBytesAsync(input.PartPath(record.Part), cancel); }
      catch (Exception error)
      {
        throw new FileNotFoundException($"the dump of {record.Id} is missing from the archive", error);
      }
      if (content.Length != bytes || Sha256Hex(content) != sha256)
      {
        throw new InvalidDataException(
          $"the dump of {record.Id} does not match its recorded checksum " +
          $"({content.Length} bytes, expected {bytes}). Refusing to restore it.");
      }

      var state = FolderState(record.Id);
      if (state == "occupied")
      {
        throw new InvalidOperationException(
          $"cannot restore {record.Id}: something is already there. Restore into an empty " +
          "or absent folder, so a live database is never overwritten.");
      }
      plans.Add((record.Id, InflateDump(content, config.MaxDataDirBytes), tables));
    }

    foreach (var plan in plans)
    {
      var before = FolderState(plan.DataDir);
      if (before == "occupied")
        throw new InvalidOperationException($"cannot restore {plan.DataDir}: it was written to while restoring");
      try
      {
        var tables = await LoadDataDirAsync(plan.DataDir, plan.Tar, config.AcquireTimeoutMillis);
        AssertSameCounts(plan.Tables, tables, $"the restored database at {plan.DataDir}");
      }
      catch (Exception error)
      {
        if (error is not JoinedPgliteInstanceException)
        {
          if (Directory.Exists(plan.DataDir)) Directory.Delete(plan.DataDir, recursive: true);
          if (before == "empty") Directory.CreateDirectory(plan.DataDir);
        }
        throw;
      }
    }
  }
}

// ============================================================================
// @molecule/api-project-archive-object-storage (tar + artifact + provider)
// ============================================================================

public sealed record NormalizedPartPath(
  string Path,
  string[] Segments,
  bool Changed,
  string[] RawSegments);

public sealed record UstarTarEntry(
  string Path,
  byte[] Content,
  int? Mode = null,
  long? Mtime = null,
  string Type = "file");

public sealed record UstarTarLimits(long? MaxUncompressedBytes = null);

public static class UstarTar
{
  public const int BlockSize = 512;
  const int NameSize = 100;
  const int PrefixSize = 155;
  const int ChecksumOffset = 148;
  const int ChecksumSize = 8;
  const int DefaultFileMode = 0x1A4; // 0o644
  const int DefaultDirectoryMode = 0x1ED; // 0o755
  const int ModeMask = 0x1FF; // 0o777
  public const long DefaultMaxUncompressedBytes = 2L * 1024 * 1024 * 1024;
  const int MaxDescribedPathLength = 120;

  static readonly Encoding Utf8 = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false);
  static readonly Regex DrivePattern = new(@"^[a-zA-Z]:[/\\]?", RegexOptions.CultureInvariant);
  static readonly Regex OctalPattern = new(@"^[0-7]+$", RegexOptions.CultureInvariant);

  public static string[] SegmentsOf(string path) => path.Split(['/', '\\']);

  public static NormalizedPartPath NormalizePartPath(string path)
  {
    var rawSegments = SegmentsOf(path);
    var segments = rawSegments.Select(s => s.Trim()).Where(s => s.Length > 0).ToArray();
    var normalized = string.Join("/", segments);
    return new(normalized, segments, normalized != path, rawSegments);
  }

  public static string PathCollisionKey(string path) =>
    NormalizePartPath(path).Path.Normalize(NormalizationForm.FormC).ToLowerInvariant();

  public static string DescribePath(string path)
  {
    StringBuilder escaped = new();
    bool truncated = false;
    foreach (var rune in path.EnumerateRunes())
    {
      int code = rune.Value;
      var rendered = code < 0x20 || code == 0x7f
        ? $"\\x{code:x2}"
        : rune.ToString();
      if (escaped.Length + rendered.Length > MaxDescribedPathLength)
      {
        truncated = true;
        break;
      }
      escaped.Append(rendered);
    }
    return truncated ? escaped + "..." : escaped.ToString();
  }

  static long ResolveMaxUncompressedBytes(UstarTarLimits? limits)
  {
    var cap = limits?.MaxUncompressedBytes ?? DefaultMaxUncompressedBytes;
    if (cap <= 0)
      throw new ArgumentException($"Invalid maxUncompressedBytes: {cap} (expected a positive number of bytes).");
    return cap;
  }

  static void AssertSafePath(string? path, string label)
  {
    if (string.IsNullOrEmpty(path))
      throw new ArgumentException($"Invalid {label}: the path is empty.");
    if (path.Contains('\0'))
      throw new ArgumentException($"Invalid {label} \"{DescribePath(path)}\": paths must not contain NUL bytes.");
    if (path.StartsWith('/') || path.StartsWith('\\'))
      throw new ArgumentException($"Unsafe {label} \"{DescribePath(path)}\": absolute paths are rejected.");
    if (DrivePattern.IsMatch(path))
      throw new ArgumentException($"Unsafe {label} \"{DescribePath(path)}\": drive-qualified paths are rejected.");

    var model = NormalizePartPath(path);
    var segments = model.RawSegments;

    if (segments.All(s => s is "." or ""))
      throw new ArgumentException($"Invalid {label} \"{DescribePath(path)}\": the path names no file (it is \".\" or empty).");

    foreach (var segment in segments)
    {
      if (segment == "..")
        throw new ArgumentException($"Unsafe {label} \"{DescribePath(path)}\": paths containing a \"..\" segment are rejected (path traversal).");
    }
    foreach (var segment in segments)
    {
      if (segment == ".")
        throw new ArgumentException($"Unsafe {label} \"{DescribePath(path)}\": paths containing a \".\" segment are rejected (ambiguous on restore).");
      if (segment == "")
        throw new ArgumentException($"Unsafe {label} \"{DescribePath(path)}\": paths containing an empty segment are rejected (ambiguous on restore).");
    }
    foreach (var segment in segments)
    {
      if (segment != segment.Trim())
      {
        throw new ArgumentException(
          $"Unsafe {label} \"{DescribePath(path)}\": the segment \"{DescribePath(segment)}\" is padded " +
          "with whitespace, which is rejected. Windows and macOS strip a trailing space, so \".env \" " +
          "IS \".env\" there — a padded segment is a different string to a matching rule and the same " +
          "file to the filesystem.");
      }
    }
    if (path.Contains('\\'))
    {
      throw new ArgumentException(
        $"Unsafe {label} \"{DescribePath(path)}\": paths must use \"/\" as their separator, and this one " +
        $"contains a backslash. It is REJECTED rather than folded to \"{DescribePath(model.Path)}\", " +
        "because the path you send and the path the manifest records must be identical. (A \"\\\" that " +
        "some rules read as a separator and others as an ordinary character is how \"config\\.env\" " +
        "was archived past the secrets refusal.)");
    }
    if (model.Changed)
    {
      throw new ArgumentException(
        $"Unsafe {label} \"{DescribePath(path)}\": it is not canonical — it normalises to " +
        $"\"{DescribePath(model.Path)}\". A path is REJECTED rather than rewritten, so the caller's " +
        "path and the stored path are always the same string.");
    }
  }

  public static void AssertSafePartPath(string? path) => AssertSafePath(path, "part path");
  public static void AssertSafeEntryPath(string? path) => AssertSafePath(path, "tar entry path");

  static void WriteString(byte[] header, string value, int offset, int size)
  {
    var bytes = Utf8.GetBytes(value);
    if (bytes.Length > size)
      throw new ArgumentException($"Value \"{DescribePath(value)}\" does not fit in a {size}-byte tar header field.");
    Buffer.BlockCopy(bytes, 0, header, offset, bytes.Length);
  }

  static void WriteOctal(byte[] header, long value, int offset, int size)
  {
    if (value < 0)
      throw new ArgumentException($"Cannot encode {value} as a tar octal field.");
    int digits = size - 1;
    var octal = Convert.ToString(value, 8);
    if (octal.Length > digits)
    {
      long max = (1L << (digits * 3)) - 1;
      throw new ArgumentException($"Value {value} does not fit in a {digits}-digit octal tar header field (max {max}).");
    }
    WriteString(header, octal.PadLeft(digits, '0'), offset, digits);
  }

  static long ReadOctal(byte[] header, int offset, int size, string field)
  {
    var raw = Encoding.ASCII.GetString(header, offset, size);
    var trimmed = raw.Replace('\0', ' ').Trim();
    if (trimmed.Length == 0) return 0;
    if (!OctalPattern.IsMatch(trimmed))
      throw new InvalidDataException($"Corrupt tar header: the \"{field}\" field is not a valid octal numeric field.");
    try { return Convert.ToInt64(trimmed, 8); }
    catch (OverflowException)
    {
      throw new InvalidDataException($"Corrupt tar header: the \"{field}\" field is out of range.");
    }
  }

  static string ReadString(byte[] header, int offset, int size)
  {
    int end = Array.IndexOf<byte>(header, 0, offset, size);
    int len = end < 0 ? size : end - offset;
    return Utf8.GetString(header, offset, len);
  }

  static (long Unsigned, long Signed) ComputeChecksums(byte[] header)
  {
    long unsigned = 0;
    long signed = 0;
    for (int i = 0; i < BlockSize; i++)
    {
      bool blank = i >= ChecksumOffset && i < ChecksumOffset + ChecksumSize;
      byte b = blank ? (byte)0x20 : header[i];
      unsigned += b;
      signed += b > 0x7f ? b - 256 : b;
    }
    return (unsigned, signed);
  }

  static (string Name, string Prefix) SplitPath(string path)
  {
    if (Utf8.GetByteCount(path) <= NameSize) return (path, "");
    var parts = SegmentsOf(path);
    for (int i = 1; i < parts.Length; i++)
    {
      var prefix = string.Join("/", parts[..i]);
      var name = string.Join("/", parts[i..]);
      if (Utf8.GetByteCount(prefix) <= PrefixSize && Utf8.GetByteCount(name) <= NameSize)
        return (name, prefix);
    }
    throw new ArgumentException(
      $"Path \"{DescribePath(path)}\" ({Utf8.GetByteCount(path)} bytes) cannot be represented in the ustar " +
      $"format: it needs a \"/\" split with at most {PrefixSize} bytes of prefix and {NameSize} bytes of name.");
  }

  static byte[] BuildHeader(UstarTarEntry entry, string path)
  {
    bool isDir = entry.Type == "directory";
    var headerPath = isDir ? $"{path}/" : path;
    var (name, prefix) = SplitPath(headerPath);
    var header = new byte[BlockSize];

    WriteString(header, name, 0, NameSize);
    WriteOctal(header, (entry.Mode ?? (isDir ? DefaultDirectoryMode : DefaultFileMode)) & ModeMask, 100, 8);
    WriteOctal(header, 0, 108, 8);
    WriteOctal(header, 0, 116, 8);
    WriteOctal(header, isDir ? 0 : entry.Content.Length, 124, 12);
    WriteOctal(header, entry.Mtime ?? 0, 136, 12);
    WriteString(header, isDir ? "5" : "0", 156, 1);
    WriteString(header, "ustar\0", 257, 6);
    WriteString(header, "00", 263, 2);
    WriteOctal(header, 0, 329, 8);
    WriteOctal(header, 0, 337, 8);
    WriteString(header, prefix, 345, PrefixSize);

    Array.Fill<byte>(header, 0x20, ChecksumOffset, ChecksumSize);
    var (unsigned, _) = ComputeChecksums(header);
    WriteString(header, $"{Convert.ToString(unsigned, 8).PadLeft(6, '0')}\0 ", ChecksumOffset, ChecksumSize);
    return header;
  }

  public static byte[] CreateTar(IReadOnlyList<UstarTarEntry> entries)
  {
    Dictionary<string, string> seen = new(StringComparer.Ordinal);
    using var output = new MemoryStream();
    foreach (var entry in entries)
    {
      var path = entry.Type == "directory" ? entry.Path.TrimEnd('/') : entry.Path;
      AssertSafeEntryPath(path);
      var key = PathCollisionKey(path);
      if (seen.TryGetValue(key, out var previous))
      {
        throw new ArgumentException(
          $"Duplicate tar entry path \"{DescribePath(path)}\": it collides with \"{DescribePath(previous)}\" " +
          "after Unicode/case normalisation, so restoring both would overwrite one with the other.");
      }
      seen[key] = path;
      output.Write(BuildHeader(entry, path));
      if (entry.Type == "directory") continue;
      if (entry.Content.Length > 0)
      {
        output.Write(entry.Content);
        int remainder = entry.Content.Length % BlockSize;
        if (remainder != 0) output.Write(new byte[BlockSize - remainder]);
      }
    }
    output.Write(new byte[BlockSize * 2]);
    return output.ToArray();
  }

  static bool IsZeroBlock(byte[] block)
  {
    for (int i = 0; i < block.Length; i++) if (block[i] != 0) return false;
    return true;
  }

  public static UstarTarEntry[] ParseTar(byte[] data, UstarTarLimits? limits = null)
  {
    var maxUncompressedBytes = ResolveMaxUncompressedBytes(limits);
    if (data.Length == 0)
      throw new InvalidDataException("Corrupt tar archive: the archive is empty (0 bytes).");
    if (data.Length % BlockSize != 0)
      throw new InvalidDataException($"Corrupt tar archive: length {data.Length} is not a multiple of {BlockSize} bytes.");
    if (data.Length > maxUncompressedBytes)
    {
      throw new InvalidDataException(
        $"Tar archive is too large: {data.Length} bytes exceeds the {maxUncompressedBytes}-byte maxUncompressedBytes cap.");
    }

    List<UstarTarEntry> entries = [];
    Dictionary<string, string> seen = new(StringComparer.Ordinal);
    int offset = 0;
    long totalContentBytes = 0;
    bool sawEnd = false;
    var header = new byte[BlockSize];

    while (offset + BlockSize <= data.Length)
    {
      Buffer.BlockCopy(data, offset, header, 0, BlockSize);
      if (IsZeroBlock(header))
      {
        sawEnd = true;
        break;
      }
      int blockIndex = offset / BlockSize;
      var storedChecksum = ReadOctal(header, ChecksumOffset, ChecksumSize, "chksum");
      var (unsigned, signed) = ComputeChecksums(header);
      if (storedChecksum != unsigned && storedChecksum != signed)
      {
        throw new InvalidDataException(
          $"Corrupt tar archive: header checksum mismatch at block {blockIndex} — the archive has been " +
          "truncated, corrupted, or tampered with.");
      }
      var magic = Encoding.ASCII.GetString(header, 257, 5);
      if (magic != "ustar")
        throw new InvalidDataException($"Unsupported tar archive at block {blockIndex}: the \"ustar\" magic is missing.");

      byte typeByte = header[156];
      char typeflag = typeByte == 0 ? '0' : (char)typeByte;
      if (typeflag is not ('0' or '5'))
      {
        throw new InvalidDataException(
          $"Unsupported tar entry type at block {blockIndex}: only regular files (\"0\") and directories (\"5\") are supported.");
      }

      var name = ReadString(header, 0, NameSize);
      var prefix = ReadString(header, 345, PrefixSize);
      var rawPath = prefix.Length == 0 ? name : $"{prefix}/{name}";
      var path = typeflag == '5' ? rawPath.TrimEnd('/') : rawPath;
      AssertSafeEntryPath(path);

      var key = PathCollisionKey(path);
      if (seen.TryGetValue(key, out var previous))
      {
        throw new InvalidDataException(
          $"Corrupt tar archive: duplicate entry path \"{DescribePath(path)}\" collides with " +
          $"\"{DescribePath(previous)}\" after Unicode/case normalisation.");
      }
      seen[key] = path;

      long size = typeflag == '5' ? 0 : ReadOctal(header, 124, 12, "size");
      totalContentBytes += size;
      if (totalContentBytes > maxUncompressedBytes)
      {
        throw new InvalidDataException(
          $"Tar archive contents are too large: entry \"{DescribePath(path)}\" pushes the total past the " +
          $"{maxUncompressedBytes}-byte maxUncompressedBytes cap.");
      }

      long dataStart = offset + BlockSize;
      if (dataStart + size > data.Length)
      {
        throw new InvalidDataException(
          $"Corrupt tar archive: entry \"{DescribePath(path)}\" claims {size} bytes but the archive ends early.");
      }

      var content = new byte[size];
      if (size > 0) Buffer.BlockCopy(data, (int)dataStart, content, 0, (int)size);
      int mode = (int)(ReadOctal(header, 100, 8, "mode") & ModeMask);
      long mtime = ReadOctal(header, 136, 12, "mtime");

      entries.Add(new(path, content, mode, mtime, typeflag == '5' ? "directory" : "file"));
      offset = (int)(dataStart + ((size + BlockSize - 1) / BlockSize) * BlockSize);
    }

    if (!sawEnd)
      throw new InvalidDataException("Corrupt tar archive: the end-of-archive marker is missing — the archive is truncated.");

    return entries.ToArray();
  }

  public static byte[] GzipBytes(byte[] data)
  {
    using var ms = new MemoryStream();
    using (var gz = new GZipStream(ms, CompressionLevel.Optimal, leaveOpen: true))
      gz.Write(data, 0, data.Length);
    return ms.ToArray();
  }

  public static byte[] GunzipBytes(byte[] data, UstarTarLimits? limits = null)
  {
    var maxUncompressedBytes = ResolveMaxUncompressedBytes(limits);
    if (data.Length >= 8 && maxUncompressedBytes < 0x1_0000_0000L)
    {
      uint declared = BitConverter.ToUInt32(data, data.Length - 4);
      if (declared > maxUncompressedBytes)
      {
        throw new InvalidDataException(
          $"Refusing to decompress: the gzip stream declares {declared} uncompressed bytes, past the " +
          $"{maxUncompressedBytes}-byte maxUncompressedBytes cap.");
      }
    }

    try
    {
      using var input = new MemoryStream(data, writable: false);
      using var gz = new GZipStream(input, CompressionMode.Decompress);
      using var output = new MemoryStream();
      var buffer = new byte[65_536];
      long total = 0;
      int read;
      while ((read = gz.Read(buffer, 0, buffer.Length)) > 0)
      {
        total += read;
        if (total > maxUncompressedBytes)
        {
          throw new InvalidDataException(
            $"Refusing to decompress: the gzip stream expands past the {maxUncompressedBytes}-byte " +
            "maxUncompressedBytes cap (possible decompression bomb).");
        }
        output.Write(buffer, 0, read);
      }
      return output.ToArray();
    }
    catch (InvalidDataException ex) when (ex.Message.StartsWith("Refusing to decompress:", StringComparison.Ordinal))
    {
      throw;
    }
    catch (Exception error)
    {
      throw new InvalidDataException("Corrupt artifact: the bytes are not a valid gzip stream.", error);
    }
  }
}

public sealed record ProjectArchivePart(
  string Path,
  byte[] Content,
  int? Mode = null,
  string? Kind = null,
  Dictionary<string, string>? Meta = null);

public sealed record ArchiveManifestPartsSummary(int Count, long Bytes, string Sha256);

public sealed record ArchiveManifestEntry(
  string Path,
  long Bytes,
  [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Kind = null,
  [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] Dictionary<string, string>? Meta = null);

public sealed record ArchiveManifest(
  int FormatVersion,
  string ProjectId,
  string CreatedAt,
  ArchiveManifestPartsSummary Parts,
  ArchiveManifestEntry[] Entries,
  [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] Dictionary<string, string>? Metadata = null);

public sealed record DigestedManifestHeader(
  int FormatVersion,
  string ProjectId,
  string CreatedAt,
  int Count,
  long Bytes,
  Dictionary<string, string>? Metadata = null);

public sealed record NormalizedArchivePart(
  string Path,
  byte[] Content,
  int Mode,
  string? Kind = null,
  Dictionary<string, string>? Meta = null);

public sealed record ArchiveVerification(
  bool Downloaded,
  bool ChecksumMatched,
  bool ManifestParsed,
  bool EntriesMatched,
  bool DigestMatched,
  [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Error = null);

public sealed record ArchiveOrphanCleanup(
  bool Attempted,
  bool Deleted,
  [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Error = null);

public sealed record ObjectStorageArchiveResult(
  string ProjectId,
  string StorageId,
  ArchiveManifest Manifest,
  long Bytes,
  bool Verified,
  ArchiveVerification Verification,
  ArchiveOrphanCleanup OrphanCleanup);

public sealed record ProjectArchiveInput(
  string ProjectId,
  IReadOnlyList<ProjectArchivePart> Parts,
  Dictionary<string, string>? Metadata = null,
  int? MinParts = null,
  IReadOnlyList<string>? RequiredPaths = null);

public sealed record ProjectArchiveRestoreInput(string ProjectId, string StorageId);

public sealed record ProjectArchiveRestoreResult(
  string ProjectId,
  ArchiveManifest Manifest,
  ProjectArchivePart[] Parts);

public sealed record ProjectArchiveStatus(
  string ProjectId,
  string StorageId,
  string ArchivedAt,
  long Bytes,
  ArchiveManifest Manifest);

public sealed record ArtifactVerificationInput(
  byte[] Artifact,
  string Sha256,
  int Parts,
  string StorageId,
  long? MaxArtifactBytes = null,
  long? MaxUncompressedBytes = null);

public static class ProjectArchiveArtifact
{
  public const int ArchiveFormatVersion = 3;
  public const int MinReadableFormatVersion = 3;
  public const string ManifestEntry = "manifest.json";
  public const string PartPrefix = "parts/";
  public const long DefaultMaxArtifactBytes = 512L * 1024 * 1024;
  public const long DefaultMaxUncompressedBytes = 2L * 1024 * 1024 * 1024;
  const int DefaultPartMode = 0x1A4; // 0o644
  const int ModeMask = 0x1FF; // 0o777
  const string IndexDigestMarker = "\0manifest-entries\0";
  const string HeaderDigestMarker = "\0manifest-header\0";

  static readonly Encoding Utf8 = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false);
  static readonly JsonSerializerOptions CompactJson = new()
  {
    Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping
  };
  internal static readonly JsonSerializerOptions ManifestJson = new()
  {
    PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
    WriteIndented = true,
    Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping
  };

  static readonly string[] ManifestKeys = ["formatVersion", "projectId", "createdAt", "parts", "entries", "metadata"];
  static readonly string[] ManifestPartsKeys = ["count", "bytes", "sha256"];
  static readonly string[] ManifestEntryKeys = ["path", "bytes", "kind", "meta"];

  public static string Sha256Hex(byte[] data) => ArchiveUriEncoding.Sha256Hex(data);
  public static int NormalizeMode(int? mode) => (mode ?? DefaultPartMode) & ModeMask;

  public static T[] SortByPath<T>(IEnumerable<T> items, Func<T, string> getPath) =>
    items.OrderBy(getPath, StringComparer.Ordinal).ToArray();

  public static long TotalBytes(IEnumerable<NormalizedArchivePart> parts) =>
    parts.Sum(p => (long)p.Content.Length);

  public static ArchiveManifestEntry[] EntriesIndexOf(IReadOnlyList<NormalizedArchivePart> parts) =>
    SortByPath(parts, p => p.Path)
      .Select(p => new ArchiveManifestEntry(
        p.Path,
        p.Content.Length,
        p.Kind,
        p.Meta != null ? new Dictionary<string, string>(p.Meta, StringComparer.Ordinal) : null))
      .ToArray();

  static string CanonicalIndex(IReadOnlyList<ArchiveManifestEntry> entries)
  {
    var arr = new JsonArray();
    foreach (var entry in entries)
    {
      JsonNode? metaNode = null;
      if (entry.Meta != null)
      {
        var pairs = new JsonArray();
        foreach (var k in entry.Meta.Keys.OrderBy(x => x, StringComparer.Ordinal))
          pairs.Add(new JsonArray { JsonValue.Create(k), JsonValue.Create(entry.Meta[k]) });
        metaNode = pairs;
      }
      arr.Add(new JsonArray
      {
        JsonValue.Create(entry.Path),
        JsonValue.Create(entry.Bytes),
        entry.Kind != null ? JsonValue.Create(entry.Kind) : null,
        metaNode
      });
    }
    return arr.ToJsonString(CompactJson);
  }

  static string CanonicalHeader(DigestedManifestHeader header)
  {
    JsonNode? metaNode = null;
    if (header.Metadata != null)
    {
      var pairs = new JsonArray();
      foreach (var k in header.Metadata.Keys.OrderBy(x => x, StringComparer.Ordinal))
        pairs.Add(new JsonArray { JsonValue.Create(k), JsonValue.Create(header.Metadata[k]) });
      metaNode = pairs;
    }
    var arr = new JsonArray
    {
      JsonValue.Create(header.FormatVersion),
      JsonValue.Create(header.ProjectId),
      JsonValue.Create(header.CreatedAt),
      JsonValue.Create(header.Count),
      JsonValue.Create(header.Bytes),
      metaNode
    };
    return arr.ToJsonString(CompactJson);
  }

  public static DigestedManifestHeader HeaderOf(ArchiveManifest manifest) =>
    new(
      manifest.FormatVersion,
      manifest.ProjectId,
      manifest.CreatedAt,
      manifest.Parts.Count,
      manifest.Parts.Bytes,
      manifest.Metadata != null ? new Dictionary<string, string>(manifest.Metadata, StringComparer.Ordinal) : null);

  public static string PartsDigest(IReadOnlyList<NormalizedArchivePart> parts, DigestedManifestHeader header)
  {
    var sorted = SortByPath(parts, p => p.Path);
    using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
    byte[] nul = [0];

    foreach (var part in sorted)
    {
      hash.AppendData(Utf8.GetBytes(part.Path));
      hash.AppendData(nul);
      hash.AppendData(Utf8.GetBytes(Convert.ToString(part.Mode, 8)));
      hash.AppendData(nul);
      hash.AppendData(Utf8.GetBytes(part.Content.Length.ToString(CultureInfo.InvariantCulture)));
      hash.AppendData(nul);
      hash.AppendData(part.Content);
      hash.AppendData(nul);
    }

    var indexBytes = Utf8.GetBytes(CanonicalIndex(EntriesIndexOf(sorted)));
    hash.AppendData(Utf8.GetBytes(IndexDigestMarker));
    hash.AppendData(Utf8.GetBytes(indexBytes.Length.ToString(CultureInfo.InvariantCulture)));
    hash.AppendData(nul);
    hash.AppendData(indexBytes);

    var headerBytes = Utf8.GetBytes(CanonicalHeader(header));
    hash.AppendData(Utf8.GetBytes(HeaderDigestMarker));
    hash.AppendData(Utf8.GetBytes(headerBytes.Length.ToString(CultureInfo.InvariantCulture)));
    hash.AppendData(nul);
    hash.AppendData(headerBytes);

    return Convert.ToHexString(hash.GetHashAndReset()).ToLowerInvariant();
  }

  static void AssertNoUndeclaredKeys(JsonElement obj, string[] allowed, string what, string storageId)
  {
    var undeclared = obj.EnumerateObject()
      .Select(p => p.Name)
      .Where(k => !allowed.Contains(k, StringComparer.Ordinal))
      .ToArray();
    if (undeclared.Length == 0) return;

    throw new InvalidDataException(
      $"Project archive \"{storageId}\" has a malformed {what}: it carries the undeclared key(s) " +
      $"{string.Join(", ", undeclared.Select(k => $"\"{UstarTar.DescribePath(k)}\""))}. A manifest carries exactly " +
      $"{string.Join(", ", allowed.Select(k => $"\"{k}\""))} — anything else sits OUTSIDE " +
      "manifest.parts.sha256 (which digests a fixed field list) yet still reaches the caller on " +
      "RestoreResult.manifest, which makes it an unauthenticated instruction to the restore path.");
  }

  static bool TryReadStringMap(JsonElement elem, out Dictionary<string, string>? map)
  {
    map = null;
    if (elem.ValueKind != JsonValueKind.Object) return false;
    var dict = new Dictionary<string, string>(StringComparer.Ordinal);
    foreach (var prop in elem.EnumerateObject())
    {
      if (prop.Value.ValueKind != JsonValueKind.String) return false;
      dict[prop.Name] = prop.Value.GetString()!;
    }
    map = dict;
    return true;
  }

  static ArchiveManifest ParseManifest(byte[] content, string storageId)
  {
    JsonDocument doc;
    try
    {
      doc = JsonDocument.Parse(content);
    }
    catch (Exception)
    {
      var scrubbed = new FormatException("Manifest JSON is malformed (parser message withheld: it quotes archive bytes)");
      throw new InvalidDataException(
        $"Project archive \"{storageId}\" has an unreadable {ManifestEntry}: it is not valid JSON.",
        scrubbed);
    }

    using (doc)
    {
      var root = doc.RootElement;
      if (root.ValueKind != JsonValueKind.Object ||
          !root.TryGetProperty("formatVersion", out var fmtProp) || fmtProp.ValueKind != JsonValueKind.Number || !fmtProp.TryGetInt32(out var formatVersion) ||
          !root.TryGetProperty("projectId", out var projProp) || projProp.ValueKind != JsonValueKind.String ||
          !root.TryGetProperty("createdAt", out var createdProp) || createdProp.ValueKind != JsonValueKind.String ||
          !root.TryGetProperty("parts", out var partsProp) || partsProp.ValueKind != JsonValueKind.Object ||
          !partsProp.TryGetProperty("count", out var countProp) || countProp.ValueKind != JsonValueKind.Number || !countProp.TryGetInt32(out var partsCount) ||
          !partsProp.TryGetProperty("bytes", out var bytesProp) || bytesProp.ValueKind != JsonValueKind.Number || !bytesProp.TryGetInt64(out var partsBytes) ||
          !partsProp.TryGetProperty("sha256", out var shaProp) || shaProp.ValueKind != JsonValueKind.String ||
          !root.TryGetProperty("entries", out var entriesProp) || entriesProp.ValueKind != JsonValueKind.Array)
      {
        throw new InvalidDataException($"Project archive \"{storageId}\" has a malformed {ManifestEntry}.");
      }

      Dictionary<string, string>? metadata = null;
      if (root.TryGetProperty("metadata", out var metaProp))
      {
        if (!TryReadStringMap(metaProp, out metadata))
          throw new InvalidDataException($"Project archive \"{storageId}\" has a malformed {ManifestEntry}.");
      }

      AssertNoUndeclaredKeys(root, ManifestKeys, ManifestEntry, storageId);
      AssertNoUndeclaredKeys(partsProp, ManifestPartsKeys, $"{ManifestEntry} \"parts\"", storageId);

      List<ArchiveManifestEntry> entries = [];
      int rowIndex = 0;
      foreach (var item in entriesProp.EnumerateArray())
      {
        if (item.ValueKind != JsonValueKind.Object ||
            !item.TryGetProperty("path", out var ep) || ep.ValueKind != JsonValueKind.String ||
            !item.TryGetProperty("bytes", out var eb) || eb.ValueKind != JsonValueKind.Number || !eb.TryGetInt64(out var eBytes))
        {
          throw new InvalidDataException(
            $"Project archive \"{storageId}\" has a malformed {ManifestEntry}: index row {rowIndex} is " +
            "not { path: string, bytes: number, kind?: string, meta?: Record<string, string> }.");
        }
        string? eKind = null;
        if (item.TryGetProperty("kind", out var ek))
        {
          if (ek.ValueKind != JsonValueKind.String)
          {
            throw new InvalidDataException(
              $"Project archive \"{storageId}\" has a malformed {ManifestEntry}: index row {rowIndex} is " +
              "not { path: string, bytes: number, kind?: string, meta?: Record<string, string> }.");
          }
          eKind = ek.GetString();
        }
        Dictionary<string, string>? eMeta = null;
        if (item.TryGetProperty("meta", out var em))
        {
          if (!TryReadStringMap(em, out eMeta))
          {
            throw new InvalidDataException(
              $"Project archive \"{storageId}\" has a malformed {ManifestEntry}: index row {rowIndex} is " +
              "not { path: string, bytes: number, kind?: string, meta?: Record<string, string> }.");
          }
        }
        AssertNoUndeclaredKeys(item, ManifestEntryKeys, $"{ManifestEntry} index row {rowIndex}", storageId);
        entries.Add(new(ep.GetString()!, eBytes, eKind, eMeta));
        rowIndex++;
      }

      if (formatVersion > ArchiveFormatVersion)
      {
        throw new InvalidDataException(
          $"Project archive \"{storageId}\" uses format version {formatVersion}, but this " +
          $"provider understands at most version {ArchiveFormatVersion}. Upgrade @molecule/api-project-archive-object-storage.");
      }
      if (formatVersion < MinReadableFormatVersion)
      {
        throw new InvalidDataException(
          $"Project archive \"{storageId}\" uses format version {formatVersion}, which this " +
          $"provider cannot read (the oldest readable layout is version {MinReadableFormatVersion}): " +
          "version 1 laid its content out as privileged \"source\"/\"database\" channels rather than the generic " +
          $"\"{PartPrefix}\" one, and version 2 carried an \"excluded\" manifest field that no longer exists and " +
          "that its digest covered. Restore it with the provider version that wrote it, or extract it by hand — it is a plain tar.gz.");
      }

      return new ArchiveManifest(
        formatVersion,
        projProp.GetString()!,
        createdProp.GetString()!,
        new ArchiveManifestPartsSummary(partsCount, partsBytes, shaProp.GetString()!),
        entries.ToArray(),
        metadata);
    }
  }

  static ArchiveManifest ManifestFrom(IReadOnlyList<UstarTarEntry> entries, string storageId)
  {
    var entry = entries.FirstOrDefault(e => e.Path == ManifestEntry)
      ?? throw new InvalidDataException($"Project archive \"{storageId}\" is missing its {ManifestEntry} entry.");
    return ParseManifest(entry.Content, storageId);
  }

  static NormalizedArchivePart[] CollectParts(IReadOnlyList<UstarTarEntry> entries, string storageId)
  {
    List<NormalizedArchivePart> parts = [];
    Dictionary<string, string> seen = new(StringComparer.Ordinal);
    foreach (var entry in entries)
    {
      if (entry.Type == "directory") continue;
      if (!entry.Path.StartsWith(PartPrefix, StringComparison.Ordinal)) continue;
      var path = entry.Path[PartPrefix.Length..];
      try { UstarTar.AssertSafePartPath(path); }
      catch (Exception error)
      {
        throw new InvalidDataException(
          $"Project archive \"{storageId}\" contains an unsafe part path: {error.Message}",
          error);
      }
      var key = UstarTar.PathCollisionKey(path);
      if (seen.TryGetValue(key, out var collision))
      {
        throw new InvalidDataException(
          $"Project archive \"{storageId}\" contains colliding part paths " +
          $"\"{UstarTar.DescribePath(collision)}\" and \"{UstarTar.DescribePath(path)}\": they normalise to the same " +
          "file and would overwrite each other on restore.");
      }
      seen[key] = path;
      parts.Add(new(path, entry.Content, NormalizeMode(entry.Mode)));
    }
    return SortByPath(parts, p => p.Path);
  }

  static NormalizedArchivePart[] ReconcileParts(
    IReadOnlyList<NormalizedArchivePart> parts,
    ArchiveManifest manifest,
    string storageId)
  {
    if (manifest.Entries.Length != manifest.Parts.Count)
    {
      throw new InvalidDataException(
        $"Project archive \"{storageId}\" has an inconsistent {ManifestEntry}: it declares " +
        $"{manifest.Parts.Count} part(s) but indexes {manifest.Entries.Length}.");
    }
    Dictionary<string, ArchiveManifestEntry> index = new(StringComparer.Ordinal);
    foreach (var entry in manifest.Entries)
    {
      if (index.ContainsKey(entry.Path))
      {
        throw new InvalidDataException(
          $"Project archive \"{storageId}\" indexes the part path \"{UstarTar.DescribePath(entry.Path)}\" " +
          $"twice in its {ManifestEntry}.");
      }
      index[entry.Path] = entry;
    }

    return parts.Select(part =>
    {
      if (!index.TryGetValue(part.Path, out var entry))
      {
        throw new InvalidDataException(
          $"Project archive \"{storageId}\" contains a part at \"{UstarTar.DescribePath(part.Path)}\" that its " +
          $"{ManifestEntry} does not index, so nothing records what it is.");
      }
      if (entry.Bytes != part.Content.Length)
      {
        throw new InvalidDataException(
          $"Project archive \"{storageId}\" declares {entry.Bytes} byte(s) for the part at " +
          $"\"{UstarTar.DescribePath(part.Path)}\", the artifact holds {part.Content.Length}.");
      }
      return new NormalizedArchivePart(
        part.Path,
        part.Content,
        part.Mode,
        entry.Kind,
        entry.Meta != null ? new Dictionary<string, string>(entry.Meta, StringComparer.Ordinal) : null);
    }).ToArray();
  }

  static void AssertNoStowawayMembers(IReadOnlyList<UstarTarEntry> entries, string storageId)
  {
    foreach (var entry in entries)
    {
      if (entry.Type == "directory")
      {
        throw new InvalidDataException(
          $"Project archive \"{storageId}\" contains the DIRECTORY member " +
          $"\"{UstarTar.DescribePath(entry.Path)}\". This provider writes no directory members at all, so " +
          "one is evidence the artifact was re-packed elsewhere — and nothing counts, digests, " +
          "verifies or restores it, while an extractor still creates it. It is REFUSED rather " +
          $"than silently ignored, wherever it sits, \"{PartPrefix}\" included.");
      }
      if (entry.Path == ManifestEntry) continue;
      if (entry.Path.StartsWith(PartPrefix, StringComparison.Ordinal)) continue;
      throw new InvalidDataException(
        $"Project archive \"{storageId}\" contains the member \"{UstarTar.DescribePath(entry.Path)}\", which is " +
        $"outside the only two namespaces an artifact may use (\"{ManifestEntry}\" and \"{PartPrefix}\"). " +
        "Nothing counts, digests, verifies, or restores such a member, so it is REFUSED rather than silently ignored — " +
        "this artifact was written or re-packed by something other than this provider.");
    }
  }

  static UstarTarEntry[] UnpackArtifact(byte[] artifact, string storageId, long maxArtifactBytes, long maxUncompressedBytes)
  {
    if (artifact.Length > maxArtifactBytes)
    {
      throw new InvalidDataException(
        $"Project archive \"{storageId}\" is {artifact.Length} bytes, over the maxArtifactBytes " +
        $"cap of {maxArtifactBytes} bytes. It was NOT decompressed.");
    }
    var limits = new UstarTarLimits(maxUncompressedBytes);
    var inflated = UstarTar.GunzipBytes(artifact, limits);
    if (inflated.Length > maxUncompressedBytes)
    {
      throw new InvalidDataException(
        $"Project archive \"{storageId}\" decompresses to {inflated.Length} bytes, over the " +
        $"maxUncompressedBytes cap of {maxUncompressedBytes} bytes.");
    }
    var entries = UstarTar.ParseTar(inflated, limits);
    AssertNoStowawayMembers(entries, storageId);
    return entries;
  }

  public static (ArchiveManifest Manifest, NormalizedArchivePart[] Parts) ValidateArtifact(
    byte[] artifact,
    string storageId,
    long maxArtifactBytes = DefaultMaxArtifactBytes,
    long maxUncompressedBytes = DefaultMaxUncompressedBytes)
  {
    var tarEntries = UnpackArtifact(artifact, storageId, maxArtifactBytes, maxUncompressedBytes);
    var manifest = ManifestFrom(tarEntries, storageId);
    var parts = CollectParts(tarEntries, storageId);

    if (parts.Length != manifest.Parts.Count)
    {
      throw new InvalidDataException(
        $"Project archive \"{storageId}\" is incomplete: its manifest declares " +
        $"{manifest.Parts.Count} part(s), the artifact holds {parts.Length}. Refusing to restore half a project.");
    }
    var restoredBytes = TotalBytes(parts);
    if (restoredBytes != manifest.Parts.Bytes)
    {
      throw new InvalidDataException(
        $"Project archive \"{storageId}\" is truncated or tampered: its manifest declares " +
        $"{manifest.Parts.Bytes} part byte(s), the artifact holds {restoredBytes}.");
    }
    var reconciled = ReconcileParts(parts, manifest, storageId);
    var restoredDigest = PartsDigest(reconciled, HeaderOf(manifest));
    if (restoredDigest != manifest.Parts.Sha256)
    {
      throw new InvalidDataException(
        $"Project archive \"{storageId}\" failed its parts digest check: the manifest declares " +
        $"{manifest.Parts.Sha256}, the unpacked parts digest to {restoredDigest}. Either the " +
        "artifact was re-packed or corrupted, or its manifest RELABELLED a part (kind/meta/bytes) " +
        "or re-wrote its header (projectId/createdAt/metadata) — refusing to trust it either way.");
    }
    return (manifest, reconciled);
  }

  public static ArchiveVerification Unverified(string error) =>
    new(false, false, false, false, false, error);

  public static ArchiveVerification VerifyArtifactBytes(ArtifactVerificationInput input)
  {
    var maxArtifactBytes = input.MaxArtifactBytes ?? DefaultMaxArtifactBytes;
    var maxUncompressedBytes = input.MaxUncompressedBytes ?? DefaultMaxUncompressedBytes;
    bool checksumMatched = false;
    bool manifestParsed = false;
    bool entriesMatched = false;

    try
    {
      var downloadedSha = Sha256Hex(input.Artifact);
      if (downloadedSha != input.Sha256)
      {
        return new(
          true,
          false,
          false,
          false,
          false,
          $"Checksum mismatch reading back \"{input.StorageId}\": uploaded sha256 {input.Sha256}, " +
          $"storage returned {downloadedSha} ({input.Artifact.Length} bytes). The stored artifact is corrupt.");
      }
      checksumMatched = true;

      var tarEntries = UnpackArtifact(input.Artifact, input.StorageId, maxArtifactBytes, maxUncompressedBytes);
      var manifest = ManifestFrom(tarEntries, input.StorageId);
      manifestParsed = true;

      var parts = CollectParts(tarEntries, input.StorageId);
      if (parts.Length != manifest.Parts.Count || parts.Length != input.Parts)
      {
        return new(
          true,
          true,
          true,
          false,
          false,
          $"Part count mismatch in \"{input.StorageId}\": archived {input.Parts}, " +
          $"manifest declares {manifest.Parts.Count}, artifact contains {parts.Length}.");
      }
      entriesMatched = true;

      var actualBytes = TotalBytes(parts);
      if (actualBytes != manifest.Parts.Bytes)
      {
        return new(
          true,
          true,
          true,
          true,
          false,
          $"Part byte total mismatch in \"{input.StorageId}\": manifest declares " +
          $"{manifest.Parts.Bytes} bytes, the unpacked artifact holds {actualBytes}. The artifact does not contain what it claims to.");
      }

      var labelled = ReconcileParts(parts, manifest, input.StorageId);
      var actualDigest = PartsDigest(labelled, HeaderOf(manifest));
      if (actualDigest != manifest.Parts.Sha256)
      {
        return new(
          true,
          true,
          true,
          true,
          false,
          $"Parts digest mismatch in \"{input.StorageId}\": manifest declares " +
          $"{manifest.Parts.Sha256}, the unpacked artifact digests to {actualDigest}. Either the " +
          "parts were re-packed or corrupted, or the manifest RELABELLED one (its kind/meta/bytes) " +
          "— the digest covers the part bytes AND the index the caller routes on, so this artifact " +
          "is NOT the project as archived.");
      }

      return new(true, true, true, true, true);
    }
    catch (Exception error)
    {
      return new(
        true,
        checksumMatched,
        manifestParsed,
        entriesMatched,
        false,
        $"Verification of \"{input.StorageId}\" failed: {error.Message}");
    }
  }
}

public interface IProjectArchiveUploads
{
  bool SupportsGetFile { get; }
  Task<string> UploadAsync(string fieldname, byte[] content, string filename, string mimeType, CancellationToken cancel = default);
  Task<Stream?> GetFileStreamAsync(string storageId, CancellationToken cancel = default);
  Task DeleteFileAsync(string storageId, CancellationToken cancel = default);
}

public sealed class UploadsArchiveAdapter(IUploads uploads) : IProjectArchiveUploads
{
  public bool SupportsGetFile => true;

  public async Task<string> UploadAsync(string fieldname, byte[] content, string filename, string mimeType, CancellationToken cancel = default)
  {
    await using var ms = new MemoryStream(content, writable: false);
    return await uploads.UploadAsync(ms, new UploadInfo(fieldname, filename, mimeType), allowActiveTypes: false, cancel);
  }

  public async Task<Stream?> GetFileStreamAsync(string storageId, CancellationToken cancel = default)
  {
    var ms = new MemoryStream();
    var found = await uploads.GetFileAsync(storageId, ms, cancel);
    if (!found)
    {
      await ms.DisposeAsync();
      return null;
    }
    ms.Position = 0;
    return ms;
  }

  public Task DeleteFileAsync(string storageId, CancellationToken cancel = default) =>
    uploads.DeleteFileAsync(storageId, cancel);
}

public sealed record ProjectArchiveObjectStorageConfig(
  IProjectArchiveUploads? Uploads = null,
  IUploads? UploadsBond = null,
  Bonds? Bonds = null,
  bool VerifyOnArchive = true,
  bool AllowEmpty = false,
  long MaxArtifactBytes = ProjectArchiveArtifact.DefaultMaxArtifactBytes,
  long MaxUncompressedBytes = ProjectArchiveArtifact.DefaultMaxUncompressedBytes,
  TimeProvider? Clock = null,
  ILogSink? Logger = null);

public interface IProjectArchiveProvider
{
  Task<ObjectStorageArchiveResult> Archive(ProjectArchiveInput input, CancellationToken cancel = default);
  Task<ProjectArchiveRestoreResult> Restore(ProjectArchiveRestoreInput input, CancellationToken cancel = default);
  Task<ProjectArchiveStatus?> Status(string storageId, CancellationToken cancel = default);
  Task Remove(string storageId, CancellationToken cancel = default);
}

public sealed class ObjectStorageProjectArchive(ProjectArchiveObjectStorageConfig? config = null) : IProjectArchiveProvider
{
  const string UploadFieldname = "archive";
  const string ArtifactMimeType = "application/gzip";
  static readonly Encoding Utf8 = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false);

  readonly ProjectArchiveObjectStorageConfig cfg = config ?? new();

  IProjectArchiveUploads ResolveUploads()
  {
    if (cfg.Uploads != null) return cfg.Uploads;
    if (cfg.UploadsBond != null) return new UploadsArchiveAdapter(cfg.UploadsBond);
    var bonded = cfg.Bonds?.Get<IUploads>("uploads")
      ?? throw new InvalidOperationException("Upload provider not configured. Call setProvider() first.");
    return new UploadsArchiveAdapter(bonded);
  }

  static async Task<byte[]> ReadStreamBoundedAsync(Stream stream, long maxBytes, string storageId, CancellationToken cancel)
  {
    using var output = new MemoryStream();
    var buffer = new byte[65_536];
    long size = 0;
    int read;
    while ((read = await stream.ReadAsync(buffer, cancel)) > 0)
    {
      if (size + read > maxBytes)
      {
        throw new InvalidDataException(
          $"Project archive \"{storageId}\" exceeds the maxArtifactBytes cap of {maxBytes} bytes: " +
          $"the read was ABORTED after {size} byte(s), when the next chunk of {read} byte(s) " +
          "would have crossed the cap, so the artifact was never fully buffered. Raise maxArtifactBytes if this artifact is legitimately that large.");
      }
      output.Write(buffer, 0, read);
      size += read;
    }
    return output.ToArray();
  }

  async Task<string> UploadArtifactAsync(IProjectArchiveUploads uploads, string projectId, byte[] artifact, CancellationToken cancel)
  {
    string id;
    try
    {
      id = await uploads.UploadAsync(UploadFieldname, artifact, $"{projectId}.tar.gz", ArtifactMimeType, cancel);
    }
    catch (Exception error)
    {
      throw new IOException($"Failed to upload the project archive for \"{projectId}\": {error.Message}", error);
    }
    if (string.IsNullOrEmpty(id))
    {
      throw new InvalidOperationException(
        $"The bonded uploads provider returned no id for the project archive of \"{projectId}\", " +
        "so the artifact cannot be located, verified, restored, or deleted.");
    }
    return id;
  }

  async Task<byte[]?> DownloadArtifactAsync(IProjectArchiveUploads uploads, string storageId, CancellationToken cancel)
  {
    if (!uploads.SupportsGetFile)
    {
      throw new NotSupportedException(
        $"The bonded uploads provider does not implement getFile(), so project archive \"{storageId}\" " +
        "cannot be read back. Bond an uploads provider that supports reads " +
        "(e.g. @molecule/api-uploads-s3 or @molecule/api-uploads-filesystem).");
    }
    await using var stream = await uploads.GetFileStreamAsync(storageId, cancel);
    if (stream == null) return null;
    return await ReadStreamBoundedAsync(stream, cfg.MaxArtifactBytes, storageId, cancel);
  }

  async Task<ArchiveOrphanCleanup> DeleteOrphanArtifactAsync(
    IProjectArchiveUploads uploads,
    string storageId,
    string projectId,
    CancellationToken cancel)
  {
    try
    {
      await uploads.DeleteFileAsync(storageId, cancel);
      cfg.Logger?.Write(
        Severity.Debug,
        "project-archive: deleted the unverified archive artifact rather than leaving it orphaned",
        new { projectId, storageId });
      return new(true, true);
    }
    catch (Exception error)
    {
      cfg.Logger?.Write(
        Severity.Warn,
        "project-archive: could not delete the unverified archive artifact — it is now an orphan in the bucket and must be removed by its storage id",
        new { projectId, storageId, error = error.Message });
      return new(true, false, error.Message);
    }
  }

  NormalizedArchivePart[] NormalizeParts(ProjectArchiveInput input)
  {
    var sortedInput = ProjectArchiveArtifact.SortByPath(input.Parts, p => p.Path);
    int minParts = input.MinParts ?? (cfg.AllowEmpty ? 0 : 1);

    if (minParts < 0)
    {
      throw new ArgumentException(
        $"Refusing to archive project \"{input.ProjectId}\": minParts must be a non-negative integer, received {input.MinParts}.");
    }
    if (minParts == 0 && !cfg.AllowEmpty)
    {
      throw new ArgumentException(
        $"Refusing to archive project \"{input.ProjectId}\": minParts: 0 asks for an archive of nothing, which requires createProjectArchiveProvider({{ allowEmpty: true }}).");
    }
    if (sortedInput.Length == 0 && !cfg.AllowEmpty)
    {
      throw new ArgumentException(
        $"Refusing to archive project \"{input.ProjectId}\": the part set is EMPTY. An empty " +
        "archive round-trips and verifies perfectly while proving nothing, so a workspace " +
        "walk that silently returned [] would look like a good backup. Fix the walk, or " +
        "configure the provider with allowEmpty: true if an empty project is expected.");
    }
    if (sortedInput.Length < minParts)
    {
      throw new ArgumentException(
        $"Refusing to archive project \"{input.ProjectId}\": the part set holds {sortedInput.Length} " +
        $"part(s), fewer than the required minimum of {minParts}. A partial workspace walk is not an archive.");
    }

    List<NormalizedArchivePart> normalized = [];
    Dictionary<string, string> seen = new(StringComparer.Ordinal);
    foreach (var part in sortedInput)
    {
      try { UstarTar.AssertSafePartPath(part.Path); }
      catch (Exception error)
      {
        throw new ArgumentException(
          $"Refusing to archive project \"{input.ProjectId}\": unsafe part path — {error.Message}",
          error);
      }
      var key = UstarTar.PathCollisionKey(part.Path);
      if (seen.TryGetValue(key, out var collision))
      {
        throw new ArgumentException(
          $"Refusing to archive project \"{input.ProjectId}\": part paths \"{collision}\" and \"{part.Path}\" " +
          "collide — they normalise to the same file and one would overwrite the other on restore.");
      }
      seen[key] = part.Path;
      normalized.Add(new(
        part.Path,
        part.Content,
        ProjectArchiveArtifact.NormalizeMode(part.Mode),
        part.Kind,
        part.Meta != null ? new Dictionary<string, string>(part.Meta, StringComparer.Ordinal) : null));
    }

    if (input.RequiredPaths is { Count: > 0 })
    {
      var present = normalized.Select(p => p.Path).ToHashSet(StringComparer.Ordinal);
      var missing = input.RequiredPaths.Where(p => !present.Contains(p)).ToArray();
      if (missing.Length > 0)
      {
        throw new ArgumentException(
          $"Refusing to archive project \"{input.ProjectId}\": required path(s) missing from the part set: " +
          $"{string.Join(", ", missing)}. A project without them is not restorable.");
      }
    }

    long partBytes = ProjectArchiveArtifact.TotalBytes(normalized);
    if (partBytes > cfg.MaxUncompressedBytes)
    {
      throw new ArgumentException(
        $"Refusing to archive project \"{input.ProjectId}\": {partBytes} bytes of parts exceed " +
        $"the maxUncompressedBytes cap of {cfg.MaxUncompressedBytes} bytes. Archive fewer parts " +
        "(git already knows which files are disposable) or raise the cap.");
    }

    return normalized.ToArray();
  }

  public async Task<ObjectStorageArchiveResult> Archive(ProjectArchiveInput input, CancellationToken cancel = default)
  {
    var uploads = ResolveUploads();
    var parts = NormalizeParts(input);

    var now = (cfg.Clock ?? TimeProvider.System).GetUtcNow().UtcDateTime
      .ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);
    var header = new DigestedManifestHeader(
      ProjectArchiveArtifact.ArchiveFormatVersion,
      input.ProjectId,
      now,
      parts.Length,
      ProjectArchiveArtifact.TotalBytes(parts),
      input.Metadata != null ? new Dictionary<string, string>(input.Metadata, StringComparer.Ordinal) : null);

    var manifest = new ArchiveManifest(
      header.FormatVersion,
      header.ProjectId,
      header.CreatedAt,
      new ArchiveManifestPartsSummary(header.Count, header.Bytes, ProjectArchiveArtifact.PartsDigest(parts, header)),
      ProjectArchiveArtifact.EntriesIndexOf(parts),
      header.Metadata);

    List<UstarTarEntry> tarEntries =
    [
      new(ProjectArchiveArtifact.ManifestEntry, Utf8.GetBytes(JsonSerializer.Serialize(manifest, ProjectArchiveArtifact.ManifestJson)))
    ];
    foreach (var part in parts)
      tarEntries.Add(new($"{ProjectArchiveArtifact.PartPrefix}{part.Path}", part.Content, part.Mode));

    var artifact = UstarTar.GzipBytes(UstarTar.CreateTar(tarEntries));
    if (artifact.Length > cfg.MaxArtifactBytes)
    {
      throw new InvalidOperationException(
        $"Refusing to upload the project archive for \"{input.ProjectId}\": the artifact is " +
        $"{artifact.Length} bytes, over the maxArtifactBytes cap of {cfg.MaxArtifactBytes} bytes.");
    }
    var artifactSha = ProjectArchiveArtifact.Sha256Hex(artifact);
    var storageId = await UploadArtifactAsync(uploads, input.ProjectId, artifact, cancel);

    bool verificationAttempted = cfg.VerifyOnArchive && uploads.SupportsGetFile;
    ArchiveVerification verification;
    if (!cfg.VerifyOnArchive)
    {
      verification = ProjectArchiveArtifact.Unverified(
        "Verification was skipped (verifyOnArchive: false), so this archive is NOT verified. " +
        "Do not release the live project on this result.");
    }
    else if (!uploads.SupportsGetFile)
    {
      verification = ProjectArchiveArtifact.Unverified(
        $"The bonded uploads provider does not implement getFile(), so the archive at \"{storageId}\" " +
        "could not be read back and CANNOT be considered verified.");
    }
    else
    {
      try
      {
        await using var stream = await uploads.GetFileStreamAsync(storageId, cancel);
        if (stream == null)
        {
          verification = ProjectArchiveArtifact.Unverified(
            $"Storage returned no object at \"{storageId}\" immediately after the upload — the archive is missing.");
        }
        else
        {
          var downloaded = await ReadStreamBoundedAsync(stream, cfg.MaxArtifactBytes, storageId, cancel);
          verification = ProjectArchiveArtifact.VerifyArtifactBytes(new ArtifactVerificationInput(
            downloaded,
            artifactSha,
            parts.Length,
            storageId,
            cfg.MaxArtifactBytes,
            cfg.MaxUncompressedBytes));
        }
      }
      catch (Exception error)
      {
        verification = ProjectArchiveArtifact.Unverified($"Verification of \"{storageId}\" failed: {error.Message}");
      }
    }

    bool verified = verification.Downloaded &&
                    verification.ChecksumMatched &&
                    verification.ManifestParsed &&
                    verification.EntriesMatched &&
                    verification.DigestMatched;

    var orphanCleanup = verified || !verificationAttempted
      ? new ArchiveOrphanCleanup(false, false)
      : await DeleteOrphanArtifactAsync(uploads, storageId, input.ProjectId, cancel);

    return new ObjectStorageArchiveResult(
      input.ProjectId,
      storageId,
      manifest,
      artifact.Length,
      verified,
      verification,
      orphanCleanup);
  }

  public async Task<ProjectArchiveRestoreResult> Restore(ProjectArchiveRestoreInput input, CancellationToken cancel = default)
  {
    var uploads = ResolveUploads();
    if (string.IsNullOrEmpty(input.StorageId))
    {
      throw new ArgumentException(
        $"restore() requires the storageId that archive() minted and returned (project \"{input.ProjectId}\"). " +
        "There is no id to derive from a project id — persist the one archive() gave you.");
    }
    var artifact = await DownloadArtifactAsync(uploads, input.StorageId, cancel)
      ?? throw new FileNotFoundException($"No project archive found at \"{input.StorageId}\" (restoring into project \"{input.ProjectId}\").");
    var (manifest, reconciled) = ProjectArchiveArtifact.ValidateArtifact(
      artifact,
      input.StorageId,
      cfg.MaxArtifactBytes,
      cfg.MaxUncompressedBytes);
    var parts = reconciled.Select(p => new ProjectArchivePart(p.Path, p.Content, p.Mode, p.Kind, p.Meta)).ToArray();
    return new(input.ProjectId, manifest, parts);
  }

  public async Task<ProjectArchiveStatus?> Status(string storageId, CancellationToken cancel = default)
  {
    var uploads = ResolveUploads();
    var artifact = await DownloadArtifactAsync(uploads, storageId, cancel);
    if (artifact == null) return null;
    var (manifest, _) = ProjectArchiveArtifact.ValidateArtifact(
      artifact,
      storageId,
      cfg.MaxArtifactBytes,
      cfg.MaxUncompressedBytes);
    return new(manifest.ProjectId, storageId, manifest.CreatedAt, artifact.Length, manifest);
  }

  public async Task Remove(string storageId, CancellationToken cancel = default)
  {
    if (string.IsNullOrEmpty(storageId))
    {
      throw new ArgumentException(
        "remove() requires the storageId that archive() minted and returned. Refusing to call deleteFile() with an empty id.");
    }
    await ResolveUploads().DeleteFileAsync(storageId, cancel);
  }
}
