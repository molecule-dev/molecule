using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Molecule.Core.Delegates;

namespace Molecule.Core;

internal sealed class DirectHttpProvider(HttpClient client) : IHttpProvider
{
  public async Task<HttpResult> Request(string url, JsonObject? options = null, CancellationToken cancel = default)
  {
    options ??= new();
    var full = (options["baseURL"]?.ToString() ?? "") + url;
    if (options["params"] is JsonObject { Count: > 0 } query)
    {
      var parts = new List<string>();
      foreach (var pair in query)
      {
        if (pair.Value is null) continue;
        var valStr = pair.Value is JsonValue v && v.GetValueKind() == JsonValueKind.String
          ? v.GetValue<string>()
          : pair.Value.ToJsonString(ChannelHelpers.JsonOptions);
        parts.Add(NativeHttpProvider.Encode(pair.Key) + "=" + NativeHttpProvider.Encode(valStr));
      }
      if (parts.Count > 0)
      {
        full += (full.Contains('?') ? "&" : "?") + string.Join("&", parts);
      }
    }

    var info = new RequestInfo(full);
    var method = options["method"]?.ToString() ?? "GET";
    using var request = new HttpRequestMessage(new HttpMethod(method), full);

    var headerMap = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
    if (options["headers"] is JsonObject headers)
    {
      foreach (var (key, v) in headers)
      {
        if (v is not null) headerMap[key] = v.GetValueKind() == JsonValueKind.String ? v.GetValue<string>() : v.ToJsonString();
      }
    }

    if (options.TryGetPropertyValue("body", out var body) && body is not null)
    {
      if (body is JsonObject or JsonArray)
      {
        var jsonText = body.ToJsonString(ChannelHelpers.JsonOptions);
        request.Content = new ByteArrayContent(Encoding.UTF8.GetBytes(jsonText));
        if (!headerMap.ContainsKey("content-type"))
        {
          headerMap["Content-Type"] = "application/json";
        }
      }
      else if (body is JsonValue val && val.TryGetValue<string>(out var text))
      {
        request.Content = new ByteArrayContent(Encoding.UTF8.GetBytes(text));
      }
    }

    foreach (var (key, value) in headerMap)
    {
      if (request.Headers.TryAddWithoutValidation(key, value)) continue;
      if (request.Content == null) continue;
      request.Content.Headers.Remove(key);
      request.Content.Headers.TryAddWithoutValidation(key, value);
    }

    using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancel);
    var ms = options["timeout"]?.GetValue<int>() ?? 0;
    if (ms > 0) timeout.CancelAfter(ms);

    HttpResponseMessage response;
    try
    {
      response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
    }
    catch (OperationCanceledException) when (ms > 0 && !cancel.IsCancellationRequested)
    {
      throw new HttpFailure($"Request timed out after {ms}ms", info, timeout: true);
    }

    using (response)
    {
      var status = (int)response.StatusCode;
      JsonNode? data = null;
      if (options["responseType"]?.ToString() == "text")
      {
        data = JsonValue.Create(await response.Content.ReadAsStringAsync(timeout.Token));
      }
      else if (status != 204 && response.Content.Headers.ContentLength != 0)
      {
        var bytes = await response.Content.ReadAsByteArrayAsync(timeout.Token);
        if (bytes.Length > 0)
        {
          try { data = JsonNode.Parse(bytes); }
          catch (JsonException) { data = null; }
        }
      }
      var fields = response.Headers.Concat(response.Content.Headers)
        .ToDictionary(p => p.Key.ToLowerInvariant(), p => string.Join(", ", p.Value));
      var result = new HttpResult(status, response.ReasonPhrase ?? "", fields, data, info);
      if (!response.IsSuccessStatusCode)
      {
        throw new HttpFailure($"HTTP {status}: {response.ReasonPhrase}", info, result);
      }
      return result;
    }
  }
}

public static class CalendarMath
{
  public static JsonArray ComputeFreeSlots(
    IEnumerable<(string Start, string End)> busyBlocks,
    string windowStart,
    string windowEnd,
    double durationMinutes)
  {
    if (!ChannelHelpers.TryParseJsDate(windowStart, out var startDto) ||
        !ChannelHelpers.TryParseJsDate(windowEnd, out var endDto))
    {
      return [];
    }

    double start = startDto.ToUnixTimeMilliseconds();
    double end = endDto.ToUnixTimeMilliseconds();
    double durationMs = durationMinutes * 60_000.0;

    if (!double.IsFinite(start) || !double.IsFinite(end) || end <= start || !double.IsFinite(durationMs) || durationMs <= 0)
    {
      return [];
    }

    var normalized = new List<(double Start, double End)>();
    foreach (var block in busyBlocks)
    {
      if (!ChannelHelpers.TryParseJsDate(block.Start, out var bStartDto) ||
          !ChannelHelpers.TryParseJsDate(block.End, out var bEndDto))
      {
        continue;
      }
      double bStart = bStartDto.ToUnixTimeMilliseconds();
      double bEnd = bEndDto.ToUnixTimeMilliseconds();
      if (!double.IsFinite(bStart) || !double.IsFinite(bEnd) || bEnd <= bStart) continue;
      double clampedStart = Math.Max(bStart, start);
      double clampedEnd = Math.Min(bEnd, end);
      if (clampedEnd > clampedStart) normalized.Add((clampedStart, clampedEnd));
    }

    normalized.Sort((a, b) => a.Start.CompareTo(b.Start));

    var merged = new List<(double Start, double End)>();
    foreach (var block in normalized)
    {
      if (merged.Count > 0 && block.Start <= merged[^1].End)
      {
        var last = merged[^1];
        merged[^1] = (last.Start, Math.Max(last.End, block.End));
      }
      else
      {
        merged.Add(block);
      }
    }

    var freeSlots = new JsonArray();
    double cursor = start;
    foreach (var block in merged)
    {
      if (block.Start - cursor >= durationMs)
      {
        freeSlots.Add(new JsonObject
        {
          ["start"] = WireFormat.Iso(DateTimeOffset.FromUnixTimeMilliseconds((long)cursor)),
          ["end"] = WireFormat.Iso(DateTimeOffset.FromUnixTimeMilliseconds((long)block.Start))
        });
      }
      cursor = Math.Max(cursor, block.End);
    }

    if (end - cursor >= durationMs)
    {
      freeSlots.Add(new JsonObject
      {
        ["start"] = WireFormat.Iso(DateTimeOffset.FromUnixTimeMilliseconds((long)cursor)),
        ["end"] = WireFormat.Iso(DateTimeOffset.FromUnixTimeMilliseconds((long)end))
      });
    }

    return freeSlots;
  }
}

public sealed record GoogleCalendarOptions(
  string? ClientId = null,
  string? ClientSecret = null,
  string? ApiBaseUrl = null,
  string? TokenUrl = null,
  int TimeoutMs = 15000);

public sealed class GoogleCalendarProvider(
  IHttpProvider http,
  GoogleCalendarOptions? options = null,
  TimeProvider? clock = null,
  ILogSink? logger = null,
  Func<string, string?>? env = null) : ICalendarProvider
{
  private const string DefaultApiBaseUrl = "https://www.googleapis.com/calendar/v3";
  private const string DefaultTokenUrl = "https://oauth2.googleapis.com/token";

  private readonly string apiBaseUrl = options?.ApiBaseUrl ?? DefaultApiBaseUrl;
  private readonly string tokenUrl = options?.TokenUrl ?? DefaultTokenUrl;
  private readonly int timeoutMs = options?.TimeoutMs ?? 15000;
  private readonly TimeProvider time = clock ?? TimeProvider.System;
  private readonly Func<string, string?> getEnv = env ?? Environment.GetEnvironmentVariable;

  public GoogleCalendarProvider(
    HttpClient client,
    GoogleCalendarOptions? options = null,
    TimeProvider? clock = null,
    ILogSink? logger = null,
    Func<string, string?>? env = null)
    : this(new DirectHttpProvider(client), options, clock, logger, env) { }

  public static JsonArray ComputeFreeSlots(
    IEnumerable<(string Start, string End)> busyBlocks,
    string windowStart,
    string windowEnd,
    double durationMinutes) =>
    CalendarMath.ComputeFreeSlots(busyBlocks, windowStart, windowEnd, durationMinutes);

  private string GetClientId()
  {
    var id = options?.ClientId ?? getEnv("OAUTH_GOOGLE_CLIENT_ID");
    if (string.IsNullOrEmpty(id))
      throw new InvalidOperationException("Google Calendar bond is missing OAUTH_GOOGLE_CLIENT_ID (or clientId option).");
    return id;
  }

  private string GetClientSecret()
  {
    var secret = options?.ClientSecret ?? getEnv("OAUTH_GOOGLE_CLIENT_SECRET");
    if (string.IsNullOrEmpty(secret))
      throw new InvalidOperationException("Google Calendar bond is missing OAUTH_GOOGLE_CLIENT_SECRET (or clientSecret option).");
    return secret;
  }

  private static InvalidOperationException SanitizeError(string scope, Exception error)
  {
    var parts = new List<string> { $"Google Calendar {scope} failed" };
    if (error is HttpFailure httpError)
    {
      if (httpError.Response is { } resp) parts.Add($"status={resp.Status}");
      if (!string.IsNullOrEmpty(httpError.Code)) parts.Add($"code={httpError.Code}");
    }
    return new InvalidOperationException(string.Join(" ", parts));
  }

  private static bool IsUnauthorized(Exception error) => error is HttpFailure { Response.Status: 401 };

  private async Task<JsonObject> RefreshAccessToken(string refreshToken)
  {
    var clientId = GetClientId();
    var clientSecret = GetClientSecret();
    try
    {
      var response = await http.Post(
        tokenUrl,
        new JsonObject
        {
          ["client_id"] = clientId,
          ["client_secret"] = clientSecret,
          ["refresh_token"] = refreshToken,
          ["grant_type"] = "refresh_token"
        },
        new JsonObject
        {
          ["headers"] = new JsonObject { ["accept"] = "application/json" },
          ["timeout"] = timeoutMs
        });

      var accessToken = response.Data?["access_token"]?.GetValueKind() == JsonValueKind.String
        ? response.Data["access_token"]!.GetValue<string>()
        : null;
      if (string.IsNullOrEmpty(accessToken))
        throw new InvalidOperationException("Google Calendar token refresh failed: empty access_token in response");

      var refreshed = new JsonObject
      {
        ["accessToken"] = accessToken,
        ["refreshToken"] = refreshToken
      };
      if (response.Data?["expires_in"] is JsonValue expVal &&
          expVal.GetValueKind() == JsonValueKind.Number &&
          expVal.TryGetValue<double>(out var expiresIn))
      {
        refreshed["expiresAt"] = time.GetUtcNow().ToUnixTimeMilliseconds() + (long)(expiresIn * 1000);
      }
      return refreshed;
    }
    catch (InvalidOperationException ex) when (ex.Message.StartsWith("Google Calendar token refresh", StringComparison.Ordinal))
    {
      throw;
    }
    catch (Exception ex)
    {
      throw SanitizeError("token refresh", ex);
    }
  }

  private JsonObject AuthedOptions(string accessToken, JsonObject? extraHeaders = null, JsonObject? queryParams = null)
  {
    var headers = new JsonObject { ["accept"] = "application/json" };
    if (extraHeaders != null)
    {
      foreach (var pair in extraHeaders) headers[pair.Key] = pair.Value?.DeepClone();
    }
    headers["authorization"] = "Bearer " + accessToken;

    var opts = new JsonObject
    {
      ["headers"] = headers,
      ["timeout"] = timeoutMs
    };
    if (queryParams != null) opts["params"] = queryParams;
    return opts;
  }

  private async Task<(JsonNode? Data, JsonObject? Refreshed)> WithAuth(
    string scope,
    JsonElement credentials,
    Func<string, Task<HttpResult>> call)
  {
    var accessToken = ChannelHelpers.GetString(credentials, "accessToken") ?? "";
    var refreshToken = ChannelHelpers.GetString(credentials, "refreshToken") ?? "";
    JsonObject? refreshedCreds = null;
    var refreshed = false;

    if (ChannelHelpers.TryGetDouble(credentials, "expiresAt", out var expiresAt) &&
        expiresAt <= time.GetUtcNow().ToUnixTimeMilliseconds())
    {
      refreshedCreds = await RefreshAccessToken(refreshToken);
      accessToken = refreshedCreds["accessToken"]!.GetValue<string>();
      refreshed = true;
    }

    try
    {
      var response = await call(accessToken);
      return (response.Data, refreshed ? refreshedCreds : null);
    }
    catch (Exception error)
    {
      if (!IsUnauthorized(error) || refreshed)
      {
        var safe = SanitizeError(scope, error);
        logger?.Error($"Google Calendar {scope} failed", safe);
        throw safe;
      }

      try
      {
        refreshedCreds = await RefreshAccessToken(refreshToken);
        var response = await call(refreshedCreds["accessToken"]!.GetValue<string>());
        return (response.Data, refreshedCreds);
      }
      catch (Exception retryError)
      {
        if (retryError.Message.StartsWith("Google Calendar bond is missing ", StringComparison.Ordinal))
        {
          logger?.Error($"Google Calendar {scope} failed", retryError);
          throw;
        }
        var safe = SanitizeError(scope, retryError);
        logger?.Error($"Google Calendar {scope} failed", safe);
        throw safe;
      }
    }
  }

  private static JsonElement WrapResult(JsonNode? data, JsonObject? refreshed, bool includeData = true)
  {
    var result = new JsonObject();
    if (includeData) result["data"] = data;
    if (refreshed != null) result["credentials"] = refreshed;
    return ChannelHelpers.ToElement(result);
  }

  private static JsonObject FromGoogleEvent(JsonObject raw)
  {
    var startObj = raw["start"] as JsonObject;
    var endObj = raw["end"] as JsonObject;
    var startDate = startObj?["date"]?.GetValueKind() == JsonValueKind.String ? startObj["date"]!.GetValue<string>() : null;
    var startDateTime = startObj?["dateTime"]?.GetValueKind() == JsonValueKind.String ? startObj["dateTime"]!.GetValue<string>() : null;
    var endDate = endObj?["date"]?.GetValueKind() == JsonValueKind.String ? endObj["date"]!.GetValue<string>() : null;
    var endDateTime = endObj?["dateTime"]?.GetValueKind() == JsonValueKind.String ? endObj["dateTime"]!.GetValue<string>() : null;

    var allDay = !string.IsNullOrEmpty(startDate) && string.IsNullOrEmpty(startDateTime);
    var start = startDateTime ?? startDate ?? "";
    var end = endDateTime ?? endDate ?? "";
    var timeZone = (startObj?["timeZone"] ?? endObj?["timeZone"])?.GetValueKind() == JsonValueKind.String
      ? (startObj?["timeZone"] ?? endObj?["timeZone"])!.GetValue<string>()
      : null;

    var ev = new JsonObject();
    if (raw["id"] is { } idNode) ev["id"] = idNode.DeepClone();
    ev["summary"] = raw["summary"]?.GetValueKind() == JsonValueKind.String ? raw["summary"]!.GetValue<string>() : "";
    if (raw["description"] is { } descNode) ev["description"] = descNode.DeepClone();
    if (raw["location"] is { } locNode) ev["location"] = locNode.DeepClone();
    ev["start"] = start;
    ev["end"] = end;
    if (timeZone != null) ev["timeZone"] = timeZone;
    ev["allDay"] = allDay;

    if (raw["attendees"] is JsonArray rawAtts)
    {
      var attendees = new JsonArray();
      foreach (var item in rawAtts)
      {
        if (item is not JsonObject a) continue;
        var email = a["email"]?.GetValueKind() == JsonValueKind.String ? a["email"]!.GetValue<string>() : null;
        if (string.IsNullOrEmpty(email)) continue;
        var att = new JsonObject { ["email"] = email };
        if (a["displayName"] is { } dn) att["displayName"] = dn.DeepClone();
        if (a["optional"] is { } opt) att["optional"] = opt.DeepClone();
        if (a["responseStatus"] is { } rs) att["responseStatus"] = rs.DeepClone();
        attendees.Add(att);
      }
      ev["attendees"] = attendees;
    }

    if (raw["status"] is { } statusNode) ev["status"] = statusNode.DeepClone();
    if (raw["hangoutLink"] is { } linkNode) ev["hangoutLink"] = linkNode.DeepClone();
    ev["metadata"] = raw.DeepClone();
    return ev;
  }

  private static JsonObject ToGoogleEvent(JsonElement ev)
  {
    var payload = new JsonObject();
    if (ChannelHelpers.GetString(ev, "summary") is { } summary) payload["summary"] = summary;
    if (ChannelHelpers.GetString(ev, "description") is { } desc) payload["description"] = desc;
    if (ChannelHelpers.GetString(ev, "location") is { } loc) payload["location"] = loc;

    var allDay = ChannelHelpers.TryGetProp(ev, "allDay", out var allDayEl) && ChannelHelpers.IsJsTruthy(allDayEl);
    var tz = ChannelHelpers.GetString(ev, "timeZone");

    if (ChannelHelpers.GetString(ev, "start") is { } start)
    {
      if (allDay)
      {
        payload["start"] = new JsonObject { ["date"] = start };
      }
      else
      {
        var s = new JsonObject { ["dateTime"] = start };
        if (!string.IsNullOrEmpty(tz)) s["timeZone"] = tz;
        payload["start"] = s;
      }
    }

    if (ChannelHelpers.GetString(ev, "end") is { } end)
    {
      if (allDay)
      {
        payload["end"] = new JsonObject { ["date"] = end };
      }
      else
      {
        var e = new JsonObject { ["dateTime"] = end };
        if (!string.IsNullOrEmpty(tz)) e["timeZone"] = tz;
        payload["end"] = e;
      }
    }

    if (ChannelHelpers.TryGetProp(ev, "attendees", out var attsEl) && attsEl.ValueKind == JsonValueKind.Array)
    {
      var attendees = new JsonArray();
      foreach (var a in attsEl.EnumerateArray())
      {
        var item = new JsonObject { ["email"] = ChannelHelpers.GetString(a, "email") };
        if (ChannelHelpers.TryGetProp(a, "displayName", out var dn) && dn.ValueKind != JsonValueKind.Null)
          item["displayName"] = JsonNode.Parse(dn.GetRawText());
        if (ChannelHelpers.TryGetProp(a, "optional", out var opt) && opt.ValueKind != JsonValueKind.Null)
          item["optional"] = JsonNode.Parse(opt.GetRawText());
        if (ChannelHelpers.TryGetProp(a, "responseStatus", out var rs) && rs.ValueKind != JsonValueKind.Null)
          item["responseStatus"] = JsonNode.Parse(rs.GetRawText());
        attendees.Add(item);
      }
      payload["attendees"] = attendees;
    }

    if (ChannelHelpers.GetString(ev, "status") is { } status) payload["status"] = status;
    return payload;
  }

  public async Task<JsonElement> ListCalendars(JsonElement credentials)
  {
    var (data, refreshed) = await WithAuth(
      "listCalendars",
      credentials,
      token => http.Get($"{apiBaseUrl}/users/me/calendarList", AuthedOptions(token)));

    var calendars = new JsonArray();
    if (data?["items"] is JsonArray items)
    {
      foreach (var node in items)
      {
        if (node is not JsonObject item) continue;
        var summary = new JsonObject
        {
          ["id"] = item["id"]?.DeepClone(),
          ["summary"] = item["summary"]?.DeepClone()
        };
        if (item["description"] is { } desc) summary["description"] = desc.DeepClone();
        if (item["timeZone"] is { } tz) summary["timeZone"] = tz.DeepClone();
        if (item["primary"] is { } prim) summary["primary"] = prim.DeepClone();
        if (item["accessRole"] is { } role) summary["accessRole"] = role.DeepClone();
        calendars.Add(summary);
      }
    }
    return WrapResult(calendars, refreshed);
  }

  public async Task<JsonElement> ListEvents(JsonElement credentials, string calendarId, JsonElement listOptions)
  {
    var queryParams = new JsonObject
    {
      ["timeMin"] = ChannelHelpers.GetString(listOptions, "timeMin"),
      ["timeMax"] = ChannelHelpers.GetString(listOptions, "timeMax"),
      ["singleEvents"] = ChannelHelpers.TryGetProp(listOptions, "singleEvents", out var se) && se.ValueKind is JsonValueKind.True or JsonValueKind.False
        ? se.GetBoolean()
        : true,
      ["orderBy"] = ChannelHelpers.GetString(listOptions, "orderBy") ?? "startTime"
    };
    if (ChannelHelpers.TryGetProp(listOptions, "maxResults", out var mr) && mr.ValueKind == JsonValueKind.Number)
    {
      queryParams["maxResults"] = JsonNode.Parse(mr.GetRawText());
    }

    var (data, refreshed) = await WithAuth(
      "listEvents",
      credentials,
      token => http.Get(
        $"{apiBaseUrl}/calendars/{WireFormat.Encode(calendarId)}/events",
        AuthedOptions(token, queryParams: queryParams)));

    var events = new JsonArray();
    if (data?["items"] is JsonArray items)
    {
      foreach (var item in items)
      {
        if (item is JsonObject obj) events.Add(FromGoogleEvent(obj));
      }
    }
    return WrapResult(events, refreshed);
  }

  public async Task<JsonElement> CreateEvent(JsonElement credentials, string calendarId, JsonElement @event)
  {
    var body = ToGoogleEvent(@event);
    var (data, refreshed) = await WithAuth(
      "createEvent",
      credentials,
      token => http.Post(
        $"{apiBaseUrl}/calendars/{WireFormat.Encode(calendarId)}/events",
        body,
        AuthedOptions(token, extraHeaders: new JsonObject { ["content-type"] = "application/json" })));

    return WrapResult(FromGoogleEvent(data as JsonObject ?? new JsonObject()), refreshed);
  }

  public async Task<JsonElement> UpdateEvent(JsonElement credentials, string calendarId, string eventId, JsonElement updates)
  {
    var body = ToGoogleEvent(updates);
    var (data, refreshed) = await WithAuth(
      "updateEvent",
      credentials,
      token => http.Patch(
        $"{apiBaseUrl}/calendars/{WireFormat.Encode(calendarId)}/events/{WireFormat.Encode(eventId)}",
        body,
        AuthedOptions(token, extraHeaders: new JsonObject { ["content-type"] = "application/json" })));

    return WrapResult(FromGoogleEvent(data as JsonObject ?? new JsonObject()), refreshed);
  }

  public async Task<JsonElement> DeleteEvent(JsonElement credentials, string calendarId, string eventId)
  {
    var (_, refreshed) = await WithAuth(
      "deleteEvent",
      credentials,
      token => http.Delete(
        $"{apiBaseUrl}/calendars/{WireFormat.Encode(calendarId)}/events/{WireFormat.Encode(eventId)}",
        AuthedOptions(token)));

    return WrapResult(null, refreshed, includeData: false);
  }

  public async Task<JsonElement> FindFreeSlots(JsonElement credentials, string[] calendarIds, JsonElement freeBusyOptions)
  {
    var timeMin = ChannelHelpers.GetString(freeBusyOptions, "timeMin") ?? "";
    var timeMax = ChannelHelpers.GetString(freeBusyOptions, "timeMax") ?? "";
    var durationMinutes = ChannelHelpers.TryGetDouble(freeBusyOptions, "durationMinutes", out var dm) ? dm : 0;

    var items = new JsonArray();
    foreach (var id in calendarIds) items.Add(new JsonObject { ["id"] = id });

    var requestBody = new JsonObject
    {
      ["timeMin"] = timeMin,
      ["timeMax"] = timeMax
    };
    if (ChannelHelpers.TryGetTruthyString(freeBusyOptions, "timeZone", out var tz)) requestBody["timeZone"] = tz;
    requestBody["items"] = items;

    var (data, refreshed) = await WithAuth(
      "findFreeSlots",
      credentials,
      token => http.Post(
        $"{apiBaseUrl}/freeBusy",
        requestBody,
        AuthedOptions(token, extraHeaders: new JsonObject { ["content-type"] = "application/json" })));

    var busyBlocks = new JsonArray();
    var busyTuples = new List<(string Start, string End)>();
    var calendarsResp = data?["calendars"] as JsonObject;
    foreach (var id in calendarIds)
    {
      if (calendarsResp?[id]?["busy"] is not JsonArray busyList) continue;
      foreach (var item in busyList)
      {
        if (item is not JsonObject b) continue;
        var bStart = b["start"]?.GetValue<string>() ?? "";
        var bEnd = b["end"]?.GetValue<string>() ?? "";
        busyBlocks.Add(new JsonObject
        {
          ["start"] = bStart,
          ["end"] = bEnd,
          ["calendarId"] = id
        });
        busyTuples.Add((bStart, bEnd));
      }
    }

    var freeSlots = CalendarMath.ComputeFreeSlots(busyTuples, timeMin, timeMax, durationMinutes);
    return WrapResult(new JsonObject { ["busy"] = busyBlocks, ["freeSlots"] = freeSlots }, refreshed);
  }
}

public sealed record MicrosoftCalendarOptions(
  string? ClientId = null,
  string? ClientSecret = null,
  string? ApiBaseUrl = null,
  string? TokenUrl = null,
  string? Scope = null,
  int TimeoutMs = 15000);

public sealed class MicrosoftCalendarProvider(
  IHttpProvider http,
  MicrosoftCalendarOptions? options = null,
  TimeProvider? clock = null,
  ILogSink? logger = null,
  Func<string, string?>? env = null) : ICalendarProvider
{
  private const string DefaultApiBaseUrl = "https://graph.microsoft.com/v1.0";
  private const string DefaultTokenUrl = "https://login.microsoftonline.com/common/oauth2/v2.0/token";
  private const string DefaultScope = "https://graph.microsoft.com/.default offline_access";

  private readonly string apiBaseUrl = options?.ApiBaseUrl ?? DefaultApiBaseUrl;
  private readonly string tokenUrl = options?.TokenUrl ?? DefaultTokenUrl;
  private readonly string scopeValue = options?.Scope ?? DefaultScope;
  private readonly int timeoutMs = options?.TimeoutMs ?? 15000;
  private readonly TimeProvider time = clock ?? TimeProvider.System;
  private readonly Func<string, string?> getEnv = env ?? Environment.GetEnvironmentVariable;

  public MicrosoftCalendarProvider(
    HttpClient client,
    MicrosoftCalendarOptions? options = null,
    TimeProvider? clock = null,
    ILogSink? logger = null,
    Func<string, string?>? env = null)
    : this(new DirectHttpProvider(client), options, clock, logger, env) { }

  public static JsonArray ComputeFreeSlots(
    IEnumerable<(string Start, string End)> busyBlocks,
    string windowStart,
    string windowEnd,
    double durationMinutes) =>
    CalendarMath.ComputeFreeSlots(busyBlocks, windowStart, windowEnd, durationMinutes);

  private string GetClientId()
  {
    var id = options?.ClientId ?? getEnv("OAUTH_MICROSOFT_CLIENT_ID");
    if (string.IsNullOrEmpty(id))
      throw new InvalidOperationException("Microsoft Calendar bond is missing OAUTH_MICROSOFT_CLIENT_ID (or clientId option).");
    return id;
  }

  private string GetClientSecret()
  {
    var secret = options?.ClientSecret ?? getEnv("OAUTH_MICROSOFT_CLIENT_SECRET");
    if (string.IsNullOrEmpty(secret))
      throw new InvalidOperationException("Microsoft Calendar bond is missing OAUTH_MICROSOFT_CLIENT_SECRET (or clientSecret option).");
    return secret;
  }

  private static InvalidOperationException SanitizeError(string scopeLabel, Exception error)
  {
    var parts = new List<string> { $"Microsoft Calendar {scopeLabel} failed" };
    if (error is HttpFailure httpError)
    {
      if (httpError.Response is { } resp) parts.Add($"status={resp.Status}");
      if (!string.IsNullOrEmpty(httpError.Code)) parts.Add($"code={httpError.Code}");
    }
    return new InvalidOperationException(string.Join(" ", parts));
  }

  private static bool IsUnauthorized(Exception error) => error is HttpFailure { Response.Status: 401 };

  private async Task<JsonObject> RefreshAccessToken(string refreshToken)
  {
    var clientId = GetClientId();
    var clientSecret = GetClientSecret();
    try
    {
      var response = await http.Post(
        tokenUrl,
        new JsonObject
        {
          ["client_id"] = clientId,
          ["client_secret"] = clientSecret,
          ["refresh_token"] = refreshToken,
          ["grant_type"] = "refresh_token",
          ["scope"] = scopeValue
        },
        new JsonObject
        {
          ["headers"] = new JsonObject
          {
            ["accept"] = "application/json",
            ["content-type"] = "application/x-www-form-urlencoded"
          },
          ["timeout"] = timeoutMs
        });

      var accessToken = response.Data?["access_token"]?.GetValueKind() == JsonValueKind.String
        ? response.Data["access_token"]!.GetValue<string>()
        : null;
      if (string.IsNullOrEmpty(accessToken))
        throw new InvalidOperationException("Microsoft Calendar token refresh failed: empty access_token in response");

      var newRefreshToken = response.Data?["refresh_token"]?.GetValueKind() == JsonValueKind.String
        ? response.Data["refresh_token"]!.GetValue<string>()
        : refreshToken;

      var refreshed = new JsonObject
      {
        ["accessToken"] = accessToken,
        ["refreshToken"] = newRefreshToken
      };
      if (response.Data?["expires_in"] is JsonValue expVal &&
          expVal.GetValueKind() == JsonValueKind.Number &&
          expVal.TryGetValue<double>(out var expiresIn))
      {
        refreshed["expiresAt"] = time.GetUtcNow().ToUnixTimeMilliseconds() + (long)(expiresIn * 1000);
      }
      return refreshed;
    }
    catch (InvalidOperationException ex) when (ex.Message.StartsWith("Microsoft Calendar token refresh", StringComparison.Ordinal))
    {
      throw;
    }
    catch (Exception ex)
    {
      throw SanitizeError("token refresh", ex);
    }
  }

  private JsonObject AuthedOptions(string accessToken, JsonObject? extraHeaders = null, JsonObject? queryParams = null)
  {
    var headers = new JsonObject { ["accept"] = "application/json" };
    if (extraHeaders != null)
    {
      foreach (var pair in extraHeaders) headers[pair.Key] = pair.Value?.DeepClone();
    }
    headers["authorization"] = "Bearer " + accessToken;

    var opts = new JsonObject
    {
      ["headers"] = headers,
      ["timeout"] = timeoutMs
    };
    if (queryParams != null) opts["params"] = queryParams;
    return opts;
  }

  private async Task<(JsonNode? Data, JsonObject? Refreshed)> WithAuth(
    string scopeLabel,
    JsonElement credentials,
    Func<string, Task<HttpResult>> call)
  {
    var accessToken = ChannelHelpers.GetString(credentials, "accessToken") ?? "";
    var refreshToken = ChannelHelpers.GetString(credentials, "refreshToken") ?? "";
    JsonObject? refreshedCreds = null;
    var refreshed = false;

    if (ChannelHelpers.TryGetDouble(credentials, "expiresAt", out var expiresAt) &&
        expiresAt <= time.GetUtcNow().ToUnixTimeMilliseconds())
    {
      refreshedCreds = await RefreshAccessToken(refreshToken);
      accessToken = refreshedCreds["accessToken"]!.GetValue<string>();
      refreshed = true;
    }

    try
    {
      var response = await call(accessToken);
      return (response.Data, refreshed ? refreshedCreds : null);
    }
    catch (Exception error)
    {
      if (!IsUnauthorized(error) || refreshed)
      {
        var safe = SanitizeError(scopeLabel, error);
        logger?.Error($"Microsoft Calendar {scopeLabel} failed", safe);
        throw safe;
      }

      try
      {
        refreshedCreds = await RefreshAccessToken(refreshToken);
        var response = await call(refreshedCreds["accessToken"]!.GetValue<string>());
        return (response.Data, refreshedCreds);
      }
      catch (Exception retryError)
      {
        if (retryError.Message.StartsWith("Microsoft Calendar bond is missing ", StringComparison.Ordinal))
        {
          logger?.Error($"Microsoft Calendar {scopeLabel} failed", retryError);
          throw;
        }
        var safe = SanitizeError(scopeLabel, retryError);
        logger?.Error($"Microsoft Calendar {scopeLabel} failed", safe);
        throw safe;
      }
    }
  }

  private static JsonElement WrapResult(JsonNode? data, JsonObject? refreshed, bool includeData = true)
  {
    var result = new JsonObject();
    if (includeData) result["data"] = data;
    if (refreshed != null) result["credentials"] = refreshed;
    return ChannelHelpers.ToElement(result);
  }

  private static string FromGraphDateTime(JsonObject? value)
  {
    var dt = value?["dateTime"]?.GetValueKind() == JsonValueKind.String ? value["dateTime"]!.GetValue<string>() : null;
    if (string.IsNullOrEmpty(dt)) return "";
    if (dt.EndsWith('Z') || Regex.IsMatch(dt, @"[+-]\d{2}:?\d{2}\z")) return dt;
    var tz = value?["timeZone"]?.GetValueKind() == JsonValueKind.String ? value["timeZone"]!.GetValue<string>() : null;
    if (tz == "UTC") return dt + "Z";
    return dt;
  }

  private static JsonObject FromGraphEvent(JsonObject raw)
  {
    var allDay = ChannelHelpers.IsJsTruthy(raw["isAllDay"]);
    var startObj = raw["start"] as JsonObject;
    var endObj = raw["end"] as JsonObject;

    static string Slice10(string text) => text.Length <= 10 ? text : text[..10];
    var startRaw = startObj?["dateTime"]?.GetValueKind() == JsonValueKind.String ? startObj["dateTime"]!.GetValue<string>() : "";
    var endRaw = endObj?["dateTime"]?.GetValueKind() == JsonValueKind.String ? endObj["dateTime"]!.GetValue<string>() : "";
    var start = allDay ? Slice10(startRaw) : FromGraphDateTime(startObj);
    var end = allDay ? Slice10(endRaw) : FromGraphDateTime(endObj);
    var timeZone = (startObj?["timeZone"] ?? endObj?["timeZone"])?.GetValueKind() == JsonValueKind.String
      ? (startObj?["timeZone"] ?? endObj?["timeZone"])!.GetValue<string>()
      : null;

    var attendees = new JsonArray();
    if (raw["attendees"] is JsonArray rawAtts)
    {
      foreach (var item in rawAtts)
      {
        if (item is not JsonObject a) continue;
        var emailAddr = a["emailAddress"] as JsonObject;
        var email = emailAddr?["address"]?.GetValueKind() == JsonValueKind.String ? emailAddr["address"]!.GetValue<string>() : null;
        if (string.IsNullOrEmpty(email)) continue;
        var att = new JsonObject { ["email"] = email };
        if (emailAddr?["name"] is { } nameNode) att["displayName"] = nameNode.DeepClone();
        if (a["type"]?.GetValueKind() == JsonValueKind.String && a["type"]!.GetValue<string>() == "optional")
          att["optional"] = true;
        if (a["status"]?["response"] is { } respNode) att["responseStatus"] = respNode.DeepClone();
        attendees.Add(att);
      }
    }

    var description = (raw["body"]?["content"] ?? raw["bodyPreview"])?.DeepClone();
    var showAs = raw["showAs"]?.GetValueKind() == JsonValueKind.String ? raw["showAs"]!.GetValue<string>() : null;
    string? status = showAs switch
    {
      "free" or "workingElsewhere" or "tentative" => "tentative",
      "busy" or "oof" => "confirmed",
      _ => null
    };
    var hangoutLink = (raw["onlineMeeting"]?["joinUrl"] ?? raw["onlineMeetingUrl"])?.DeepClone();

    var ev = new JsonObject();
    if (raw["id"] is { } idNode) ev["id"] = idNode.DeepClone();
    ev["summary"] = raw["subject"]?.GetValueKind() == JsonValueKind.String ? raw["subject"]!.GetValue<string>() : "";
    if (description != null) ev["description"] = description;
    if (raw["location"]?["displayName"] is { } locNode) ev["location"] = locNode.DeepClone();
    ev["start"] = start;
    ev["end"] = end;
    if (timeZone != null) ev["timeZone"] = timeZone;
    ev["allDay"] = allDay;
    if (attendees.Count > 0) ev["attendees"] = attendees;
    if (status != null) ev["status"] = status;
    if (hangoutLink != null) ev["hangoutLink"] = hangoutLink;
    ev["metadata"] = raw.DeepClone();
    return ev;
  }

  private static JsonObject ToGraphEvent(JsonElement ev)
  {
    var payload = new JsonObject();
    if (ChannelHelpers.GetString(ev, "summary") is { } summary) payload["subject"] = summary;
    if (ChannelHelpers.GetString(ev, "description") is { } desc)
    {
      payload["body"] = new JsonObject { ["contentType"] = "text", ["content"] = desc };
    }
    if (ChannelHelpers.GetString(ev, "location") is { } loc)
    {
      payload["location"] = new JsonObject { ["displayName"] = loc };
    }

    var hasAllDay = ChannelHelpers.TryGetProp(ev, "allDay", out var allDayEl) && allDayEl.ValueKind is JsonValueKind.True or JsonValueKind.False;
    var allDay = hasAllDay && allDayEl.GetBoolean();
    var tz = ChannelHelpers.GetString(ev, "timeZone") ?? "UTC";

    if (ChannelHelpers.GetString(ev, "start") is { } start)
    {
      payload["start"] = new JsonObject
      {
        ["dateTime"] = start,
        ["timeZone"] = allDay ? "UTC" : tz
      };
    }

    if (ChannelHelpers.GetString(ev, "end") is { } end)
    {
      payload["end"] = new JsonObject
      {
        ["dateTime"] = end,
        ["timeZone"] = allDay ? "UTC" : tz
      };
    }

    if (hasAllDay) payload["isAllDay"] = allDay;

    if (ChannelHelpers.TryGetProp(ev, "attendees", out var attsEl) && attsEl.ValueKind == JsonValueKind.Array)
    {
      var attendees = new JsonArray();
      foreach (var a in attsEl.EnumerateArray())
      {
        var isOptional = ChannelHelpers.TryGetProp(a, "optional", out var optEl) && ChannelHelpers.IsJsTruthy(optEl);
        var emailAddress = new JsonObject { ["address"] = ChannelHelpers.GetString(a, "email") };
        if (ChannelHelpers.TryGetTruthyString(a, "displayName", out var dn)) emailAddress["name"] = dn;
        attendees.Add(new JsonObject
        {
          ["type"] = isOptional ? "optional" : "required",
          ["emailAddress"] = emailAddress
        });
      }
      payload["attendees"] = attendees;
    }

    return payload;
  }

  public async Task<JsonElement> ListCalendars(JsonElement credentials)
  {
    var (data, refreshed) = await WithAuth(
      "listCalendars",
      credentials,
      token => http.Get($"{apiBaseUrl}/me/calendars", AuthedOptions(token)));

    var calendars = new JsonArray();
    if (data?["value"] is JsonArray items)
    {
      foreach (var node in items)
      {
        if (node is not JsonObject item) continue;
        var summary = new JsonObject
        {
          ["id"] = item["id"]?.DeepClone(),
          ["summary"] = item["name"]?.GetValueKind() == JsonValueKind.String ? item["name"]!.GetValue<string>() : ""
        };
        if (item["description"] is { } desc) summary["description"] = desc.DeepClone();
        if (item["isDefaultCalendar"] is { } prim) summary["primary"] = prim.DeepClone();
        summary["accessRole"] = ChannelHelpers.IsJsTruthy(item["canEdit"]) ? "writer" : "reader";
        calendars.Add(summary);
      }
    }
    return WrapResult(calendars, refreshed);
  }

  public async Task<JsonElement> ListEvents(JsonElement credentials, string calendarId, JsonElement listOptions)
  {
    var queryParams = new JsonObject
    {
      ["startDateTime"] = ChannelHelpers.GetString(listOptions, "timeMin"),
      ["endDateTime"] = ChannelHelpers.GetString(listOptions, "timeMax")
    };
    if (ChannelHelpers.TryGetProp(listOptions, "maxResults", out var mr) && mr.ValueKind == JsonValueKind.Number)
    {
      queryParams["$top"] = JsonNode.Parse(mr.GetRawText());
    }
    var orderBy = ChannelHelpers.GetString(listOptions, "orderBy");
    queryParams["$orderby"] = orderBy == "updated" ? "lastModifiedDateTime" : "start/dateTime";

    var (data, refreshed) = await WithAuth(
      "listEvents",
      credentials,
      token => http.Get(
        $"{apiBaseUrl}/me/calendars/{WireFormat.Encode(calendarId)}/calendarView",
        AuthedOptions(token, queryParams: queryParams)));

    var events = new JsonArray();
    if (data?["value"] is JsonArray items)
    {
      foreach (var item in items)
      {
        if (item is JsonObject obj) events.Add(FromGraphEvent(obj));
      }
    }
    return WrapResult(events, refreshed);
  }

  public async Task<JsonElement> CreateEvent(JsonElement credentials, string calendarId, JsonElement @event)
  {
    var body = ToGraphEvent(@event);
    var (data, refreshed) = await WithAuth(
      "createEvent",
      credentials,
      token => http.Post(
        $"{apiBaseUrl}/me/calendars/{WireFormat.Encode(calendarId)}/events",
        body,
        AuthedOptions(token, extraHeaders: new JsonObject { ["content-type"] = "application/json" })));

    return WrapResult(FromGraphEvent(data as JsonObject ?? new JsonObject()), refreshed);
  }

  public async Task<JsonElement> UpdateEvent(JsonElement credentials, string calendarId, string eventId, JsonElement updates)
  {
    var body = ToGraphEvent(updates);
    var (data, refreshed) = await WithAuth(
      "updateEvent",
      credentials,
      token => http.Patch(
        $"{apiBaseUrl}/me/calendars/{WireFormat.Encode(calendarId)}/events/{WireFormat.Encode(eventId)}",
        body,
        AuthedOptions(token, extraHeaders: new JsonObject { ["content-type"] = "application/json" })));

    return WrapResult(FromGraphEvent(data as JsonObject ?? new JsonObject()), refreshed);
  }

  public async Task<JsonElement> DeleteEvent(JsonElement credentials, string calendarId, string eventId)
  {
    var (_, refreshed) = await WithAuth(
      "deleteEvent",
      credentials,
      token => http.Delete(
        $"{apiBaseUrl}/me/calendars/{WireFormat.Encode(calendarId)}/events/{WireFormat.Encode(eventId)}",
        AuthedOptions(token)));

    return WrapResult(null, refreshed, includeData: false);
  }

  public async Task<JsonElement> FindFreeSlots(JsonElement credentials, string[] calendarIds, JsonElement freeBusyOptions)
  {
    var timeMin = ChannelHelpers.GetString(freeBusyOptions, "timeMin") ?? "";
    var timeMax = ChannelHelpers.GetString(freeBusyOptions, "timeMax") ?? "";
    var durationMinutes = ChannelHelpers.TryGetDouble(freeBusyOptions, "durationMinutes", out var dm) ? dm : 0;
    var requestTimeZone = ChannelHelpers.GetString(freeBusyOptions, "timeZone") ?? "UTC";

    var schedules = new JsonArray();
    foreach (var id in calendarIds) schedules.Add(id);

    var requestBody = new JsonObject
    {
      ["schedules"] = schedules,
      ["startTime"] = new JsonObject { ["dateTime"] = timeMin, ["timeZone"] = requestTimeZone },
      ["endTime"] = new JsonObject { ["dateTime"] = timeMax, ["timeZone"] = requestTimeZone },
      ["availabilityViewInterval"] = 30
    };

    var (data, refreshed) = await WithAuth(
      "findFreeSlots",
      credentials,
      token => http.Post(
        $"{apiBaseUrl}/me/calendar/getSchedule",
        requestBody,
        AuthedOptions(token, extraHeaders: new JsonObject { ["content-type"] = "application/json" })));

    var busyBlocks = new JsonArray();
    var busyTuples = new List<(string Start, string End)>();
    var entries = data?["value"] as JsonArray ?? [];

    for (var i = 0; i < calendarIds.Length; i++)
    {
      var calendarId = calendarIds[i];
      JsonObject? entry = null;
      foreach (var node in entries)
      {
        if (node is JsonObject obj &&
            obj["scheduleId"]?.GetValueKind() == JsonValueKind.String &&
            obj["scheduleId"]!.GetValue<string>() == calendarId)
        {
          entry = obj;
          break;
        }
      }
      entry ??= i < entries.Count ? entries[i] as JsonObject : null;
      if (entry?["scheduleItems"] is not JsonArray items) continue;
      foreach (var itemNode in items)
      {
        if (itemNode is not JsonObject item) continue;
        if (item["status"]?.GetValueKind() == JsonValueKind.String && item["status"]!.GetValue<string>() == "free")
          continue;
        var bStart = FromGraphDateTime(item["start"] as JsonObject);
        var bEnd = FromGraphDateTime(item["end"] as JsonObject);
        if (string.IsNullOrEmpty(bStart) || string.IsNullOrEmpty(bEnd)) continue;
        busyBlocks.Add(new JsonObject
        {
          ["start"] = bStart,
          ["end"] = bEnd,
          ["calendarId"] = calendarId
        });
        busyTuples.Add((bStart, bEnd));
      }
    }

    var freeSlots = CalendarMath.ComputeFreeSlots(busyTuples, timeMin, timeMax, durationMinutes);
    return WrapResult(new JsonObject { ["busy"] = busyBlocks, ["freeSlots"] = freeSlots }, refreshed);
  }
}
