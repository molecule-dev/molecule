using Microsoft.Extensions.Logging;

namespace Molecule.Core;

public sealed record ActivityEvent(string Id, string Type, string Status, string Timestamp, string? Recipient = null, string? Summary = null, object? Payload = null, object? Result = null);
public interface IActivitySink
{
  Task RecordAsync(ActivityEvent activity);
}
public sealed class Activity(Bonds bonds, ILogger<Activity> logger)
{
  private const string Category = "activity-sink";
  public void SetSink(IActivitySink sink) => bonds.Bond(Category, sink);
  public IActivitySink? GetSink() => bonds.Get<IActivitySink>(Category);
  public bool HasSink() => bonds.IsBonded(Category);
  public async Task RecordAsync(ActivityEvent activity)
  {
    if (GetSink() is not { } sink) return;
    try { await sink.RecordAsync(activity); }
    catch (Exception error)
    {
      using var scope = logger.BeginScope("Activity {EventId} {EventType}", activity.Id, activity.Type);
      logger.LogWarning(error, "Activity sink failed to record event; continuing (best-effort)");
    }
  }
}
