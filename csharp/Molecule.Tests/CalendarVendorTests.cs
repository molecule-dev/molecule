using System.Collections.Concurrent;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.Extensions.Logging;
using Molecule.Core;

namespace Molecule.Tests;

public class CalendarVendorTests
{
  private sealed record RecordedRequest(
    string Method,
    string RawTarget,
    string? Authorization,
    string? Accept,
    string? ContentType,
    string Body);

  private static JsonElement Elem(object value) =>
    JsonSerializer.SerializeToElement(value, new JsonSerializerOptions(JsonSerializerDefaults.Web));

  private static void AssertJsonEqual(JsonNode? expected, JsonNode? actual, string label)
  {
    var normalized = actual is null ? null : JsonNode.Parse(actual.ToJsonString());
    Assert.True(JsonNode.DeepEquals(expected, normalized), $"{label}:\nexpected: {expected?.ToJsonString()}\nactual:   {normalized?.ToJsonString()}");
  }

  private static async Task<JsonObject> CaptureAsync(Func<Task<JsonElement>> action)
  {
    try
    {
      var value = await action();
      return new JsonObject { ["value"] = JsonNode.Parse(value.GetRawText()) };
    }
    catch (Exception ex)
    {
      return new JsonObject { ["error"] = ex.Message };
    }
  }

  private static void CompareOutcome(JsonObject expected, JsonObject actual, string label)
  {
    if (expected.ContainsKey("error"))
    {
      Assert.Equal(expected["error"]!.GetValue<string>(), actual["error"]?.GetValue<string>());
      return;
    }

    var expVal = expected["value"]!.DeepClone().AsObject();
    var actVal = actual["value"]!.DeepClone().AsObject();

    if (expVal["credentials"] is JsonObject expCreds &&
        actVal["credentials"] is JsonObject actCreds &&
        expCreds["expiresAt"] is JsonValue expExp &&
        actCreds["expiresAt"] is JsonValue actExp)
    {
      Assert.True(Math.Abs(expExp.GetValue<long>() - actExp.GetValue<long>()) < 30_000,
        $"{label} expiresAt drift too large: {expExp} vs {actExp}");
      expCreds.Remove("expiresAt");
      actCreds.Remove("expiresAt");
    }

    AssertJsonEqual(expVal, actVal, label);
  }

  private static void AssertWireMatch(IReadOnlyList<RecordedRequest> expected, IReadOnlyList<RecordedRequest> actual)
  {
    Assert.Equal(expected.Count, actual.Count);
    for (var i = 0; i < expected.Count; i++)
    {
      var e = expected[i];
      var a = actual[i];
      Assert.Equal(e.Method, a.Method);
      Assert.Equal(e.RawTarget, a.RawTarget);
      Assert.Equal(e.Authorization, a.Authorization);
      Assert.Equal(e.Accept, a.Accept);
      Assert.Equal(e.ContentType, a.ContentType);

      if (e.Body.Length > 0)
      {
        AssertJsonEqual(JsonNode.Parse(e.Body), JsonNode.Parse(a.Body), $"wire[{i}] body");
      }
      else
      {
        Assert.Equal("", a.Body);
      }
    }
  }

  private static void AssertSecretsMatch(string packageName, JsonArray expectedDefs)
  {
    var secrets = new Secrets(new Bonds([]), new InstalledBonds([packageName]));
    foreach (var node in expectedDefs)
    {
      var def = node!.AsObject();
      var actual = secrets.GetSecretDefinition(def["key"]!.GetValue<string>());
      Assert.NotNull(actual);
      Assert.Equal(def["description"]!.GetValue<string>(), actual!.Description);
      Assert.Equal(def["required"]!.GetValue<bool>(), actual.Required);
      Assert.Equal(def["helpUrl"]?.GetValue<string>(), actual.HelpUrl);
      Assert.Equal(def["example"]?.GetValue<string>(), actual.Example);
      Assert.Equal(def["default"]?.GetValue<string>(), actual.Default);
    }
  }

  [Fact]
  public async Task PublishedCalendarVendors()
  {
    var recorded = new ConcurrentQueue<RecordedRequest>();
    var builder = WebApplication.CreateSlimBuilder();
    builder.WebHost.UseUrls("http://127.0.0.1:0").ConfigureKestrel(o => o.AddServerHeader = false);
    builder.Logging.ClearProviders();
    await using var server = builder.Build();
    server.Run(async http =>
    {
      var rawTarget = http.Features.Get<IHttpRequestFeature>()!.RawTarget;
      var path = rawTarget.Split('?')[0];
      var auth = http.Request.Headers.Authorization.FirstOrDefault();
      using var reader = new StreamReader(http.Request.Body, Encoding.UTF8);
      var body = await reader.ReadToEndAsync(http.RequestAborted);
      recorded.Enqueue(new RecordedRequest(
        http.Request.Method,
        rawTarget,
        auth,
        http.Request.Headers.Accept.FirstOrDefault(),
        http.Request.ContentType,
        body));

      // Token endpoints
      if (path == "/google-token")
      {
        var req = JsonNode.Parse(body)!.AsObject();
        var rt = req["refresh_token"]?.GetValue<string>();
        http.Response.ContentType = "application/json";
        if (rt == "g-refresh-fail")
        {
          http.Response.StatusCode = 400;
          await http.Response.WriteAsync("{\"error\":\"invalid_grant\",\"error_description\":\"token g-refresh-fail revoked\"}", http.RequestAborted);
          return;
        }
        if (rt == "g-refresh-empty")
        {
          await http.Response.WriteAsync("{\"access_token\":\"\"}", http.RequestAborted);
          return;
        }
        if (rt == "g-refresh-no-exp")
        {
          await http.Response.WriteAsync("{\"access_token\":\"refreshed-g-token\"}", http.RequestAborted);
          return;
        }
        await http.Response.WriteAsync("{\"access_token\":\"refreshed-g-token\",\"expires_in\":3600}", http.RequestAborted);
        return;
      }

      if (path == "/ms-token")
      {
        var req = JsonNode.Parse(body)!.AsObject();
        var rt = req["refresh_token"]?.GetValue<string>();
        http.Response.ContentType = "application/json";
        if (rt == "ms-refresh-empty")
        {
          await http.Response.WriteAsync("{\"access_token\":\"\"}", http.RequestAborted);
          return;
        }
        if (rt == "ms-refresh-rotate")
        {
          await http.Response.WriteAsync("{\"access_token\":\"refreshed-ms-token\",\"refresh_token\":\"ms-refresh-2\",\"expires_in\":3600}", http.RequestAborted);
          return;
        }
        await http.Response.WriteAsync("{\"access_token\":\"refreshed-ms-token\"}", http.RequestAborted);
        return;
      }

      // Google Calendar API
      if (path.StartsWith("/google/", StringComparison.Ordinal))
      {
        if (auth == "Bearer expired-g-401")
        {
          http.Response.StatusCode = 401;
          http.Response.ContentType = "application/json";
          await http.Response.WriteAsync("{\"error\":\"expired-g-401\"}", http.RequestAborted);
          return;
        }
        if (auth == "Bearer forbid-g-403")
        {
          http.Response.StatusCode = 403;
          http.Response.ContentType = "application/json";
          await http.Response.WriteAsync("{\"error\":\"forbid-g-403\"}", http.RequestAborted);
          return;
        }
        if (http.Request.Method == "DELETE")
        {
          http.Response.StatusCode = 204;
          return;
        }
        http.Response.ContentType = "application/json";
        if (path == "/google/users/me/calendarList")
        {
          await http.Response.WriteAsync(JsonSerializer.Serialize(new
          {
            items = new object[]
            {
              new { id = "primary", summary = "Alice", description = "Main", timeZone = "UTC", primary = true, accessRole = "owner" },
              new { id = "team@example.com", summary = "Team", accessRole = "reader" }
            }
          }), http.RequestAborted);
          return;
        }
        if (path == "/google/freeBusy")
        {
          await http.Response.WriteAsync(JsonSerializer.Serialize(new
          {
            calendars = new Dictionary<string, object>
            {
              ["primary"] = new { busy = new[] { new { start = "2026-05-01T10:00:00Z", end = "2026-05-01T11:30:00Z" } } },
              ["team@example.com"] = new { busy = new[] { new { start = "2026-05-01T11:00:00Z", end = "2026-05-01T12:00:00Z" }, new { start = "2026-05-01T15:30:00Z", end = "2026-05-01T16:30:00Z" } } }
            }
          }), http.RequestAborted);
          return;
        }
        if (http.Request.Method == "GET" && path.EndsWith("/events", StringComparison.Ordinal))
        {
          await http.Response.WriteAsync(JsonSerializer.Serialize(new
          {
            items = new object[]
            {
              new
              {
                id = "g-1",
                summary = "Standup",
                description = "Daily",
                location = "Zoom",
                start = new { dateTime = "2026-05-01T10:00:00Z", timeZone = "UTC" },
                end = new { dateTime = "2026-05-01T10:30:00Z", timeZone = "UTC" },
                attendees = new object[]
                {
                  new { email = "a@example.com", displayName = "Alice", optional = false, responseStatus = "accepted" },
                  new { displayName = "NoEmail" }
                },
                status = "confirmed",
                hangoutLink = "https://meet.google.com/abc"
              },
              new
              {
                id = "g-2",
                summary = "Holiday",
                start = new { date = "2026-05-02" },
                end = new { date = "2026-05-03" }
              }
            }
          }), http.RequestAborted);
          return;
        }
        // POST/PATCH event echo
        var inputEvent = JsonNode.Parse(body)!.AsObject();
        inputEvent["id"] = http.Request.Method == "POST" ? "g-created-1" : "evt/1";
        await http.Response.WriteAsync(inputEvent.ToJsonString(), http.RequestAborted);
        return;
      }

      // Microsoft Graph API
      if (path.StartsWith("/ms/", StringComparison.Ordinal))
      {
        if (auth == "Bearer expired-ms-401")
        {
          http.Response.StatusCode = 401;
          http.Response.ContentType = "application/json";
          await http.Response.WriteAsync("{\"error\":\"expired-ms-401\"}", http.RequestAborted);
          return;
        }
        if (auth == "Bearer err-ms-500")
        {
          http.Response.StatusCode = 500;
          http.Response.ContentType = "application/json";
          await http.Response.WriteAsync("{\"error\":\"boom\"}", http.RequestAborted);
          return;
        }
        if (http.Request.Method == "DELETE")
        {
          http.Response.StatusCode = 204;
          return;
        }
        http.Response.ContentType = "application/json";
        if (path == "/ms/me/calendars")
        {
          await http.Response.WriteAsync(JsonSerializer.Serialize(new
          {
            value = new object[]
            {
              new { id = "cal-1", name = "Calendar", description = "Work", isDefaultCalendar = true, canEdit = true },
              new { id = "cal-2", name = "Holidays", isDefaultCalendar = false, canEdit = false }
            }
          }), http.RequestAborted);
          return;
        }
        if (path == "/ms/me/calendar/getSchedule")
        {
          await http.Response.WriteAsync(JsonSerializer.Serialize(new
          {
            value = new object[]
            {
              new
              {
                scheduleId = "alice@contoso.com",
                scheduleItems = new object[]
                {
                  new { status = "free", start = new { dateTime = "2026-05-01T09:00:00", timeZone = "UTC" }, end = new { dateTime = "2026-05-01T10:00:00", timeZone = "UTC" } },
                  new { status = "busy", start = new { dateTime = "2026-05-01T10:00:00", timeZone = "UTC" }, end = new { dateTime = "2026-05-01T12:00:00", timeZone = "UTC" } }
                }
              },
              new
              {
                scheduleItems = new object[]
                {
                  new { status = "tentative", start = new { dateTime = "2026-05-01T14:00:00+00:00", timeZone = "UTC" }, end = new { dateTime = "2026-05-01T15:30:00+00:00", timeZone = "UTC" } }
                }
              }
            }
          }), http.RequestAborted);
          return;
        }
        if (http.Request.Method == "GET" && path.EndsWith("/calendarView", StringComparison.Ordinal))
        {
          await http.Response.WriteAsync(JsonSerializer.Serialize(new
          {
            value = new object[]
            {
              new
              {
                id = "m-1",
                subject = "Architecture",
                body = new { contentType = "text", content = "Deep dive" },
                location = new { displayName = "Conf 2" },
                start = new { dateTime = "2026-05-01T10:00:00", timeZone = "UTC" },
                end = new { dateTime = "2026-05-01T11:00:00", timeZone = "UTC" },
                isAllDay = false,
                showAs = "busy",
                attendees = new object[]
                {
                  new { type = "required", emailAddress = new { address = "x@contoso.com", name = "X" }, status = new { response = "accepted" } },
                  new { type = "optional", emailAddress = new { address = "y@contoso.com" }, status = new { response = "tentative" } },
                  new { type = "required", emailAddress = new { name = "MissingEmail" } }
                },
                onlineMeeting = new { joinUrl = "https://teams.microsoft.com/l/meetup" }
              },
              new
              {
                id = "m-2",
                subject = "PTO",
                bodyPreview = "Out of office",
                start = new { dateTime = "2026-05-04T00:00:00", timeZone = "UTC" },
                end = new { dateTime = "2026-05-05T00:00:00", timeZone = "UTC" },
                isAllDay = true,
                showAs = "oof",
                attendees = Array.Empty<object>(),
                onlineMeetingUrl = "https://teams.microsoft.com/legacy"
              },
              new
              {
                id = "m-3",
                subject = "Hold",
                start = new { dateTime = "2026-05-01T12:00:00-05:00", timeZone = "America/Chicago" },
                end = new { dateTime = "2026-05-01T13:00:00-05:00", timeZone = "America/Chicago" },
                showAs = "workingElsewhere"
              }
            }
          }), http.RequestAborted);
          return;
        }
        var msEvent = JsonNode.Parse(body)!.AsObject();
        msEvent["id"] = http.Request.Method == "POST" ? "ms-created-1" : "ms-evt-1";
        await http.Response.WriteAsync(msEvent.ToJsonString(), http.RequestAborted);
        return;
      }

      http.Response.StatusCode = 404;
    });

    await server.StartAsync();
    var baseUrl = server.Urls.Single().TrimEnd('/');

    var expected = JsonNode.Parse(await Published.Run(
      "calendar-vendors.mjs",
      JsonSerializer.Serialize(new { baseUrl })))!.AsObject();

    var nodeWire = new List<RecordedRequest>();
    while (recorded.TryDequeue(out var req)) nodeWire.Add(req);

    using var client = new HttpClient();

    // 1. Google Calendar
    var expGoogle = expected["google"]!.AsObject();
    var google = new GoogleCalendarProvider(
      client,
      new GoogleCalendarOptions(
        ClientId: "g-client-id",
        ClientSecret: "g-client-secret",
        ApiBaseUrl: $"{baseUrl}/google",
        TokenUrl: $"{baseUrl}/google-token"),
      env: _ => null);
    var googleNoClient = new GoogleCalendarProvider(
      client,
      new GoogleCalendarOptions(
        ClientId: "",
        ClientSecret: "",
        ApiBaseUrl: $"{baseUrl}/google",
        TokenUrl: $"{baseUrl}/google-token"),
      env: _ => null);

    var gCreds = Elem(new { accessToken = "valid-g-token", refreshToken = "g-refresh-1" });

    CompareOutcome(expGoogle["listCalendars"]!.AsObject(), await CaptureAsync(() => google.ListCalendars(gCreds)), "google listCalendars");
    CompareOutcome(expGoogle["listEvents"]!.AsObject(), await CaptureAsync(() => google.ListEvents(gCreds, "alice@example.com", Elem(new
    {
      timeMin = "2026-05-01T00:00:00Z",
      timeMax = "2026-05-02T00:00:00Z",
      maxResults = 10,
      orderBy = "startTime"
    }))), "google listEvents");
    CompareOutcome(expGoogle["createTimed"]!.AsObject(), await CaptureAsync(() => google.CreateEvent(gCreds, "primary", Elem(new
    {
      summary = "Design Sync",
      description = "Review wireframes",
      location = "Room A",
      start = "2026-05-01T14:00:00Z",
      end = "2026-05-01T15:00:00Z",
      timeZone = "America/New_York",
      attendees = new[] { new { email = "bob@example.com", displayName = "Bob", optional = true } },
      status = "confirmed"
    }))), "google createTimed");
    CompareOutcome(expGoogle["createAllDay"]!.AsObject(), await CaptureAsync(() => google.CreateEvent(gCreds, "primary", Elem(new
    {
      summary = "Offsite",
      start = "2026-05-03",
      end = "2026-05-04",
      allDay = true
    }))), "google createAllDay");
    CompareOutcome(expGoogle["updateEvent"]!.AsObject(), await CaptureAsync(() => google.UpdateEvent(gCreds, "primary", "evt/1", Elem(new
    {
      summary = "Design Sync Updated"
    }))), "google updateEvent");
    CompareOutcome(expGoogle["deleteEvent"]!.AsObject(), await CaptureAsync(() => google.DeleteEvent(gCreds, "primary", "evt/1")), "google deleteEvent");
    CompareOutcome(expGoogle["findFreeSlots"]!.AsObject(), await CaptureAsync(() => google.FindFreeSlots(gCreds, ["primary", "team@example.com"], Elem(new
    {
      timeMin = "2026-05-01T09:00:00Z",
      timeMax = "2026-05-01T17:00:00Z",
      durationMinutes = 60,
      timeZone = "UTC"
    }))), "google findFreeSlots");
    CompareOutcome(expGoogle["proactiveRefresh"]!.AsObject(), await CaptureAsync(() => google.ListCalendars(Elem(new
    {
      accessToken = "stale-g",
      refreshToken = "g-refresh-ok",
      expiresAt = 1000
    }))), "google proactiveRefresh");
    CompareOutcome(expGoogle["reactive401Refresh"]!.AsObject(), await CaptureAsync(() => google.ListCalendars(Elem(new
    {
      accessToken = "expired-g-401",
      refreshToken = "g-refresh-no-exp"
    }))), "google reactive401Refresh");
    CompareOutcome(expGoogle["error403"]!.AsObject(), await CaptureAsync(() => google.ListCalendars(Elem(new
    {
      accessToken = "forbid-g-403",
      refreshToken = "g-refresh-1"
    }))), "google error403");
    CompareOutcome(expGoogle["errorMissingClientOn401"]!.AsObject(), await CaptureAsync(() => googleNoClient.ListCalendars(Elem(new
    {
      accessToken = "expired-g-401",
      refreshToken = "g-refresh-ok"
    }))), "google errorMissingClientOn401");
    CompareOutcome(expGoogle["errorRefreshFailOn401"]!.AsObject(), await CaptureAsync(() => google.ListCalendars(Elem(new
    {
      accessToken = "expired-g-401",
      refreshToken = "g-refresh-fail"
    }))), "google errorRefreshFailOn401");
    CompareOutcome(expGoogle["errorEmptyTokenProactive"]!.AsObject(), await CaptureAsync(() => google.ListCalendars(Elem(new
    {
      accessToken = "stale",
      refreshToken = "g-refresh-empty",
      expiresAt = 1000
    }))), "google errorEmptyTokenProactive");

    var expSlotsCases = expGoogle["computeFreeSlotsCases"]!.AsArray();
    AssertJsonEqual(expSlotsCases[0], GoogleCalendarProvider.ComputeFreeSlots(
    [
      ("2026-05-01T10:00:00Z", "2026-05-01T11:30:00Z"),
      ("2026-05-01T11:00:00Z", "2026-05-01T12:00:00Z"),
      ("2026-05-01T08:00:00Z", "2026-05-01T09:15:00Z")
    ], "2026-05-01T09:00:00Z", "2026-05-01T14:00:00Z", 45), "computeFreeSlots[0]");
    AssertJsonEqual(expSlotsCases[1], GoogleCalendarProvider.ComputeFreeSlots([], "2026-05-01T14:00:00Z", "2026-05-01T09:00:00Z", 30), "computeFreeSlots[1]");
    AssertJsonEqual(expSlotsCases[2], GoogleCalendarProvider.ComputeFreeSlots([], "2026-05-01T09:00:00Z", "2026-05-01T14:00:00Z", 0), "computeFreeSlots[2]");

    AssertSecretsMatch("@molecule/api-calendar-google", expGoogle["secrets"]!.AsArray());

    // 2. Microsoft Calendar
    var expMs = expected["microsoft"]!.AsObject();
    var ms = new MicrosoftCalendarProvider(
      client,
      new MicrosoftCalendarOptions(
        ClientId: "ms-client-id",
        ClientSecret: "ms-client-secret",
        ApiBaseUrl: $"{baseUrl}/ms",
        TokenUrl: $"{baseUrl}/ms-token"),
      env: _ => null);
    var msNoSecret = new MicrosoftCalendarProvider(
      client,
      new MicrosoftCalendarOptions(
        ClientId: "ms-client-id",
        ClientSecret: "",
        ApiBaseUrl: $"{baseUrl}/ms",
        TokenUrl: $"{baseUrl}/ms-token"),
      env: _ => null);

    var msCreds = Elem(new { accessToken = "valid-ms-token", refreshToken = "ms-refresh-1" });

    CompareOutcome(expMs["listCalendars"]!.AsObject(), await CaptureAsync(() => ms.ListCalendars(msCreds)), "ms listCalendars");
    CompareOutcome(expMs["listEventsDefault"]!.AsObject(), await CaptureAsync(() => ms.ListEvents(msCreds, "cal-1", Elem(new
    {
      timeMin = "2026-05-01T00:00:00Z",
      timeMax = "2026-05-02T00:00:00Z",
      maxResults = 25
    }))), "ms listEventsDefault");
    CompareOutcome(expMs["listEventsUpdated"]!.AsObject(), await CaptureAsync(() => ms.ListEvents(msCreds, "cal-1", Elem(new
    {
      timeMin = "2026-05-01T00:00:00Z",
      timeMax = "2026-05-02T00:00:00Z",
      orderBy = "updated"
    }))), "ms listEventsUpdated");
    CompareOutcome(expMs["createTimed"]!.AsObject(), await CaptureAsync(() => ms.CreateEvent(msCreds, "cal-1", Elem(new
    {
      summary = "Sprint Plan",
      description = "Backlog triage",
      location = "Teams",
      start = "2026-05-01T10:00:00",
      end = "2026-05-01T11:00:00",
      timeZone = "America/Chicago",
      attendees = new object[]
      {
        new { email = "carol@example.com", displayName = "Carol", optional = false },
        new { email = "dave@example.com", optional = true }
      },
      status = "confirmed"
    }))), "ms createTimed");
    CompareOutcome(expMs["createAllDay"]!.AsObject(), await CaptureAsync(() => ms.CreateEvent(msCreds, "cal-1", Elem(new
    {
      summary = "Company Holiday",
      start = "2026-05-05",
      end = "2026-05-06",
      allDay = true
    }))), "ms createAllDay");
    CompareOutcome(expMs["updateEvent"]!.AsObject(), await CaptureAsync(() => ms.UpdateEvent(msCreds, "cal-1", "ms-evt-1", Elem(new
    {
      summary = "Sprint Plan v2"
    }))), "ms updateEvent");
    CompareOutcome(expMs["deleteEvent"]!.AsObject(), await CaptureAsync(() => ms.DeleteEvent(msCreds, "cal-1", "ms-evt-1")), "ms deleteEvent");
    CompareOutcome(expMs["findFreeSlots"]!.AsObject(), await CaptureAsync(() => ms.FindFreeSlots(msCreds, ["alice@contoso.com", "bob@contoso.com"], Elem(new
    {
      timeMin = "2026-05-01T09:00:00Z",
      timeMax = "2026-05-01T17:00:00Z",
      durationMinutes = 60,
      timeZone = "UTC"
    }))), "ms findFreeSlots");
    CompareOutcome(expMs["proactiveRefreshRotated"]!.AsObject(), await CaptureAsync(() => ms.ListCalendars(Elem(new
    {
      accessToken = "stale-ms",
      refreshToken = "ms-refresh-rotate",
      expiresAt = 1000
    }))), "ms proactiveRefreshRotated");
    CompareOutcome(expMs["reactive401RefreshKeepRt"]!.AsObject(), await CaptureAsync(() => ms.ListCalendars(Elem(new
    {
      accessToken = "expired-ms-401",
      refreshToken = "ms-refresh-keep"
    }))), "ms reactive401RefreshKeepRt");
    CompareOutcome(expMs["error500"]!.AsObject(), await CaptureAsync(() => ms.ListCalendars(Elem(new
    {
      accessToken = "err-ms-500",
      refreshToken = "ms-refresh-1"
    }))), "ms error500");
    CompareOutcome(expMs["errorMissingSecretOn401"]!.AsObject(), await CaptureAsync(() => msNoSecret.ListCalendars(Elem(new
    {
      accessToken = "expired-ms-401",
      refreshToken = "ms-refresh-keep"
    }))), "ms errorMissingSecretOn401");
    CompareOutcome(expMs["errorEmptyTokenProactive"]!.AsObject(), await CaptureAsync(() => ms.ListCalendars(Elem(new
    {
      accessToken = "stale",
      refreshToken = "ms-refresh-empty",
      expiresAt = 1000
    }))), "ms errorEmptyTokenProactive");

    AssertSecretsMatch("@molecule/api-calendar-microsoft", expMs["secrets"]!.AsArray());

    var csharpWire = new List<RecordedRequest>();
    while (recorded.TryDequeue(out var req)) csharpWire.Add(req);
    AssertWireMatch(nodeWire, csharpWire);
  }
}
