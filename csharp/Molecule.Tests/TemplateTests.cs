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
    var sampleDate = DateTimeOffset.Parse("2026-04-25T10:37:42.000Z");
    var richValues = new Dictionary<string, object?> { { "s", "ok" }, { "n", 42 }, { "f", 3.5 }, { "b", true }, { "bf", false }, { "d", sampleDate } };
    List<object?> trace =
    [
      i.HasProvider(),
      i.T("missing", new Dictionary<string, string> { { "x", "one" } }, "{{ x }} {{ two }}"),
      i.T("missing", defaultValue: ""),
      i.T("rich", richValues, "{{s}}|{{n}}|{{f}}|{{b}}|{{bf}}|{{d}}"),
      i.HasProvider(),
    ];
    var p = i.GetProvider();
    trace.AddRange([i.HasProvider(), i.GetLocale()]);
    i.AddLocale(new("ar-EG", "Arabic"));
    i.AddTranslations("en", new JsonObject { ["hello"] = "Hello {{name}}", ["nested"] = new JsonObject { ["item"] = "first" }, ["nested.item"] = "literal" });
    i.AddTranslations("ar-EG", new JsonObject { ["greet"] = "مرحبا {{ name }}", ["more"] = new JsonObject { ["a"] = "first" } }, "group");
    i.AddTranslations("ar-EG", new JsonObject { ["more"] = new JsonObject { ["b"] = "second" } }, "group");
    i.AddTranslations("en", new JsonObject { ["safe"] = new JsonObject { ["a"] = "1" } });
    i.AddTranslations("en", JsonNode.Parse("""{"__proto__":{"polluted":"yes"},"constructor":{"x":"y"},"prototype":{"z":"w"},"safe":{"ok":"fine","__proto__":{"bad":"no"}}}""")!.AsObject());
    trace.AddRange([null, i.T("safe.ok"), p.Exists("__proto__.polluted"), p.Exists("constructor.x"), p.Exists("prototype.z"), p.Exists("safe.__proto__.bad")]);
    i.SetLocale("ar-EG");
    trace.AddRange([p.GetLocales(), p.GetDirection(), p.Exists("hello"), p.Exists("group.greet")]);
    foreach (var key in new[] { "hello", "nested.item", "group.greet", "group.more.a", "group.more.b", "missing" })
      trace.Add(i.T(key, new Dictionary<string, string> { { "name", "test" } }));
    trace.Add(i.T("missing", defaultValue: ""));
    trace.Add(i.T("rich", richValues, "{{s}}|{{n}}|{{f}}|{{b}}|{{bf}}|{{d}}"));
    trace.Add(Assert.Throws<InvalidOperationException>(() => i.SetLocale("unknown")).Message);
    i.RegisterLocaleModule("@molecule/api-locales-user");
    foreach (var locale in new[] { "en", "es", "ar", "de", "zh-TW" }) trace.Add(i.T("user.error.invalidToken", locale: locale));
    i.SetLocale("en");
    Compare(expected["trace"], trace);

    List<object> formats = [];
    foreach (var loc in new[] { "en", "fr", "de", "es", "ar", "ja", "zh-TW" })
    {
      i.AddLocale(new(loc, loc));
      i.SetLocale(loc);
      var nowMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
      formats.Add(new
      {
        locale = loc,
        numDef = i.FormatNumber(1234.56),
        numCur = i.FormatNumber(1234.5, new(Style: "currency", Currency: "USD")),
        numCurNeg = i.FormatNumber(-1234.5, new(Style: "currency", Currency: "USD")),
        numJpy = i.FormatNumber(1234.5, new(Style: "currency", Currency: "JPY")),
        numCurMax0 = i.FormatNumber(1234.5, new(Style: "currency", Currency: "USD", MaximumFractionDigits: 0)),
        numPct = i.FormatNumber(0.256, new(Style: "percent")),
        numGrpTrue = i.FormatNumber(1234, new(UseGrouping: true)),
        numGrpFalse = i.FormatNumber(1234, new(UseGrouping: false)),
        numFrac = i.FormatNumber(5.1, new(MinimumFractionDigits: 2, MaximumFractionDigits: 4)),
        numUnit = i.FormatNumber(42.5, new(Style: "unit", Unit: "kilometer")),
        numNaN = i.FormatNumber(double.NaN),
        numInf = i.FormatNumber(double.PositiveInfinity),
        numNegInf = i.FormatNumber(double.NegativeInfinity),
        dateDef = i.FormatDate(sampleDate),
        dateIso = i.FormatDate("2026-04-25T10:37:42.000Z"),
        dateMs = i.FormatDate(sampleDate.ToUnixTimeMilliseconds()),
        dateShort = i.FormatDate(sampleDate, new(DateStyle: "short")),
        dateMed = i.FormatDate(sampleDate, new(DateStyle: "medium")),
        dateLong = i.FormatDate(sampleDate, new(DateStyle: "long")),
        dateFull = i.FormatDate(sampleDate, new(DateStyle: "full")),
        timeShort = i.FormatDate(sampleDate, new(TimeStyle: "short")),
        dateTime = i.FormatDate(sampleDate, new(DateStyle: "medium", TimeStyle: "short")),
        dateRel = i.FormatDate(DateTimeOffset.FromUnixTimeMilliseconds(nowMs - 2L * 3_600_000), new(Relative: true)),
        dateBad = i.FormatDate("not-a-date"),
        dateNaN = i.FormatDate(double.NaN),
        relAutoSec = i.FormatRelativeTime(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() - 25_000L),
        relAutoMin = i.FormatRelativeTime(nowMs + 3L * 60_000),
        relAutoHour = i.FormatRelativeTime(nowMs - 2L * 3_600_000),
        relAutoDayPast = i.FormatRelativeTime(nowMs - 86_430_000L),
        relAutoDayFuture = i.FormatRelativeTime(nowMs + 86_430_000L),
        relAutoMonth = i.FormatRelativeTime(nowMs - 3L * 2_592_000_000),
        relAutoYear = i.FormatRelativeTime(nowMs + 2L * 31_536_000_000),
        relUnitDay0 = i.FormatRelativeTime(nowMs, new("day")),
        relUnitHours = i.FormatRelativeTime(nowMs - 2L * 3_600_000, new("hours")),
        relUnitWeek = i.FormatRelativeTime(nowMs - 2L * 604_800_000, new("week")),
        relNaN = i.FormatRelativeTime(double.NaN),
        listConj = p.FormatList(["A", "B", "C"], new("conjunction")),
        listDisj = p.FormatList(["A", "B", "C"], new("disjunction")),
        listUnit = p.FormatList(["A", "B", "C"], new("unit")),
        listTwo = p.FormatList(["A", "I"]),
        listOne = p.FormatList(["A"]),
        listEmpty = p.FormatList([]),
        plural = new[] { 0d, 1d, 2d, 5d, double.NaN, double.PositiveInfinity }.Select(n => Translation.GetPluralForm(n, loc)).ToArray(),
      });
    }
    i.SetLocale("en");
    Compare(expected["formats"], formats);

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
