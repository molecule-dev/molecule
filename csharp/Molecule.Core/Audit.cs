using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Molecule.Core.Delegates;

namespace Molecule.Core;

public abstract class AuditProvider(TimeProvider? time = null) : IAuditProvider
{
  protected static readonly JsonSerializerOptions Compact = new() { Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping };
  static readonly JsonSerializerOptions Pretty = new(Compact) { WriteIndented = true, NewLine = "\n" };
  static readonly string[] Fields = ["id", "actor", "action", "resource", "resourceId", "details", "ip", "userAgent", "timestamp"];
  protected static string Iso(DateTimeOffset t) => t.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", System.Globalization.CultureInfo.InvariantCulture);
  public Task Log(JsonElement entry)
  {
    var record = new JsonObject { ["id"] = Guid.NewGuid().ToString() };
    foreach (var key in Fields[1..^1]) if (entry.TryGetProperty(key, out var v)) record[key] = JsonNode.Parse(v.GetRawText());
    record["timestamp"] = Iso((time ?? TimeProvider.System).GetUtcNow());
    return Write(record);
  }
  protected abstract Task Write(JsonObject record);
  protected abstract Task<(JsonArray Data, long Total)> Read(JsonObject query, int? limit, int offset);
  protected static IEnumerable<(string Field, string Op, string Value)> Filters(JsonObject q)
  {
    foreach (var key in Fields[1..5]) if (q[key]?.ToString() is { Length: > 0 } s) yield return (key, "=", s);
    foreach (var (key, op) in new[] { ("startDate", ">="), ("endDate", "<=") }) if (q[key] is { } d) yield return ("timestamp", op, Iso(d.Deserialize<DateTimeOffset>()));
  }
  public async Task<JsonElement> Query(JsonElement options)
  {
    var q = options.Deserialize<JsonObject>()!;
    int page = q["page"]?.GetValue<int>() ?? 1, perPage = q["perPage"]?.GetValue<int>() ?? 20;
    var (data, total) = await Read(q, perPage, checked((page - 1) * perPage));
    return JsonSerializer.SerializeToElement(new { data, total, page, perPage, totalPages = Math.Ceiling((double)total / perPage) });
  }
  static string Escape(string value) => value.IndexOfAny([',', '"', '\r', '\n']) < 0 ? value : "\"" + value.Replace("\"", "\"\"") + "\"";
  public async Task<byte[]> Export(JsonElement options, JsonElement format)
  {
    var (data, _) = await Read(options.Deserialize<JsonObject>()!, null, 0);
    if (format.GetString() == "json") return Encoding.UTF8.GetBytes(data.ToJsonString(Pretty));
    var lines = new List<string> { string.Join(',', Fields) };
    foreach (var row in data) lines.Add(string.Join(',', Fields.Select(key => Escape((key == "details" ? row![key]?.ToJsonString(Compact) : row![key]?.ToString()) ?? ""))));
    return Encoding.UTF8.GetBytes(string.Join('\n', lines));
  }
}

public sealed class DatabaseAudit(IDataStore store, string table = "audit_log", TimeProvider? time = null) : AuditProvider(time)
{
  protected override async Task Write(JsonObject r)
  {
    await store.Create(table, new JsonObject
    {
      ["id"] = r["id"]!.ToString(),
      ["actor"] = r["actor"]!.ToString(),
      ["action"] = r["action"]!.ToString(),
      ["resource"] = r["resource"]!.ToString(),
      ["resource_id"] = r["resourceId"]?.ToString(),
      ["details"] = r["details"]?.ToJsonString(Compact),
      ["ip"] = r["ip"]?.ToString(),
      ["user_agent"] = r["userAgent"]?.ToString(),
      ["timestamp"] = r["timestamp"]!.ToString()
    });
  }
  protected override async Task<(JsonArray, long)> Read(JsonObject q, int? limit, int offset)
  {
    var where = JsonSerializer.SerializeToElement(Filters(q).Select(f => new { field = f.Field == "resourceId" ? "resource_id" : f.Field, @operator = f.Op, value = f.Value }));
    var opts = new JsonObject { ["where"] = JsonNode.Parse(where.GetRawText()), ["orderBy"] = JsonSerializer.SerializeToNode(new[] { new { field = "timestamp", direction = "desc" }, new { field = "id", direction = "desc" } }) };
    if (limit != null) { opts["limit"] = limit; opts["offset"] = offset; }
    var rows = await store.FindMany(table, JsonSerializer.SerializeToElement(opts));
    JsonArray data = [];
    foreach (var item in rows)
    {
      var row = item!;
      var r = new JsonObject { ["id"] = row["id"]!.ToString(), ["actor"] = row["actor"]!.ToString(), ["action"] = row["action"]!.ToString(), ["resource"] = row["resource"]!.ToString(), ["timestamp"] = Iso(row["timestamp"]!.Deserialize<DateTimeOffset>()) };
      if (row["resource_id"] is { } id) r["resourceId"] = id.ToString();
      if (row["details"] is { } details) r["details"] = JsonNode.Parse(details.ToString());
      if (row["ip"] is { } ip) r["ip"] = ip.ToString();
      if (row["user_agent"] is { } ua) r["userAgent"] = ua.ToString();
      data.Add(r);
    }
    return (data, limit == null ? data.Count : await store.Count(table, where));
  }
}

public sealed class FileAudit : AuditProvider
{
  readonly string directory, prefix;
  readonly long maxFileSize;
  readonly SemaphoreSlim writes = new(1, 1);
  string? currentDate, currentPath;
  public FileAudit(string directory = "./audit-logs", long maxFileSize = 10485760, string filePrefix = "audit", TimeProvider? time = null) : base(time)
  {
    if (!Regex.IsMatch(filePrefix, @"\A[a-zA-Z0-9][a-zA-Z0-9._-]*\z")) throw new ArgumentException("Audit file prefix must be a name without path separators.");
    if (maxFileSize is < 1 or > 9007199254740991) throw new ArgumentException("Audit log rotation size must be positive.");
    this.directory = directory; prefix = filePrefix; this.maxFileSize = maxFileSize;
  }

  // Reject symlinks at open time, including replacements made after listing.
  [DllImport("libc", EntryPoint = "open", SetLastError = true)]
  static extern int OpenUnix([MarshalAs(UnmanagedType.LPUTF8Str)] string path, int flags, int mode);
  static FileStream Open(string path, bool write)
  {
    var access = write ? FileAccess.Write : FileAccess.Read;
    if (OperatingSystem.IsLinux() || OperatingSystem.IsMacOS())
    {
      var mac = OperatingSystem.IsMacOS();
      int noFollow = mac ? 0x100 : 0x20000, createAppend = mac ? 0x209 : 0x441;
      int fd = OpenUnix(path, noFollow | (mac ? 0x1000000 : 0x80000) | (write ? createAppend : 0), 384);
      if (fd < 0) throw new IOException(Marshal.GetLastPInvokeErrorMessage());
      return new FileStream(new SafeFileHandle(fd, true), access);
    }
    if (new FileInfo(path).LinkTarget != null) throw new IOException("Audit files cannot be symbolic links.");
    return new FileStream(path, write ? FileMode.Append : FileMode.Open, access, FileShare.ReadWrite);
  }
  protected override async Task Write(JsonObject record)
  {
    var date = record["timestamp"]!.ToString()[..10];
    var bytes = Encoding.UTF8.GetBytes(record.ToJsonString(Compact) + "\n");
    await writes.WaitAsync();
    try
    {
      var path = currentDate == date ? currentPath! : Path.Combine(directory, $"{prefix}-{date}.ndjson");
      var info = new FileInfo(path);
      if (info.LinkTarget != null) throw new IOException("Audit files cannot be symbolic links.");
      if (info.Exists && info.Length > 0 && info.Length + bytes.Length > maxFileSize)
        path = Path.Combine(directory, $"{prefix}-{date}-{DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()}{System.Diagnostics.Stopwatch.GetTimestamp()}.ndjson");
      await using (var stream = Open(path, true)) await stream.WriteAsync(bytes);
      currentDate = date; currentPath = path;
    }
    finally { writes.Release(); }
  }
  protected override async Task<(JsonArray, long)> Read(JsonObject q, int? limit, int offset)
  {
    var filters = Filters(q).ToList();
    var records = new List<JsonObject>();
    string[] paths;
    try { paths = Directory.GetFiles(directory, prefix + "*.ndjson"); }
    catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return (new JsonArray(), 0); }
    foreach (var path in paths)
    {
      try
      {
        if (File.GetAttributes(path).HasFlag(FileAttributes.ReparsePoint)) continue;
        using var reader = new StreamReader(Open(path, false));
        while (await reader.ReadLineAsync() is { } line)
        {
          try
          {
            if (JsonNode.Parse(line) is not JsonObject record || new[] { "id", "actor", "action", "resource", "timestamp" }.Any(k => record[k]?.GetValueKind() != JsonValueKind.String)) continue;
            if (!DateTimeOffset.TryParse(record["timestamp"]!.ToString(), out var stamp)) continue;
            record["timestamp"] = Iso(stamp);
            if (filters.All(f => f.Op switch
            {
              ">=" => string.CompareOrdinal(record[f.Field]?.ToString(), f.Value) >= 0,
              "<=" => string.CompareOrdinal(record[f.Field]?.ToString(), f.Value) <= 0,
              _ => record[f.Field]?.ToString() == f.Value
            })) records.Add(record);
          }
          catch (JsonException) { }
        }
      }
      catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
    }
    var sorted = records.OrderByDescending(r => r["timestamp"]!.ToString(), StringComparer.Ordinal).ThenByDescending(r => r["id"]!.ToString(), StringComparer.Ordinal);
    return (new JsonArray(sorted.Skip(offset).Take(limit ?? int.MaxValue).ToArray()), records.Count);
  }
}
