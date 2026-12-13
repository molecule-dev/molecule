using System.Collections.Concurrent;
using System.Text.Json.Nodes;
using Molecule.Core.Delegates;

namespace Molecule.Core;

public interface IErrorTrackingProvider
{
  string? CaptureException(object? error, JsonObject? context = null);
  string? CaptureMessage(string message, string? level = null, JsonObject? context = null);
  void SetUser(JsonObject? user) { }
  Task<bool> Flush(int? timeoutMs = null) => Task.FromResult(true);
}
public sealed class ErrorTracking(Bonds registry) : ProviderFacade<IErrorTrackingProvider>(registry, "error-tracking", "Error tracking provider not configured. Bond one first using bond('error-tracking', provider).", false)
{
  private readonly ILogSink logger = registry.GetLogger();
  public IErrorTrackingProvider? GetOptionalProvider() => OptionalProvider();
  private void Warn(string message, Exception error) => logger.Write(Severity.Warn, "error-tracking: " + message, new Dictionary<string, object?> { { "error", error } });
  public string? CaptureException(object? error, JsonObject? context = null)
  {
    try { return OptionalProvider()?.CaptureException(error, context); }
    catch (Exception e) { Warn("captureException failed — the report was not delivered", e); return null; }
  }
  public string? CaptureMessage(string message, string? level = null, JsonObject? context = null)
  {
    try { return OptionalProvider()?.CaptureMessage(message, level, context); }
    catch (Exception e) { Warn("captureMessage failed — the report was not delivered", e); return null; }
  }
  public void SetUser(JsonObject? user)
  {
    try { OptionalProvider()?.SetUser(user); }
    catch (Exception e) { Warn("setUser failed — user scoping was not applied", e); }
  }
  public async Task<bool> Flush(int? timeoutMs = null)
  {
    try { return OptionalProvider() is not { } provider || await provider.Flush(timeoutMs); }
    catch (Exception e) { Warn("flush failed — buffered reports may be lost", e); return false; }
  }
}
public sealed class ConsoleErrors(Bonds bonds) : IErrorTrackingProvider
{
  private readonly ILogSink logger = bonds.GetLogger();
  private volatile JsonObject? current;
  public void SetUser(JsonObject? user) => current = user;
  private Dictionary<string, object?> Fields(JsonObject? context, string id)
  {
    var fields = new Dictionary<string, object?> { ["eventId"] = id };
    foreach (var key in new[] { "tags", "user", "extra", "request" })
    {
      var value = context?[key] ?? (key == "user" ? current : null);
      if (value != null) fields[key] = value;
    }
    return fields;
  }
  public string CaptureException(object? error, JsonObject? context = null)
  {
    var id = Guid.NewGuid().ToString();
    var fields = Fields(context, id);
    fields["error"] = error;
    logger.Write(Severity.Error, "error-tracking: exception captured", fields);
    return id;
  }
  public string CaptureMessage(string message, string? level = null, JsonObject? context = null)
  {
    var id = Guid.NewGuid().ToString();
    var fields = Fields(context, id);
    fields["message"] = message; fields["level"] = level ?? "info";
    var severity = level switch { "fatal" or "error" => Severity.Error, "debug" => Severity.Debug, "warning" => Severity.Warn, _ => Severity.Info };
    logger.Write(severity, "error-tracking: message captured", fields);
    return id;
  }
}
public sealed class LevelLogger(ILogSink? output = null) : ILogSink
{
  private readonly ILogSink sink = output ?? new ConsoleLogger();
  private readonly ConcurrentDictionary<string, Severity> levels = new();
  public Severity GetLevel() => levels.GetValueOrDefault("molecule", Severity.Trace);
  public void SetLevel(Severity level) => levels["molecule"] = level;
  private sealed class Named(LevelLogger owner, string name) : ILogSink
  {
    public void Write(Severity level, params object?[] args) => owner.Emit(name, level, args);
  }
  private void Emit(string name, Severity level, object?[] args)
  {
    if (level != Severity.Silent && level >= levels.GetValueOrDefault(name, Severity.Trace)) sink.Write(level, args);
  }
  public void Write(Severity level, params object?[] args) => Emit("molecule", level, args);
  public ILogSink CreateLogger(Severity level = Severity.Trace, string name = "molecule")
  {
    levels[name] = level;
    return new Named(this, name);
  }
}
