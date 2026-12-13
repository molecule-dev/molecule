using Molecule.Core;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class UpstreamTests
{
  private sealed class Clock : TimeProvider
  {
    internal long Time;
    public override DateTimeOffset GetUtcNow() => DateTimeOffset.FromUnixTimeMilliseconds(Time);
  }
  [Fact]
  public async Task PublishedRotationAndFailover()
  {
    var expected = JsonNode.Parse(await Published.Run("upstream.mjs"))!.AsArray();
    var members = Enumerable.Range(0, 5).Select(i => new UpstreamMember("host" + i % 2, 100 + i, i == 4)).ToArray();
    var p = new UpstreamBalancer(new Bonds([]));
    var clock = new Clock();
    List<object> trace = [p.HasProvider(), Assert.Throws<InvalidOperationException>(p.GetProvider).Message];
    foreach (var cooldown in new double?[] { null, 0, -1, 7.8 })
    {
      var provider = cooldown.HasValue ? new DefaultBalancer(cooldown.Value, clock) : new DefaultBalancer(clock: clock);
      p.SetProvider(provider);
      trace.AddRange([p.HasProvider(), ReferenceEquals(p.GetProvider(), provider), provider.Name, DefaultBalancer.DefaultCooldownMs]);
      trace.Add(Assert.Throws<InvalidOperationException>(() => p.PickUpstream<UpstreamMember>("a", [])).Message);
      trace.Add(Assert.Throws<InvalidOperationException>(() => p.PickRetryUpstream("a", members[0], [])).Message);
      for (int i = 0; i < 420; i++)
      {
        clock.Time += i % 5;
        var a = members[i * 3 % 5];
        var set = members[..(1 + i % 5)];
        if (i % 7 == 0) p.NoteUpstreamFailure(a);
        if (i % 9 == 0) p.NoteUpstreamSuccess(a);
        if (i % 11 == 0) p.MarkUpstreamDraining(DefaultBalancer.UpstreamKey(a));
        if (i % 17 == 0) p.ClearUpstreamDraining(DefaultBalancer.UpstreamKey(a));
        if (i % 59 == 0) p.ResetUpstreamBalancerForTest();
        var host = "app" + i % 3;
        trace.Add(new object[] { DefaultBalancer.UpstreamKey(a), p.UpstreamSuspect(a), p.UpstreamDraining(a), Array.FindIndex(members, Is(p.PickUpstream(host, set))), Array.FindIndex(members, Is(p.PickRetryUpstream(host, a, set))) });
      }
    }
    static Predicate<UpstreamMember> Is(UpstreamMember value) => candidate => ReferenceEquals(candidate, value);
    Assert.Equal(1706, expected.Count);
    Assert.Equal(expected.Count, trace.Count);
    for (int i = 0; i < trace.Count; i++) Assert.True(JsonNode.DeepEquals(expected[i], JsonSerializer.SerializeToNode(trace[i])), $"mismatch at {i}");
  }
}
