using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Extensions.DependencyInjection;
using Molecule.Core;

namespace Molecule.Tests;

public class EmailTests
{
  private sealed class Sink : IActivitySink
  {
    public List<ActivityEvent> Events { get; } = [];
    public bool Fail { get; set; }
    public Task RecordAsync(ActivityEvent activity)
    {
      if (Fail) throw new Exception("sensitive sink detail");
      Events.Add(activity);
      return Task.CompletedTask;
    }
  }
  private sealed class Analytics : IAnalytics
  {
    public List<object> Failures { get; } = [];
    public Task TrackAsync(string name, string userId, IReadOnlyDictionary<string, object> properties, CancellationToken cancel = default)
    {
      Failures.Add(new { name, properties });
      return Task.CompletedTask;
    }
  }
  private sealed class Transport(EmailMessage expected, EmailSendResult sent, Exception? error = null) : IEmailTransport
  {
    public Task SendAsync(Mail mail, CancellationToken cancel = default) => throw new NotSupportedException();
    public Task<EmailSendResult> SendMail(EmailMessage message)
    {
      Assert.Same(expected, message);
      return error == null ? Task.FromResult(sent) : Task.FromException<EmailSendResult>(error);
    }
  }
  [Fact]
  public async Task PublishedCaptureAndDelivery()
  {
    using var services = new ServiceCollection().AddMolecule().BuildServiceProvider();
    var emails = services.GetRequiredService<Emails>();
    var registry = services.GetRequiredService<Bonds>();
    var activity = services.GetRequiredService<Activity>();
    var message = new EmailMessage("dev@example.invalid", ["one@example.invalid", new("two@example.invalid", "Two")], "Hello", Html: "<b>hi</b>");
    List<object?> values = [emails.HasTransport()];
    Assert.Throws<InvalidOperationException>(registry.ValidateBonds);
    values.Add(Assert.Throws<InvalidOperationException>(() => emails.GetTransport()).Message);
    values.Add((await Assert.ThrowsAsync<InvalidOperationException>(() => emails.SendMail(message))).Message);
    var analytics = new Analytics();
    registry.Bond("analytics", analytics);
    var sink = new Sink();
    activity.SetSink(sink);
    var capture = new EmailCapture(activity, registry);
    emails.SetTransport(capture);
    Assert.Same(capture, emails.GetTransport());
    registry.ValidateBonds();
    values.Add(emails.HasTransport());
    var captured = await emails.SendMail(message);
    Assert.Equal("captured-" + sink.Events[0].Id, captured.MessageId);
    values.AddRange([captured.Accepted, captured.Rejected]);
    var sent = new EmailSendResult(["one@example.invalid"], ["two@example.invalid"], "123");
    var transport = new EmailCapture(activity, registry, new Transport(message, sent));
    emails.SetTransport(transport);
    Assert.Same(sent, await emails.SendMail(message));
    Assert.Same(sent, sink.Events[1].Result);
    var error = new Exception("sensitive delivery detail");
    var failing = new EmailCapture(activity, registry, new Transport(message, sent, error));
    Assert.Same(error, await Assert.ThrowsAsync<Exception>(() => failing.SendMail(message)));
    foreach (var item in sink.Events)
    {
      Assert.Same(message, item.Payload);
      Assert.EndsWith("Z", item.Timestamp);
      Assert.True(Guid.TryParseExact(item.Id, "D", out _));
      values.Add(new[] { item.Type, item.Status, item.Recipient, item.Summary });
    }
    values.Add(sink.Events[2].Result);
    sink.Fail = true;
    for (int i = 0; i < 2; i++)
    {
      Assert.Same(sent, await transport.SendMail(message));
      Assert.Same(error, await Assert.ThrowsAsync<Exception>(() => failing.SendMail(message)));
    }
    values.Add(analytics.Failures);
    var expected = JsonNode.Parse(await Published.Run("emails.mjs"));
    var observed = JsonSerializer.SerializeToNode(values, JsonSerializerOptions.Web);
    Assert.True(JsonNode.DeepEquals(expected, observed), $"expected {expected}, got {observed}");
  }
}
