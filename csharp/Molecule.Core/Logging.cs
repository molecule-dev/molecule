using System.Text.Json;

namespace Molecule.Core;

public enum Severity { Trace, Debug, Info, Warn, Error, Silent }
public interface ILogSink
{
  void Write(Severity level, params object?[] args);
  void Trace(params object?[] args) => Write(Severity.Trace, args);
  void Debug(params object?[] args) => Write(Severity.Debug, args);
  void Info(params object?[] args) => Write(Severity.Info, args);
  void Warn(params object?[] args) => Write(Severity.Warn, args);
  void Error(params object?[] args) => Write(Severity.Error, args);
}
public sealed class ConsoleLogger(Action<Severity, object?[]>? output = null) : ILogSink
{
  private sealed class ErrorConverter : System.Text.Json.Serialization.JsonConverter<Exception>
  {
    public override bool CanConvert(Type type) => typeof(Exception).IsAssignableFrom(type);
    public override Exception Read(ref Utf8JsonReader reader, Type type, JsonSerializerOptions options) => throw new NotSupportedException();
    public override void Write(Utf8JsonWriter writer, Exception error, JsonSerializerOptions options) => writer.WriteStringValue(error.Message);
  }
  private static readonly JsonSerializerOptions Settings = new(JsonSerializerDefaults.Web) { Converters = { new ErrorConverter() } };
  public void Write(Severity level, params object?[] args)
  {
    if (output != null) { output(level, args); return; }
    var writer = level is Severity.Warn or Severity.Error or Severity.Trace ? Console.Error : Console.Out;
    writer.WriteLine(string.Join(" ", args.Select(a => a is string text ? text : JsonSerializer.Serialize(a, Settings))));
    if (level == Severity.Trace) writer.WriteLine(Environment.StackTrace);
  }
}
public sealed class MoleculeLogger(Bonds registry, ConsoleLogger? fallback = null, Func<string?>? environment = null) : ILogSink
{
  private readonly ConsoleLogger console = fallback ?? new();
  private readonly Lazy<Severity> initial = new(() => ReadLevel(environment));
  private volatile int current = -1;
  internal static Severity ReadLevel(Func<string?>? environment)
  {
    var raw = environment == null ? Environment.GetEnvironmentVariable("LOG_LEVEL") : environment();
    return raw?.ToLowerInvariant() switch
    {
      "trace" => Severity.Trace,
      "debug" => Severity.Debug,
      "warn" => Severity.Warn,
      "error" => Severity.Error,
      "silent" => Severity.Silent,
      _ => Severity.Info
    };
  }
  public Severity GetLevel() => current == -1 ? initial.Value : (Severity)current;
  public void SetLevel(Severity level) => current = (int)level;
  public void SetLogger(ILogSink logger) => registry.Bond("logger", logger);
  public bool HasLogger() => registry.Get<ILogSink>("logger") is { } sink && !ReferenceEquals(sink, console);
  public void ResetLogger() => SetLogger(console);
  public void Write(Severity level, params object?[] args)
  {
    if (level >= GetLevel() && level != Severity.Silent) (registry.Get<ILogSink>("logger") ?? console).Write(level, args);
  }
  public void Trace(params object?[] args) => Write(Severity.Trace, args);
  public void Debug(params object?[] args) => Write(Severity.Debug, args);
  public void Info(params object?[] args) => Write(Severity.Info, args);
  public void Warn(params object?[] args) => Write(Severity.Warn, args);
  public void Error(params object?[] args) => Write(Severity.Error, args);
}

public sealed partial class Bonds
{
  private sealed class ForwardLog(Bonds registry, ILogSink fallback, Func<string?>? environment) : ILogSink
  {
    public void Write(Severity level, params object?[] args)
    {
      if (registry.Get<ILogSink>("logger") is { } provider) provider.Write(level, args);
      else if (level != Severity.Silent && level >= MoleculeLogger.ReadLevel(environment)) fallback.Write(level, args);
    }
  }
  public ILogSink GetLogger(ILogSink? fallback = null, Func<string?>? environment = null) => new ForwardLog(this, fallback ?? new ConsoleLogger(), environment);
}

public sealed class ConsoleActivity(MoleculeLogger logger, ILogSink? fallback = null) : IActivitySink
{
  public Task RecordAsync(ActivityEvent activity)
  {
    var message = $"[activity] {activity.Type} {activity.Status}";
    try { logger.Info(message, new { activity.Id, activity.Type, activity.Status, activity.Timestamp }); }
    catch (Exception)
    {
      try
      {
        var console = fallback ?? new ConsoleLogger();
        console.Write(Severity.Warn, "Activity logger failed.");
        console.Write(Severity.Info, message);
      }
      catch (Exception) { /* Recording must never interrupt delivery. */ }
    }
    return Task.CompletedTask;
  }
}
