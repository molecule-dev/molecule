using Microsoft.Extensions.Logging;

namespace Molecule.Core;

public interface IExternalState { string Kind { get; } }

public sealed class ProjectArchive<T, TState>(Bonds bonds) where T : class where TState : class, IExternalState
{
  private const string State = "project-archive-external-state";
  private readonly ProviderAccess<T> access = new(bonds, "project-archive", "ProjectArchive provider not configured. Bond a project-archive provider first.");
  public void SetProvider(T provider) => access.SetProvider(provider);
  public T? GetProvider() => access.GetProvider();
  public bool HasProvider() => access.HasProvider();
  public T RequireProvider() => access.RequireProvider();
  public void SetExternalStateProvider(TState provider) => bonds.Bond(State, provider, provider.Kind);
  public IReadOnlyDictionary<string, TState> GetExternalStateProviders() => bonds.GetAll<TState>(State);
  public TState? GetExternalStateProvider(string kind) => bonds.Get<TState>(State, kind);
  public bool HasExternalStateProviders() => GetExternalStateProviders().Count > 0;
}

public sealed record LeadershipOptions(Func<Task> OnAcquired, Func<Task>? OnLost = null);
public interface ILeadershipProvider
{
  bool IsLeader();
  string State();
  void Acquire(LeadershipOptions options);
  Task Release();
}
public sealed class InstanceLeadership(Bonds bonds) : Delegates.ProviderFacade<ILeadershipProvider>(bonds,
    "instance-leadership", "No instance-leadership provider set. Bond one (e.g. @molecule/api-instance-leadership-postgresql) at startup.", false)
{
  public bool IsLeader() => OptionalProvider()?.IsLeader() ?? false;
  public string LeadershipState() => OptionalProvider()?.State() ?? "follower";
  public void AcquireLeadership(LeadershipOptions options) => GetProvider().Acquire(options);
  public Task ReleaseLeadership() => OptionalProvider()?.Release() ?? Task.CompletedTask;
}

public interface IRolloutProvider<TOptions, TOutcome, TInPlaceOptions, TInPlaceOutcome>
{
  Task<TOutcome> Run(TOptions options);
  Task<TInPlaceOutcome> RunInPlace(TInPlaceOptions options);
}
public sealed class DeployRollout<TOptions, TOutcome, TInPlaceOptions, TInPlaceOutcome>(Bonds bonds)
  : Delegates.ProviderFacade<IRolloutProvider<TOptions, TOutcome, TInPlaceOptions, TInPlaceOutcome>>(bonds,
    "deploy-rollout", "No deploy-rollout provider set. Bond one (e.g. @molecule/api-deploy-rollout-default) at startup.", false)
{
  public Task<TOutcome> RunRollout(TOptions options) => GetProvider().Run(options);
  public Task<TInPlaceOutcome> RunInPlaceRollout(TInPlaceOptions options) => GetProvider().RunInPlace(options);
}

public sealed record Notification(string Subject, string Body, IReadOnlyDictionary<string, object>? Metadata = null);
public sealed record NotificationResult(bool Success, string? Error = null, string? Channel = null, string? SentAt = null);
public interface INotificationsProvider
{
  string Name { get; }
  Task<NotificationResult> Send(Notification notification);
}
public sealed class Notifications(Bonds bonds, ILogger<Notifications> logger, TimeProvider? clock = null)
{
  public void SetProvider(string name, INotificationsProvider provider) => bonds.Bond("notifications", provider, name);
  public INotificationsProvider? GetProvider(string name) => bonds.Get<INotificationsProvider>("notifications", name);
  public bool HasProvider() => GetAllProviders().Count != 0;
  public IReadOnlyDictionary<string, INotificationsProvider> GetAllProviders() => bonds.GetAll<INotificationsProvider>("notifications");
  public async Task<NotificationResult[]> NotifyAll(Notification notification)
  {
    var entries = GetAllProviders().ToArray();
    if (entries.Length == 0)
    {
      logger.LogWarning("No notification providers configured. Notification not sent.");
      return [];
    }
    var sentAt = (clock ?? TimeProvider.System).GetUtcNow().UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", System.Globalization.CultureInfo.InvariantCulture);
    var tasks = entries.Select(pair => pair.Value.Send(notification)).ToArray();
    return await Task.WhenAll(tasks.Select(async (task, i) =>
    {
      var channel = entries[i].Key;
      try
      {
        var result = await task;
        if (!result.Success) logger.LogWarning("Notification channel '{Channel}' failed: {Error}", channel, result.Error ?? "undefined");
        return result with { Channel = channel, SentAt = sentAt };
      }
      catch (Exception e)
      {
        logger.LogError("Notification channel '{Channel}' threw: {Error}", channel, e.Message);
        return new NotificationResult(false, e.Message, channel, sentAt);
      }
    }));
  }
}
