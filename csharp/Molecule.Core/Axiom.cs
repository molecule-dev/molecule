using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Core;

public sealed record AxiomOptions(string Token, string Dataset, string? EdgeUrl = null, string? OrgId = null, int FlushIntervalMs = 2000, int MaxBatchEvents = 500, int MaxBatchBytes = 1000000, int MaxQueueEvents = 10000, int MaxQueueBytes = 32000000, int MaxRetries = 4, int RetryBaseMs = 500, int TimeoutMs = 10000, JsonObject? Stamp = null, string? Service = null, string? Env = null, string? Region = null, string? Version = null)
{
  public override string ToString() => "Axiom options [redacted]";
}

public sealed class AxiomIngester : IAsyncDisposable
{
  readonly AxiomOptions options;
  readonly HttpClient http;
  readonly TimeProvider clock;
  readonly Action<string, JsonObject>? warn;
  readonly Func<JsonObject, JsonObject?>? beforeSend;
  readonly Queue<(string Line, int Size)> queue = new();
  readonly Dictionary<string, long> warnings = [];
  readonly CancellationTokenSource stop = new();
  readonly Lock gate = new();
  readonly JsonObject stamp;
  readonly string url;
  long queued, sent, dropped, bytes;
  int inFlight;
  bool closed;
  ITimer? timer;
  Task? flushing;
  public bool Enabled => options.Token.Length > 0 && options.Dataset.Length > 0;
  public string? Dataset => options.Dataset.Length == 0 ? null : options.Dataset;
  internal static readonly JsonSerializerOptions Compact = new() { Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping };
  public AxiomIngester(HttpClient client, AxiomOptions config, TimeProvider? time = null, Action<string, JsonObject>? warnings = null, Func<JsonObject, JsonObject?>? filter = null)
  {
    http = client; clock = time ?? TimeProvider.System; warn = warnings; beforeSend = filter;
    int batch = Math.Max(1024, config.MaxBatchBytes);
    options = config with { Token = config.Token.Trim(), Dataset = config.Dataset.Trim(), OrgId = config.OrgId?.Trim(), MaxBatchEvents = Math.Clamp(config.MaxBatchEvents, 1, 10000), MaxBatchBytes = batch, MaxQueueEvents = Math.Max(1, config.MaxQueueEvents), MaxQueueBytes = Math.Max(batch, config.MaxQueueBytes), MaxRetries = Math.Max(0, config.MaxRetries), RetryBaseMs = Math.Max(1, config.RetryBaseMs), TimeoutMs = Math.Max(100, config.TimeoutMs), FlushIntervalMs = Math.Max(50, config.FlushIntervalMs) };
    url = IngestUrl(options.Dataset, options.EdgeUrl);
    stamp = new JsonObject { ["service"] = config.Service, ["env"] = config.Env, ["region"] = config.Region, ["version"] = config.Version };
    foreach (var field in config.Stamp ?? []) stamp[field.Key] = field.Value?.DeepClone();
    foreach (var key in stamp.Where(f => f.Value == null || f.Value.ToString() == "").Select(f => f.Key).ToArray()) stamp.Remove(key);
  }
  public static string IngestUrl(string dataset, string? edgeUrl = null)
  {
    string name = Uri.EscapeDataString(dataset);
    return edgeUrl?.Trim().TrimEnd('/') is { Length: > 0 } edge ? edge + "/v1/ingest/" + name : "https://api.axiom.co/v1/datasets/" + name + "/ingest";
  }
  public static double? RetryAfterMs(string? header, DateTimeOffset now)
  {
    if (string.IsNullOrWhiteSpace(header)) return null;
    string s = header.Trim();
    double ms;
    if (Regex.IsMatch(s, @"^[0-9]+(\.[0-9]+)?$")) ms = double.Parse(s, CultureInfo.InvariantCulture) * 1000;
    else if (DateTimeOffset.TryParse(s, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var stamp)) ms = (stamp - now).TotalMilliseconds;
    else return null;
    return double.IsFinite(ms) ? Math.Clamp(ms, 0, 60000) : null;
  }
  public JsonObject Stats() { lock (gate) return new JsonObject { ["queued"] = queued, ["sent"] = sent, ["dropped"] = dropped, ["pending"] = queue.Count }; }
  void Warn(string kind, string message, JsonObject? detail = null)
  {
    lock (gate)
    {
      long now = clock.GetUtcNow().ToUnixTimeMilliseconds();
      if (warnings.TryGetValue(kind, out var last) && now - last < 60000) return;
      warnings[kind] = now;
    }
    detail ??= new(); detail["dataset"] = options.Dataset;
    try { if (warn != null) warn("Axiom ingest: " + message, detail); else Console.Error.WriteLine("Axiom ingest: " + message); } catch (Exception) { }
  }
  internal static string Iso(DateTimeOffset at) => at.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);
  internal static JsonNode? ConvertValue(object? value)
  {
    HashSet<object> seen = new(ReferenceEqualityComparer.Instance);
    JsonNode? Convert(object? v, int depth)
    {
      if (depth > 128) throw new JsonException();
      if (v is null) return null;
      if (v is System.Numerics.BigInteger big) return big.ToString(CultureInfo.InvariantCulture);
      if (v is Exception error)
      {
        JsonObject info = new() { ["name"] = error.GetType().Name, ["message"] = error.Message };
        if (error.StackTrace != null) info["stack"] = error.StackTrace;
        if (error.InnerException != null) info["cause"] = Convert(error.InnerException, depth + 1);
        return info;
      }
      if (v is string || v.GetType().IsValueType) return JsonSerializer.SerializeToNode(v);
      if (!seen.Add(v)) return "[Circular]";
      if (v is JsonNode n) return n.DeepClone();
      JsonObject result = new();
      if (v is System.Collections.IDictionary map)
      {
        foreach (System.Collections.DictionaryEntry e in map) result[e.Key.ToString()!] = Convert(e.Value, depth + 1);
      }
      else if (v is System.Collections.IEnumerable list)
      {
        JsonArray array = [];
        foreach (var item in list) array.Add(Convert(item, depth + 1));
        return array;
      }
      else
      {
        foreach (var p in v.GetType().GetProperties(System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.Public))
        {
          if (p.CanRead && p.GetIndexParameters().Length == 0) result[p.Name] = Convert(p.GetValue(v), depth + 1);
        }
      }
      return result;
    }
    return Convert(value, 0);
  }
  public static string? SafeStringify(object? value)
  {
    try { return ConvertValue(value)?.ToJsonString(Compact) ?? "null"; }
    catch (Exception) { return null; }
  }
  internal void Unserializable()
  {
    if (!Enabled) return;
    lock (gate) dropped++;
    Warn("unserializable", "dropped an event that could not be serialized");
  }
  public void Ingest<T>(T fields) where T : IReadOnlyDictionary<string, object?>
  {
    if (!Enabled) return;
    try { Ingest(ConvertValue(fields)!.AsObject()); } catch (Exception) { Unserializable(); }
  }
  public void Ingest(JsonObject input)
  {
    if (!Enabled) return;
    lock (gate)
    {
      if (closed) { dropped++; Warn("closed", "an event arrived after shutdown(); dropped"); return; }
      try
      {
        var doc = stamp.DeepClone().AsObject();
        foreach (var entry in input) doc[entry.Key] = entry.Value?.DeepClone();
        if (!doc.ContainsKey("_time")) doc["_time"] = Iso(clock.GetUtcNow());
        if (beforeSend != null) { doc = beforeSend(doc); if (doc == null) return; }
        if (queue.Count >= options.MaxQueueEvents) { dropped++; Warn("queue-full", $"queue full ({options.MaxQueueEvents} events); dropping events"); return; }
        string line = doc.ToJsonString(Compact);
        int size = Encoding.UTF8.GetByteCount(line) + 1;
        if (size > options.MaxBatchBytes) { dropped++; Warn("oversized", $"dropped an event larger than {options.MaxBatchBytes} bytes"); return; }
        if (bytes + size > options.MaxQueueBytes) { dropped++; Warn("queue-full-bytes", $"queue full ({options.MaxQueueBytes} bytes); dropping events"); return; }
        queue.Enqueue((line, size)); bytes += size; queued++;
        var interval = TimeSpan.FromMilliseconds(options.FlushIntervalMs);
        timer ??= clock.CreateTimer(_ => { _ = Flush(); }, null, interval, interval);
        if (queue.Count >= options.MaxBatchEvents) _ = Flush();
      }
      catch (Exception e) { dropped++; Warn("ingest", "could not queue an event", new() { ["error"] = e.Message }); }
    }
  }
  public Task Flush()
  {
    lock (gate)
    {
      if (!Enabled || closed || stop.IsCancellationRequested) return Task.CompletedTask;
      if (flushing is { IsCompleted: false }) return flushing;
      return flushing = Drain(false);
    }
  }
  async Task Drain(bool shutdown)
  {
    while (!stop.IsCancellationRequested)
    {
      List<string> lines = [];
      lock (gate)
      {
        int length = 0;
        while (queue.TryPeek(out var item) && lines.Count < options.MaxBatchEvents && length + item.Size <= options.MaxBatchBytes)
        {
          queue.Dequeue(); bytes -= item.Size; length += item.Size; lines.Add(item.Line);
        }
        if (lines.Count == 0) return;
        inFlight = lines.Count;
      }
      bool ok;
      try { ok = await Send(lines, shutdown ? 0 : options.MaxRetries); }
      finally { lock (gate) inFlight = 0; }
      if (!ok && !shutdown) return;
    }
  }
  async Task<bool> Send(List<string> lines, int retries)
  {
    string body = string.Join('\n', lines);
    for (int attempt = 0; attempt <= retries && !stop.IsCancellationRequested; attempt++)
    {
      double wait = options.RetryBaseMs * Math.Pow(2, attempt);
      try
      {
        using var request = new HttpRequestMessage(HttpMethod.Post, url) { Content = new StringContent(body) };
        request.Content.Headers.ContentType = new("application/x-ndjson");
        request.Headers.Authorization = new("Bearer", options.Token);
        if (!string.IsNullOrEmpty(options.OrgId)) request.Headers.Add("x-axiom-org-id", options.OrgId);
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(stop.Token);
        timeout.CancelAfter(options.TimeoutMs);
        using var response = await http.SendAsync(request, timeout.Token);
        int status = (int)response.StatusCode;
        if (response.IsSuccessStatusCode)
        {
          int failed = 0;
          try
          {
            var json = JsonNode.Parse(await response.Content.ReadAsStringAsync(timeout.Token)) as JsonObject;
            if (double.TryParse(json?["failed"]?.ToString(), CultureInfo.InvariantCulture, out double n) && double.IsFinite(n) && n > 0) failed = (int)Math.Min(lines.Count, n);
          }
          catch (JsonException) { }
          lock (gate) { sent += lines.Count - failed; dropped += failed; }
          if (failed != 0) Warn("partial", $"Axiom stored {lines.Count - failed} of {lines.Count} events", new() { ["failed"] = failed });
          return true;
        }
        if (status is 429 or 503 && response.Headers.TryGetValues("retry-after", out var values) && RetryAfterMs(values.FirstOrDefault(), clock.GetUtcNow()) is { } ms) wait = Math.Max(options.RetryBaseMs, ms);
        if (status != 429 && status < 500)
        {
          lock (gate) dropped += lines.Count;
          Warn("http-" + status, $"Axiom refused a batch ({status})", new() { ["status"] = status, ["events"] = lines.Count });
          return false;
        }
      }
      catch (Exception) { if (attempt == retries && !stop.IsCancellationRequested) Warn("network", "could not reach Axiom"); }
      if (attempt < retries) try { await Task.Delay((int)Math.Min(wait, int.MaxValue), stop.Token); } catch (OperationCanceledException) { break; }
    }
    lock (gate) dropped += lines.Count;
    if (retries > 0 && !stop.IsCancellationRequested) Warn("retries", "dropped a batch after retries", new() { ["events"] = lines.Count });
    return false;
  }
  public async Task Shutdown(int deadlineMs = 5000)
  {
    int pending; long before; Task? active;
    lock (gate)
    {
      if (closed) return;
      closed = true; timer?.Dispose(); timer = null;
      pending = queue.Count + inFlight; before = dropped; active = flushing;
    }
    if (deadlineMs <= 0) stop.Cancel(); else stop.CancelAfter(deadlineMs);
    if (active != null) await active;
    await Drain(true);
    bool expired = stop.IsCancellationRequested;
    await stop.CancelAsync();
    long lost;
    lock (gate) { dropped += queue.Count; queue.Clear(); bytes = 0; lost = dropped - before; }
    if (lost > 0)
    {
      var detail = new JsonObject { ["lost"] = lost, ["pending"] = pending };
      if (expired) detail["deadlineMs"] = deadlineMs;
      Warn("shutdown-lost", "shutdown: " + (expired ? $"budget of {deadlineMs} ms exhausted; " : "") + $"{lost} of {pending} pending event(s) could not be sent", detail);
    }
  }
  public async ValueTask DisposeAsync() { await Shutdown(); stop.Dispose(); }
}

public sealed class AxiomAnalytics(AxiomIngester ingester) : IAnalytics, IAsyncDisposable
{
  public bool Enabled => ingester.Enabled;
  public string? Dataset => ingester.Dataset;
  public JsonObject Stats() => ingester.Stats();
  public Task Flush() => ingester.Flush();
  public Task Shutdown(int deadlineMs = 5000) => ingester.Shutdown(deadlineMs);
  public ValueTask DisposeAsync() => ingester.DisposeAsync();
  static JsonObject Props(IReadOnlyDictionary<string, object>? properties, params (string Name, string? Value)[] attributes)
  {
    var result = AxiomIngester.ConvertValue(properties)?.AsObject() ?? new();
    foreach (var (name, value) in attributes) if (string.IsNullOrEmpty(value)) result.Remove(name); else result[name] = value;
    foreach (var name in result.Where(p => p.Value?.GetValueKind() == JsonValueKind.String && p.Value.ToString() == "").Select(p => p.Key).ToArray()) result.Remove(name);
    return result;
  }
  Task Emit(string kind, string name, string? userId = null, string? anonymousId = null, string? groupId = null, JsonNode? props = null, DateTimeOffset? at = null)
  {
    var doc = new JsonObject { ["kind"] = kind };
    if (at != null) doc["_time"] = AxiomIngester.Iso(at.Value);
    if (name.Length > 0) doc["event"] = name;
    if (!string.IsNullOrEmpty(userId)) doc["userId"] = userId;
    if (!string.IsNullOrEmpty(anonymousId)) doc["anonymousId"] = anonymousId;
    if (!string.IsNullOrEmpty(groupId)) doc["groupId"] = groupId;
    if (props != null) doc["properties"] = props;
    ingester.Ingest(doc);
    return Task.CompletedTask;
  }
  Task SafeEmit(Func<Task> send)
  {
    try { return send(); } catch (Exception) { ingester.Unserializable(); return Task.CompletedTask; }
  }
  public Task Identify(AnalyticsUser user) => SafeEmit(() => Emit("identify", "user.identified", user.UserId, props: Props(user.Traits, ("email", user.Email), ("name", user.Name))));
  public Task Track(AnalyticsEvent item) => SafeEmit(() => Emit("track", item.Name, item.UserId, item.AnonymousId, props: AxiomIngester.ConvertValue(item.Properties), at: item.Timestamp));
  public Task TrackAsync(string name, string userId, IReadOnlyDictionary<string, object> properties, CancellationToken cancel = default) => Track(new(name, properties, UserId: userId));
  public Task Page(AnalyticsPage page) => SafeEmit(() => Emit("page", "page.view", page.UserId, page.AnonymousId, props: Props(page.Properties, ("name", page.Name), ("category", page.Category), ("url", page.Url), ("path", page.Path), ("referrer", page.Referrer))));
  public Task Group(string groupId, IReadOnlyDictionary<string, object>? traits = null) => SafeEmit(() => Emit("group", "group", groupId: groupId, props: AxiomIngester.ConvertValue(traits)));
}

public sealed class AxiomLogger(AxiomIngester ingester, ILogSink? inner = null, Severity level = Severity.Info, bool json = true) : ILogSink, IAsyncDisposable
{
  public bool Enabled => ingester.Enabled;
  public Task Flush() => ingester.Flush();
  public Task Shutdown(int deadlineMs = 5000) => ingester.Shutdown(deadlineMs);
  public ValueTask DisposeAsync() => ingester.DisposeAsync();
  public static (string Message, JsonObject Fields) SplitLogArgs(params object?[] args)
  {
    List<string> words = [];
    JsonObject fields = new();
    JsonArray extra = [], errors = [];
    foreach (var arg in args)
    {
      if (arg is Exception e)
      {
        errors.Add(new JsonObject { ["name"] = e.GetType().Name, ["message"] = e.Message, ["stack"] = e.StackTrace });
        continue;
      }
      var node = AxiomIngester.ConvertValue(arg);
      switch (node)
      {
        case JsonObject o: foreach (var entry in o) fields[entry.Key] = entry.Value?.DeepClone(); break;
        case JsonValue v: words.Add(v.GetValueKind() == JsonValueKind.String ? v.ToString() : v.ToJsonString()); break;
        default: extra.Add(node); break;
      }
    }
    if (errors.Count == 1) { fields["error"] = errors[0]!.DeepClone(); if (words.Count == 0) words.Add(errors[0]!["message"]!.ToString()); }
    else if (errors.Count > 1) fields["errors"] = errors;
    if (extra.Count > 0) fields["args"] = extra;
    return (string.Join(' ', words), fields);
  }
  public void Write(Severity severity, params object?[] args)
  {
    inner?.Write(severity, args);
    if (!Enabled || severity < level || severity == Severity.Silent) return;
    string message; JsonObject fields; try { (message, fields) = SplitLogArgs(args); } catch (Exception) { ingester.Unserializable(); return; }
    var doc = new JsonObject { ["kind"] = "log", ["level"] = severity.ToString().ToLowerInvariant(), ["message"] = message };
    if (fields.Count > 0) doc["fields"] = json ? fields.ToJsonString(AxiomIngester.Compact) : fields;
    ingester.Ingest(doc);
  }
}
