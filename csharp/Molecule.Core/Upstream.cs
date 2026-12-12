using Molecule.Core.Delegates;

namespace Molecule.Core;

public record UpstreamMember(string Host, int Port, bool Draining = false);
public interface IUpstreamBalancer
{
  string Name { get; }
  T Pick<T>(string host, IReadOnlyList<T> members) where T : UpstreamMember;
  T PickRetry<T>(string host, T avoid, IReadOnlyList<T> members) where T : UpstreamMember;
  void NoteFailure(UpstreamMember member);
  void NoteSuccess(UpstreamMember member);
  bool IsSuspect(UpstreamMember member);
  void MarkDraining(string key);
  void ClearDraining(string key);
  bool IsDraining(UpstreamMember member);
  void Reset();
}
public sealed class UpstreamBalancer(Bonds bonds) : ProviderFacade<IUpstreamBalancer>(bonds, "upstream-balancer", "No upstream-balancer provider set. Bond one (e.g. @molecule/api-upstream-balancer-default) at startup.", false)
{
  public T PickUpstream<T>(string host, IReadOnlyList<T> members) where T : UpstreamMember => GetProvider().Pick(host, members);
  public T PickRetryUpstream<T>(string host, T avoid, IReadOnlyList<T> members) where T : UpstreamMember => GetProvider().PickRetry(host, avoid, members);
  public void NoteUpstreamFailure(UpstreamMember member) => GetProvider().NoteFailure(member);
  public void NoteUpstreamSuccess(UpstreamMember member) => GetProvider().NoteSuccess(member);
  public bool UpstreamSuspect(UpstreamMember member) => GetProvider().IsSuspect(member);
  public void MarkUpstreamDraining(string key) => GetProvider().MarkDraining(key);
  public void ClearUpstreamDraining(string key) => GetProvider().ClearDraining(key);
  public bool UpstreamDraining(UpstreamMember member) => GetProvider().IsDraining(member);
  public void ResetUpstreamBalancerForTest() => GetProvider().Reset();
}

public sealed class DefaultBalancer(double failureCooldownMs = DefaultBalancer.DefaultCooldownMs, TimeProvider? clock = null) : IUpstreamBalancer
{
  public const int DefaultCooldownMs = 10000;
  private readonly double cooldown = Math.Max(0, Math.Floor(failureCooldownMs));
  private readonly object gate = new();
  private readonly Dictionary<string, int> cursors = [];
  private readonly Dictionary<string, long> failures = [];
  private readonly HashSet<string> draining = [];
  private long Now => (clock ?? TimeProvider.System).GetUtcNow().ToUnixTimeMilliseconds();
  public string Name => "default";
  public static string UpstreamKey(UpstreamMember member) => $"{member.Host}:{member.Port}";
  public void NoteFailure(UpstreamMember member) { lock (gate) failures[UpstreamKey(member)] = Now; }
  public void NoteSuccess(UpstreamMember member) { lock (gate) failures.Remove(UpstreamKey(member)); }
  public bool IsSuspect(UpstreamMember member) { lock (gate) return failures.TryGetValue(UpstreamKey(member), out var at) && Now - at < cooldown; }
  public void MarkDraining(string key) { lock (gate) draining.Add(key); }
  public void ClearDraining(string key) { lock (gate) draining.Remove(key); }
  public bool IsDraining(UpstreamMember member) { lock (gate) return member.Draining || draining.Contains(UpstreamKey(member)); }
  public void Reset() { lock (gate) { cursors.Clear(); failures.Clear(); draining.Clear(); } }
  public T Pick<T>(string host, IReadOnlyList<T> members) where T : UpstreamMember => Choose(host, members, null);
  public T PickRetry<T>(string host, T avoid, IReadOnlyList<T> members) where T : UpstreamMember => Choose(host, members, UpstreamKey(avoid));
  private T Choose<T>(string host, IReadOnlyList<T> members, string? avoid) where T : UpstreamMember
  {
    lock (gate)
    {
      var count = members.Count;
      if (count == 0) throw new InvalidOperationException((avoid == null ? "pickUpstream" : "pickRetryUpstream") + ": the upstream set is empty");
      if (count == 1) return members[0];
      var cursor = cursors.GetValueOrDefault(host);
      if (avoid != null && cursor >= count) cursor = 0;
      var chosen = -1;
      for (var i = 0; i < count; i++)
      {
        var index = (cursor + i) % count;
        var item = members[index];
        if (avoid != null && UpstreamKey(item) == avoid) continue;
        if (chosen < 0) chosen = index;
        if (IsSuspect(item) || IsDraining(item)) continue;
        chosen = index; break;
      }
      if (chosen < 0) return members[0];
      if (avoid != null) for (int i = 0; i < chosen; i++) if (ReferenceEquals(members[i], members[chosen])) { chosen = i; break; }
      cursors[host] = (chosen + 1) % count;
      return members[chosen];
    }
  }
}
