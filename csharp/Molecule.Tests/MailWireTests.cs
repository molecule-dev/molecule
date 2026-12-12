using Microsoft.Extensions.Configuration;
using Molecule.Api;
using Molecule.Core;
using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class MailWireTests
{
  private sealed class Capture : HttpMessageHandler
  {
    public List<object[]> Requests { get; } = [];
    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancel)
    {
      var path = request.RequestUri!.AbsolutePath;
      Assert.Equal(HttpMethod.Post, request.Method);
      Assert.True(request.RequestUri.IsLoopback);
      var grid = path == "/v3/mail/send";
      var body = await request.Content!.ReadAsStringAsync(cancel);
      object data = grid ? JsonNode.Parse(body)! : body.Split('&').Select(pair => pair.Split('=', 2)).ToDictionary(pair => WebUtility.UrlDecode(pair[0]), pair => WebUtility.UrlDecode(pair[1]));
      Requests.Add([path, request.Headers.Authorization!.Scheme, data]);
      var response = new HttpResponseMessage(grid ? HttpStatusCode.Accepted : HttpStatusCode.OK)
      {
        Content = JsonContent.Create(new { id = "<id-123@example.invalid>", message = "Queued" })
      };
      response.Headers.Add("x-message-id", "id-123");
      return response;
    }
  }
  [Fact]
  public async Task PublishedMessagesAndValidation()
  {
    using var handler = new Capture();
    using var client = new HttpClient(handler);
    var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
    {
      ["SENDGRID_API_KEY"] = "local",
      ["MAILGUN_API_KEY"] = "local",
      ["MAILGUN_DOMAIN"] = "example.invalid",
      ["MAILGUN_API_HOST"] = "http://127.0.0.1",
      ["SENDGRID_BASE_URL"] = "http://127.0.0.1",
      ["SENDGRID_TEST_MODE"] = "true",
      ["MAILGUN_TEST_MODE"] = "true"
    }).Build();
    List<object> results = [];
    foreach (var provider in new HttpEmail[] { new SendGrid(client, config), new Mailgun(client, config) })
    {
      var msg = new EmailMessage("dev@example.invalid", ["one@example.invalid", new("two@example.invalid", "Two")], "Hello", "Hi", "<b>hi</b>", ["cc@example.invalid"], ["bcc@example.invalid"], "reply@example.invalid");
      async Task Reject(EmailMessage bad) => results.Add((await Assert.ThrowsAsync<ArgumentException>(() => provider.SendMail(bad))).Message);
      await Reject(msg with { Subject = "a\nb" });
      await Reject(msg with { From = "a\rb" });
      if (provider is SendGrid)
      {
        await Reject(msg with { Text = "", Html = "" });
        msg = msg with { Attachments = [new("note.txt", "hi", "text/plain", Cid: "note")] };
      }
      results.Add(await provider.SendMail(msg));
    }
    var expected = JsonNode.Parse(await Published.Run("mail-wire.mjs"));
    var observed = JsonSerializer.SerializeToNode(new { requests = handler.Requests, results }, JsonSerializerOptions.Web);
    Assert.True(JsonNode.DeepEquals(expected, observed), $"expected {expected}, got {observed}");
  }
}
