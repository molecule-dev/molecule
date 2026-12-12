using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using Microsoft.Extensions.DependencyInjection;
using Molecule.Core;
namespace Molecule.Tests;

public class TemplateTests
{
  private static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web) { DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull };
  private static void Compare(JsonNode? reference, object actual)
  {
    var observed = JsonSerializer.SerializeToNode(actual, Options);
    Assert.True(JsonNode.DeepEquals(reference, observed), $"expected {reference}, observed {observed}");
  }
  private sealed class Mailbox : IEmailTransport
  {
    public EmailMessage? Last;
    public Task SendAsync(Mail mail, CancellationToken cancel = default) => throw new NotSupportedException();
    public Task<EmailSendResult> SendMail(EmailMessage message)
    {
      Last = message;
      return Task.FromResult(new EmailSendResult(["success"], []));
    }
  }
  [Fact]
  public async Task PublishedTemplatesAndTranslations()
  {
    using var services = new ServiceCollection().AddMolecule().BuildServiceProvider();
    var t = services.GetRequiredService<EmailTemplates>();
    var i = services.GetRequiredService<Translation>();
    var expected = JsonNode.Parse(await Published.Run("templates.mjs"))!;
    List<object> trace = [i.HasProvider(), i.T("missing", new Dictionary<string, string> { { "x", "one" } }, "{{ x }} {{ two }}"), i.HasProvider()];
    var p = i.GetProvider();
    trace.AddRange([i.HasProvider(), p.GetLocale()]);
    p.AddLocale(new("ar-EG", "Arabic"));
    p.AddTranslations("en", new JsonObject { ["hello"] = "Hello {{name}}", ["nested"] = new JsonObject { ["item"] = "first" }, ["nested.item"] = "literal" });
    p.AddTranslations("ar-EG", new JsonObject { ["greet"] = "مرحبا {{ name }}", ["more"] = new JsonObject { ["a"] = "first" } }, "group");
    p.AddTranslations("ar-EG", new JsonObject { ["more"] = new JsonObject { ["b"] = "second" } }, "group");
    p.SetLocale("ar-EG");
    trace.AddRange([p.GetLocales(), p.GetDirection(), p.Exists("hello"), p.Exists("group.greet")]);
    foreach (var key in new[] { "hello", "nested.item", "group.greet", "group.more.a", "group.more.b", "missing" })
      trace.Add(i.T(key, new Dictionary<string, string> { { "name", "test" } }));
    trace.Add(Assert.Throws<InvalidOperationException>(() => p.SetLocale("unknown")).Message);
    i.RegisterLocaleModule("@molecule/api-locales-user");
    foreach (var locale in new[] { "en", "es", "ar", "de", "zh-TW" }) trace.Add(i.T("user.error.invalidToken", locale: locale));
    p.SetLocale("en");
    Compare(expected["trace"], trace);
    Compare(expected["keys"], EmailTemplates.TemplateKeys);
    var defaults = t.ListTemplates();
    Assert.Equal(6, defaults.Length);
    Compare(expected["defaults"], defaults);
    var variables = expected["variables"]!.Deserialize<Dictionary<string, object?>>(Options)!;
    Compare(expected["examples"], defaults.Select(d => t.RenderTemplate(d, variables)));
    var custom = expected["custom"]!.Deserialize<EmailTemplate>(Options)!;
    var values = expected["values"]!.Deserialize<Dictionary<string, object?>>(Options)!;
    Assert.Equal(99, expected["cases"]!.AsArray().Count);
    foreach (var row in expected["cases"]!.AsArray())
    {
      values["url"] = row![1]!.ToString();
      Compare(row[2], t.RenderTemplate(custom with { DefaultHtml = row[0]!.ToString() }, values));
    }
    t.RegisterTemplates([custom, custom with { Key = defaults[0].Key }]);
    Compare(expected["registered"], t.ListTemplates());
    p.AddTranslations("fr", new JsonObject { ["s"] = "Bonjour {{title}}" });
    var mailbox = new Mailbox();
    services.GetRequiredService<Emails>().SetTransport(mailbox);
    var options = expected["options"]!.Deserialize<SendTemplateOptions>(Options)!;
    Compare(expected["sent"], await t.SendTemplate("special", options));
    Compare(expected["message"], mailbox.Last!);
    t.ClearRegistry();
    Compare(expected["reset"], t.ListTemplates());
    Assert.Equal(expected["error"]!.ToString(), (await Assert.ThrowsAsync<InvalidOperationException>(() => t.SendTemplate("special", options))).Message);
  }
}
