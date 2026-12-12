using System.Diagnostics;
using System.Text.Json;

namespace Molecule.Core;

public sealed class ServerArchive : IDatabaseArchive
{
  public string Kind { get; }
  readonly Func<string, Task<string[]>> resolve;
  bool Pg => Kind == "postgresql";
  public ServerArchive(string kind, Func<string, Task<string[]>> databaseUrls)
  {
    if (kind is not ("postgresql" or "mysql")) throw new ArgumentException("Expected postgresql or mysql.");
    Kind = kind; resolve = databaseUrls;
  }
  public sealed record Connection(string Database, string[] Args, Dictionary<string, string> Env)
  {
    public override string ToString() => "Database archive connection [redacted]";
  }
  public Connection ParseConnection(string url)
  {
    var vendor = Pg ? "PostgreSQL" : "MySQL";
    if (!Uri.TryCreate(url, UriKind.Absolute, out var uri)) throw new ArgumentException($"a {vendor} connection URL could not be parsed");
    var database = Uri.UnescapeDataString(uri.AbsolutePath.TrimStart('/'));
    if (database == "") throw new ArgumentException($"a {vendor} connection URL names no database");
    if (database.Contains('=') || database.Contains("://", StringComparison.Ordinal)) throw new ArgumentException("Expected a database name, not a connection string.");
    var auth = uri.UserInfo.Split(':', 2).Select(Uri.UnescapeDataString).ToArray();
    Dictionary<string, string> env = [];
    List<string> args = [];
    void Add(string name, string? value)
    {
      if (string.IsNullOrEmpty(value)) return;
      if (Pg) env["PG" + name.ToUpperInvariant()] = value;
      else args.Add("--" + name + "=" + value);
    }
    if (Pg) env["PGDATABASE"] = database;
    Add("host", Uri.UnescapeDataString(uri.Host)); if (uri.Port >= 0) Add("port", uri.Port.ToString(System.Globalization.CultureInfo.InvariantCulture)); Add("user", auth[0]);
    if (auth.Length == 2 && auth[1] != "") env[Pg ? "PGPASSWORD" : "MYSQL_PWD"] = auth[1];
    return new(database, args.ToArray(), env);
  }
  async Task<Connection[]> Connections(string projectId)
  {
    var urls = await resolve(projectId);
    if (urls == null || urls.Any(string.IsNullOrEmpty)) throw new InvalidOperationException($"databaseUrls({JsonSerializer.Serialize(projectId)}) must return an array of connection URLs; it returned [object {(urls == null ? "Null" : "Array")}]. Refusing to read that as \"this project owns no database\" — the caller destroys the project on a successful capture.");
    return urls.Select(ParseConnection).ToArray();
  }
  string Part(string db) => "database/" + Kind + "/" + FileDatabaseArchive.Encode(db) + (Pg ? ".dump" : ".sql");
  async Task<byte[]> Execute(Connection connection, byte[]? input, CancellationToken cancel)
  {
    var name = connection.Database; bool dump = input == null;
    string command = Pg ? dump ? "pg_dump" : "pg_restore" : dump ? "mysqldump" : "mysql";
    string[] args = (Pg, dump) switch
    {
      (true, true) => ["--format=custom", "--no-owner", "--no-privileges", "--", name],
      (true, false) => ["--clean", "--if-exists", "--no-owner", "--no-privileges", "--dbname", name],
      (false, true) => [.. connection.Args, "--single-transaction", "--routines", "--triggers", "--events", "--no-tablespaces", "--", name],
      _ => [.. connection.Args, "--binary-mode", "--", name]
    };
    var start = new ProcessStartInfo(command) { UseShellExecute = false, RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true };
    foreach (var arg in args) start.ArgumentList.Add(arg);
    foreach (var (key, value) in connection.Env) start.Environment[key] = value;
    using var child = Process.Start(start) ?? throw new IOException($"could not run {command}");
    using var cancelChild = cancel.Register(() => { try { child.Kill(); } catch (InvalidOperationException) { } });
    using MemoryStream buffer = new();
    var output = child.StandardOutput.BaseStream.CopyToAsync(buffer, cancel);
    var error = child.StandardError.ReadToEndAsync(cancel);
    try { if (input != null) await child.StandardInput.BaseStream.WriteAsync(input, cancel); }
    finally { child.StandardInput.Close(); }
    await Task.WhenAll(output, child.WaitForExitAsync(cancel), error);
    if (child.ExitCode != 0)
    {
      string text = (await error).Trim();
      if (connection.Env.TryGetValue(Pg ? "PGPASSWORD" : "MYSQL_PWD", out var secret)) text = text.Replace(secret, "[redacted]", StringComparison.Ordinal);
      throw new IOException($"{command} exited {child.ExitCode}: {(text == "" ? "no output" : text)}");
    }
    if (dump && buffer.Length == 0) throw new IOException($"{command} produced 0 bytes — refusing to archive an empty dump.");
    return buffer.ToArray();
  }
  public async Task<DatabaseSnapshot> Capture(string projectId, CancellationToken cancel = default)
  {
    List<ArchivePart> parts = [];
    List<ArchiveRecord> records = [];
    foreach (var connection in await Connections(projectId))
    {
      string database = connection.Database;
      string path = Part(database);
      var content = await Execute(connection, null, cancel);
      parts.Add(new(path, content, "database", new() { ["engine"] = Kind, ["database"] = database }));
      records.Add(new(Kind, database, path));
    }
    return new(parts.ToArray(), records.ToArray());
  }
  public async Task Restore(string projectId, DatabaseSnapshot snapshot, CancellationToken cancel = default)
  {
    var databases = (await Connections(projectId)).ToDictionary(c => c.Database, StringComparer.Ordinal);
    var parts = snapshot.Parts.ToDictionary(p => p.Path, StringComparer.Ordinal);
    foreach (var record in snapshot.Records)
    {
      if (string.IsNullOrEmpty(record.Part)) throw new InvalidDataException($"the archive records database {record.Id} with no dump to restore from");
      if (!databases.ContainsKey(record.Id)) throw new InvalidDataException($"the archive holds database {record.Id}, but databaseUrls({JsonSerializer.Serialize(projectId)}) does not name it. Refusing to report the project restored while one of its databases has nowhere to go.");
      if (record.Kind != Kind || record.Part != Part(record.Id) || !parts.TryGetValue(record.Part, out var part) || part.Content.Length == 0) throw new InvalidDataException("Archive record does not match the database part.");
    }
    foreach (var record in snapshot.Records) await Execute(databases[record.Id], parts[record.Part!].Content, cancel);
  }
}
