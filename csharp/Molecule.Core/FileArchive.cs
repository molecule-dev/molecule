using System.Diagnostics;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Core;

public sealed record ArchivePart(string Path, byte[] Content, string Kind, JsonObject Meta);
public sealed record ArchiveRecord(string Kind, string Id, string? Part);
public sealed record DatabaseSnapshot(ArchivePart[] Parts, ArchiveRecord[] Records);
public interface IDatabaseArchive : IExternalState
{
  Task<DatabaseSnapshot> Capture(string projectId, CancellationToken cancel = default);
  Task Restore(string projectId, DatabaseSnapshot snapshot, CancellationToken cancel = default);
}

public sealed class FileDatabaseArchive : IDatabaseArchive
{
  public string Kind { get; }
  readonly Func<string, Task<string[]>> resolve;
  readonly string sqlite;
  public FileDatabaseArchive(string kind, Func<string, Task<string[]>> databasePaths, string sqliteExecutable = "sqlite3")
  {
    if (kind is not ("duckdb" or "sqlite")) throw new ArgumentException("Expected duckdb or sqlite.");
    Kind = kind; resolve = databasePaths; sqlite = sqliteExecutable;
  }
  async Task<string[]> Paths(string projectId)
  {
    var paths = await resolve(projectId);
    if (paths == null || paths.Any(string.IsNullOrEmpty)) throw new InvalidOperationException($"databasePaths({JsonSerializer.Serialize(projectId)}) must return an array of file paths; it returned [object {(paths == null ? "Null" : "Array")}]. Refusing to read that as \"this project owns no database\" — the caller destroys the project on a successful capture.");
    return paths.ToArray();
  }
  internal static string Encode(string path) => Uri.EscapeDataString(path).Replace("%21", "!").Replace("%27", "'").Replace("%28", "(").Replace("%29", ")").Replace("%2A", "*");
  string PartPath(string source) => "database/" + Kind + "/" + Encode(source) + (Kind == "sqlite" ? ".sql" : "");
  async Task<byte[]> Sqlite(string path, byte[]? input, CancellationToken cancel)
  {
    var start = new ProcessStartInfo(sqlite) { UseShellExecute = false, RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true };
    start.ArgumentList.Add("-safe"); start.ArgumentList.Add("-bail"); start.ArgumentList.Add("--"); start.ArgumentList.Add(path);
    if (input == null) start.ArgumentList.Add(".dump");
    using var child = Process.Start(start) ?? throw new InvalidOperationException("sqlite3 failed to start.");
    using var registration = cancel.Register(() => { try { child.Kill(); } catch (InvalidOperationException) { } });
    using MemoryStream buffer = new();
    var output = child.StandardOutput.BaseStream.CopyToAsync(buffer, cancel);
    var error = child.StandardError.ReadToEndAsync(cancel);
    try { if (input != null) await child.StandardInput.BaseStream.WriteAsync(input, cancel); }
    finally { child.StandardInput.Close(); }
    await Task.WhenAll(output, child.WaitForExitAsync(cancel), error);
    if (child.ExitCode != 0) throw new IOException($"sqlite3 exited with {child.ExitCode}: {await error}");
    return buffer.ToArray();
  }
  public async Task<DatabaseSnapshot> Capture(string projectId, CancellationToken cancel = default)
  {
    var paths = await Paths(projectId);
    foreach (var source in paths) if (!File.Exists(source)) throw new FileNotFoundException($"databasePaths named {source} for project {projectId}, but there is no file there. Refusing to treat a missing configured database as an absent one.");
    List<ArchivePart> parts = [];
    List<ArchiveRecord> records = [];
    void Add(string source, byte[] data)
    {
      string part = PartPath(source);
      parts.Add(new(part, data, "database", new() { ["engine"] = Kind, ["source"] = source }));
      records.Add(new(Kind, source, part));
    }
    foreach (string path in paths)
    {
      Add(path, Kind == "sqlite" ? await Sqlite(path, null, cancel) : await File.ReadAllBytesAsync(path, cancel));
      if (Kind == "duckdb" && File.Exists(path + ".wal")) Add(path + ".wal", await File.ReadAllBytesAsync(path + ".wal", cancel));
    }
    return new(parts.ToArray(), records.ToArray());
  }
  public async Task Restore(string projectId, DatabaseSnapshot snapshot, CancellationToken cancel = default)
  {
    var paths = await Paths(projectId);
    var allowed = paths.ToHashSet(StringComparer.Ordinal);
    if (Kind == "duckdb") allowed.UnionWith(paths.Select(path => path + ".wal"));
    var parts = snapshot.Parts.ToDictionary(p => p.Path, StringComparer.Ordinal);
    foreach (var record in snapshot.Records)
    {
      if (string.IsNullOrEmpty(record.Part)) throw new InvalidDataException($"the archive records database {record.Id} with no {(Kind == "duckdb" ? "copy" : "dump")} to restore from");
      if (!allowed.Contains(record.Id)) throw new InvalidDataException($"the archive holds the database {record.Id}, but databasePaths({JsonSerializer.Serialize(projectId)}) does not name it. Refusing to report the project restored while one of its databases has nowhere to go.");
      if (record.Kind != Kind || record.Part != PartPath(record.Id) || !parts.ContainsKey(record.Part)) throw new InvalidDataException("Archive record does not match the database part.");
      if (new FileInfo(record.Id).LinkTarget != null) throw new IOException("Cannot restore to a symbolic link.");
    }
    foreach (var record in snapshot.Records)
    {
      byte[] bytes = parts[record.Part!].Content;
      if (Kind == "sqlite") await Sqlite(record.Id, bytes, cancel);
      else
      {
        Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(record.Id))!);
        await File.WriteAllBytesAsync(record.Id, bytes, cancel);
      }
    }
  }
}
