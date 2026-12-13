using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Molecule.Core;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class OperationTests
{
  private sealed record State(string Kind, int Revision) : IExternalState;
  private sealed class Leader : ILeadershipProvider
  {
    private bool leader;
    public void Acquire(LeadershipOptions options) { leader = true; _ = options.OnAcquired(); }
    public bool IsLeader() => leader;
    public string State() => leader ? "leader" : "stopped";
    public Task Release() { leader = false; return Task.CompletedTask; }
  }
  private sealed class Rollout : IRolloutProvider<string, string[], string, string[]>
  {
    public Task<string[]> Run(string options) => Task.FromResult(new[] { "run", options });
    public Task<string[]> RunInPlace(string options) => Task.FromResult(new[] { "inPlace", options });
  }
  private sealed class Channel(string id, Notification expected) : INotificationsProvider
  {
    public string Name => "default";
    public Task<NotificationResult> Send(Notification notification)
    {
      Assert.Same(expected, notification);
      return id switch
      {
        "three" => Task.FromException<NotificationResult>(new Exception("offline")),
        "two" => Task.FromResult(new NotificationResult(false, "busy")),
        _ => Task.FromResult(new NotificationResult(true, Channel: "foo", SentAt: "old"))
      };
    }
  }
  private sealed class Logs : ILogger<Notifications>
  {
    public List<string[]> Entries { get; } = [];
    public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
    public bool IsEnabled(LogLevel level) => true;
    public void Log<TState>(LogLevel level, EventId id, TState state, Exception? e, Func<TState, Exception?, string> format)
      => Entries.Add([level.ToString(), format(state, e)]);
  }
  [Fact]
  public async Task PublishedOperationsAndFanout()
  {
    var logs = new Logs();
    using var services = new ServiceCollection().AddMolecule().AddSingleton<ILogger<Notifications>>(logs).BuildServiceProvider();
    var registry = services.GetRequiredService<Bonds>();
    var archive = services.GetRequiredService<ProjectArchive<object, State>>();
    static string Missing(Action action) => Assert.Throws<InvalidOperationException>(action).Message;
    List<object?> output = [Missing(() => archive.RequireProvider()), archive.HasProvider(), archive.GetProvider(), archive.HasExternalStateProviders(), archive.GetExternalStateProvider("x")];
    Assert.Throws<InvalidOperationException>(registry.ValidateBonds);
    archive.SetProvider(new { id = 42 });
    foreach (var kind in new[] { "x", "y", "x" }) { output.Add(kind); archive.SetExternalStateProvider(new(kind, output.Count)); }
    registry.ValidateBonds();
    output.AddRange([archive.HasProvider(), archive.RequireProvider(), archive.GetProvider(), archive.HasExternalStateProviders(), archive.GetExternalStateProviders().Values, archive.GetExternalStateProvider("x")]);
    var lead = services.GetRequiredService<InstanceLeadership>();
    await lead.ReleaseLeadership();
    var options = new LeadershipOptions(() => { output.Add("acquired"); return Task.CompletedTask; });
    output.AddRange([lead.HasProvider(), lead.IsLeader(), lead.LeadershipState(), Missing(() => lead.GetProvider()), Missing(() => lead.AcquireLeadership(options))]);
    var leader = new Leader();
    lead.SetProvider(leader);
    Assert.Same(leader, lead.GetProvider());
    lead.AcquireLeadership(options);
    output.AddRange([lead.HasProvider(), lead.IsLeader(), lead.LeadershipState()]);
    await lead.ReleaseLeadership();
    output.AddRange([lead.IsLeader(), lead.LeadershipState()]);
    var deploy = services.GetRequiredService<DeployRollout<string, string[], string, string[]>>();
    output.AddRange([deploy.HasProvider(), Missing(() => deploy.GetProvider()), Missing(() => { _ = deploy.RunRollout(""); }), Missing(() => { _ = deploy.RunInPlaceRollout(""); })]);
    var rollout = new Rollout();
    deploy.SetProvider(rollout);
    Assert.Same(rollout, deploy.GetProvider());
    output.AddRange([deploy.HasProvider(), await deploy.RunRollout("a"), await deploy.RunInPlaceRollout("b")]);
    var notify = services.GetRequiredService<Notifications>();
    var message = new Notification("hi", "text");
    output.AddRange([notify.HasProvider(), notify.GetProvider("one"), await notify.NotifyAll(message)]);
    foreach (var name in new[] { "one", "two", "three" })
    {
      var channel = new Channel(name, message);
      notify.SetProvider(name, channel);
      Assert.Same(channel, notify.GetProvider(name));
    }
    var results = await notify.NotifyAll(message);
    Assert.EndsWith("Z", Assert.Single(results.Select(r => r.SentAt).Distinct()));
    output.AddRange([notify.HasProvider(), notify.GetAllProviders().Keys, results.Select(r => new object?[] { r.Channel, r.Success, r.Error }), logs.Entries]);
    var expected = JsonNode.Parse(await Published.Run("operations.mjs"));
    var observed = JsonSerializer.SerializeToNode(output, JsonSerializerOptions.Web);
    Assert.True(JsonNode.DeepEquals(expected, observed), $"expected {expected}, got {observed}");
  }
}
