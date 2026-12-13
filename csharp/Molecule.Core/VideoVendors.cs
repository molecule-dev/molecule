using System.Globalization;
using System.Net;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Extensions.Configuration;
using Molecule.Core.Delegates;

namespace Molecule.Core;

public sealed class ZoomVideoMeetings : IVideoMeetingsProvider
{
  const string DefaultBaseUrl = "https://api.zoom.us/v2";
  const string DefaultOAuthUrl = "https://zoom.us/oauth/token";

  static readonly HashSet<string> KnownSettings = new(StringComparer.Ordinal)
  {
    "host_video", "participant_video", "join_before_host", "mute_upon_entry", "waiting_room", "auto_recording",
  };

  readonly HttpClient http;
  readonly string baseUrl;
  readonly string oauthUrl;
  readonly string? accountId;
  readonly string? clientId;
  readonly string? clientSecret;
  readonly Func<Task<string>>? accessTokenResolver;
  readonly TimeProvider clock;
  readonly Lock tokenGate = new();
  string? cachedToken;
  long cachedExpiresAtMs;

  public ZoomVideoMeetings(
    HttpClient http,
    IConfiguration? config = null,
    string? accountId = null,
    string? clientId = null,
    string? clientSecret = null,
    Func<Task<string>>? accessToken = null,
    string? baseUrl = null,
    string? oauthUrl = null,
    TimeProvider? clock = null)
  {
    this.http = http;
    this.baseUrl = (baseUrl ?? DefaultBaseUrl).TrimEnd('/');
    this.oauthUrl = oauthUrl ?? DefaultOAuthUrl;
    this.accountId = accountId ?? config?["ZOOM_ACCOUNT_ID"];
    this.clientId = clientId ?? config?["ZOOM_CLIENT_ID"];
    this.clientSecret = clientSecret ?? config?["ZOOM_CLIENT_SECRET"];
    accessTokenResolver = accessToken;
    this.clock = clock ?? TimeProvider.System;
    if (accessTokenResolver == null && (string.IsNullOrEmpty(this.accountId) || string.IsNullOrEmpty(this.clientId) || string.IsNullOrEmpty(this.clientSecret)))
      throw new InvalidOperationException("Zoom credentials are required. Provide config.accessToken, or set config.accountId/clientId/clientSecret (or ZOOM_ACCOUNT_ID, ZOOM_CLIENT_ID, ZOOM_CLIENT_SECRET).");
  }

  async Task<string> ResolveTokenAsync()
  {
    if (accessTokenResolver != null) return await accessTokenResolver();
    var now = clock.GetUtcNow().ToUnixTimeMilliseconds();
    lock (tokenGate)
    {
      if (!string.IsNullOrEmpty(cachedToken) && now < cachedExpiresAtMs) return cachedToken;
    }
    var basic = Convert.ToBase64String(Encoding.UTF8.GetBytes($"{clientId}:{clientSecret}"));
    using var req = new HttpRequestMessage(HttpMethod.Post, $"{oauthUrl}?grant_type=account_credentials&account_id={Uri.EscapeDataString(accountId!)}");
    req.Headers.Authorization = new AuthenticationHeaderValue("Basic", basic);
    req.Content = new StringContent("", Encoding.UTF8, "application/x-www-form-urlencoded");
    using var res = await http.SendAsync(req);
    var text = await res.Content.ReadAsStringAsync();
    if (!res.IsSuccessStatusCode)
      throw new InvalidOperationException($"Zoom OAuth token request failed ({(int)res.StatusCode}): {res.ReasonPhrase ?? "unknown error"}");
    var body = JsonNode.Parse(text)?.AsObject();
    var tok = body?["access_token"]?.GetValue<string>();
    if (string.IsNullOrEmpty(tok))
      throw new InvalidOperationException("Zoom OAuth token response did not include an access_token.");
    var exp = body?["expires_in"]?.GetValue<int>() ?? 3300;
    lock (tokenGate)
    {
      cachedToken = tok;
      cachedExpiresAtMs = now + Math.Max(0, (long)(exp - 60) * 1000L);
    }
    return tok;
  }

  async Task<(HttpStatusCode Status, JsonObject? Body)> SendAsync(HttpMethod method, string path, JsonObject? payload = null)
  {
    var token = await ResolveTokenAsync();
    using var req = new HttpRequestMessage(method, $"{baseUrl}{path}");
    req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
    if (payload != null) req.Content = new StringContent(payload.ToJsonString(), Encoding.UTF8, "application/json");
    using var res = await http.SendAsync(req);
    if (res.StatusCode == HttpStatusCode.NoContent) return (res.StatusCode, null);
    var text = await res.Content.ReadAsStringAsync();
    JsonObject? parsed = null;
    if (!string.IsNullOrEmpty(text))
    {
      try { parsed = JsonNode.Parse(text) as JsonObject; } catch { }
    }
    if (!res.IsSuccessStatusCode)
    {
      var msg = parsed?["message"]?.GetValue<string>() ?? parsed?["error"]?.GetValue<string>() ?? res.ReasonPhrase ?? "unknown error";
      throw new InvalidOperationException($"Zoom request failed ({(int)res.StatusCode}): {msg}");
    }
    return (res.StatusCode, parsed);
  }

  static JsonObject BuildBody(JsonElement options, bool isCreate)
  {
    var body = new JsonObject();
    if (options.TryGetProperty("topic", out var tp) && tp.ValueKind == JsonValueKind.String) body["topic"] = tp.GetString()!;
    if (options.TryGetProperty("agenda", out var ag) && ag.ValueKind == JsonValueKind.String) body["agenda"] = ag.GetString()!;
    if (options.TryGetProperty("password", out var pw) && pw.ValueKind == JsonValueKind.String) body["password"] = pw.GetString()!;
    if (options.TryGetProperty("durationMinutes", out var dm) && dm.ValueKind == JsonValueKind.Number) body["duration"] = dm.GetInt32();
    var hasStart = options.TryGetProperty("startTime", out var st) && st.ValueKind == JsonValueKind.String;
    if (hasStart) body["start_time"] = st.GetString()!;
    if (options.TryGetProperty("timezone", out var tz) && tz.ValueKind == JsonValueKind.String) body["timezone"] = tz.GetString()!;
    if (isCreate)
    {
      var typeStr = options.TryGetProperty("type", out var t) && t.ValueKind == JsonValueKind.String ? t.GetString() : null;
      body["type"] = typeStr switch
      {
        "instant" => 1,
        "recurring" => 8,
        "scheduled" => 2,
        _ => hasStart ? 2 : 1,
      };
    }
    if (options.TryGetProperty("settings", out var s) && s.ValueKind == JsonValueKind.Object)
    {
      var zs = new JsonObject();
      if (s.TryGetProperty("hostVideo", out var hv)) zs["host_video"] = hv.GetBoolean();
      if (s.TryGetProperty("participantVideo", out var pv)) zs["participant_video"] = pv.GetBoolean();
      if (s.TryGetProperty("joinBeforeHost", out var jbh)) zs["join_before_host"] = jbh.GetBoolean();
      if (s.TryGetProperty("muteUponEntry", out var mue)) zs["mute_upon_entry"] = mue.GetBoolean();
      if (s.TryGetProperty("waitingRoom", out var wr)) zs["waiting_room"] = wr.GetBoolean();
      if (s.TryGetProperty("autoRecording", out var ar) && ar.ValueKind == JsonValueKind.String) zs["auto_recording"] = ar.GetString()!;
      if (s.TryGetProperty("extra", out var ex) && ex.ValueKind == JsonValueKind.Object)
        foreach (var prop in ex.EnumerateObject()) zs[prop.Name] = JsonNode.Parse(prop.Value.GetRawText());
      if (zs.Count > 0) body["settings"] = zs;
    }
    return body;
  }

  static JsonObject MapMeeting(JsonObject data)
  {
    var id = data["id"]?.ToString() ?? "";
    var m = new JsonObject
    {
      ["id"] = id,
      ["topic"] = data["topic"]?.GetValue<string>() ?? "",
      ["joinUrl"] = data["join_url"]?.GetValue<string>() ?? "",
    };
    if (data["start_url"]?.GetValue<string>() is { } su) m["startUrl"] = su;
    if (data["id"] != null) m["meetingCode"] = id;
    if (data["password"]?.GetValue<string>() is { } pw) m["password"] = pw;
    if (data["start_time"]?.GetValue<string>() is { } st)
      m["startTime"] = DateTimeOffset.Parse(st, CultureInfo.InvariantCulture).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss.fffZ");
    if (data["duration"]?.GetValueKind() == JsonValueKind.Number) m["durationMinutes"] = data["duration"]!.GetValue<int>();
    if (data["agenda"]?.GetValue<string>() is { } ag) m["agenda"] = ag;
    if (data["timezone"]?.GetValue<string>() is { } tz) m["timezone"] = tz;
    if (data["type"]?.GetValueKind() == JsonValueKind.Number)
    {
      var mappedType = data["type"]!.GetValue<int>() switch { 1 => "instant", 2 => "scheduled", 3 or 8 => "recurring", _ => null };
      if (mappedType != null) m["type"] = mappedType;
    }
    if (data["settings"] is JsonObject zs)
    {
      var ms = new JsonObject();
      if (zs["host_video"] != null) ms["hostVideo"] = zs["host_video"]!.DeepClone();
      if (zs["participant_video"] != null) ms["participantVideo"] = zs["participant_video"]!.DeepClone();
      if (zs["join_before_host"] != null) ms["joinBeforeHost"] = zs["join_before_host"]!.DeepClone();
      if (zs["mute_upon_entry"] != null) ms["muteUponEntry"] = zs["mute_upon_entry"]!.DeepClone();
      if (zs["waiting_room"] != null) ms["waitingRoom"] = zs["waiting_room"]!.DeepClone();
      if (zs["auto_recording"] != null) ms["autoRecording"] = zs["auto_recording"]!.DeepClone();
      var extra = new JsonObject();
      foreach (var kv in zs) if (!KnownSettings.Contains(kv.Key)) extra[kv.Key] = kv.Value?.DeepClone();
      if (extra.Count > 0) ms["extra"] = extra;
      if (ms.Count > 0) m["settings"] = ms;
    }
    return m;
  }

  public async Task<JsonElement> CreateMeeting(JsonElement options, string? userId = null)
  {
    var (_, data) = await SendAsync(HttpMethod.Post, $"/users/{Uri.EscapeDataString(userId ?? "me")}/meetings", BuildBody(options, true));
    return AmadeusClient.ToElement(MapMeeting(data ?? new JsonObject()));
  }

  public async Task<JsonElement?> GetMeeting(string meetingId)
  {
    try
    {
      var (_, data) = await SendAsync(HttpMethod.Get, $"/meetings/{Uri.EscapeDataString(meetingId)}");
      return AmadeusClient.ToElement(MapMeeting(data ?? new JsonObject()));
    }
    catch (InvalidOperationException ex) when (ex.Message.Contains("(404)", StringComparison.Ordinal))
    {
      return null;
    }
  }

  public async Task<JsonElement> UpdateMeeting(string meetingId, JsonElement patch)
  {
    await SendAsync(HttpMethod.Patch, $"/meetings/{Uri.EscapeDataString(meetingId)}", BuildBody(patch, false));
    var (_, data) = await SendAsync(HttpMethod.Get, $"/meetings/{Uri.EscapeDataString(meetingId)}");
    return AmadeusClient.ToElement(MapMeeting(data ?? new JsonObject()));
  }

  public async Task DeleteMeeting(string meetingId)
  {
    try { await SendAsync(HttpMethod.Delete, $"/meetings/{Uri.EscapeDataString(meetingId)}"); }
    catch (InvalidOperationException ex) when (ex.Message.Contains("(404)", StringComparison.Ordinal)) { }
  }

  public async Task<JsonElement> ListMeetings(string userId, JsonElement? options = null)
  {
    var type = options?.TryGetProperty("type", out var tp) == true && tp.ValueKind == JsonValueKind.String
      ? tp.GetString() switch { "scheduled" or "live" or "upcoming" => tp.GetString()!, "instant" => "live", _ => "scheduled" }
      : "scheduled";
    var pairs = new List<(string, string)> { ("type", type) };
    if (options?.TryGetProperty("pageSize", out var ps) == true && ps.ValueKind == JsonValueKind.Number)
      pairs.Add(("page_size", ps.GetInt32().ToString(CultureInfo.InvariantCulture)));
    if (options?.TryGetProperty("pageToken", out var pt) == true && pt.ValueKind == JsonValueKind.String)
      pairs.Add(("next_page_token", pt.GetString()!));

    var (_, data) = await SendAsync(HttpMethod.Get, $"/users/{Uri.EscapeDataString(userId)}/meetings?{AmadeusClient.QueryString(pairs)}");
    var meetings = new JsonArray();
    foreach (var m in data?["meetings"] as JsonArray ?? []) if (m is JsonObject mo) meetings.Add(MapMeeting(mo));
    var page = new JsonObject { ["meetings"] = meetings };
    if (data?["next_page_token"]?.GetValue<string>() is { Length: > 0 } next) page["nextPageToken"] = next;
    return AmadeusClient.ToElement(page);
  }
}

public sealed class DailyCoVideoRooms : IVideoRoomsProvider
{
  const string DefaultBaseUrl = "https://api.daily.co/v1";
  readonly HttpClient http;
  readonly string apiKey;
  readonly string baseUrl;

  public DailyCoVideoRooms(HttpClient http, IConfiguration? config = null, string? apiKey = null, string? baseUrl = null)
  {
    this.http = http;
    this.apiKey = apiKey ?? config?["DAILY_CO_API_KEY"] ?? "";
    if (string.IsNullOrEmpty(this.apiKey))
      throw new InvalidOperationException("Daily.co apiKey is required. Set config.apiKey or the DAILY_CO_API_KEY environment variable.");
    this.baseUrl = (baseUrl ?? DefaultBaseUrl).TrimEnd('/');
  }

  async Task<JsonObject?> SendAsync(HttpMethod method, string path, JsonObject? payload = null)
  {
    using var req = new HttpRequestMessage(method, $"{baseUrl}{path}");
    req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", apiKey);
    if (payload != null) req.Content = new StringContent(payload.ToJsonString(), Encoding.UTF8, "application/json");
    using var res = await http.SendAsync(req);
    if (res.StatusCode == HttpStatusCode.NoContent) return null;
    var text = await res.Content.ReadAsStringAsync();
    JsonObject? parsed = null;
    if (!string.IsNullOrEmpty(text))
    {
      try { parsed = JsonNode.Parse(text) as JsonObject; } catch { }
    }
    if (!res.IsSuccessStatusCode)
    {
      var msg = parsed?["error"]?.GetValue<string>() ?? parsed?["info"]?.GetValue<string>() ?? res.ReasonPhrase ?? "unknown error";
      throw new InvalidOperationException($"Daily.co request failed ({(int)res.StatusCode}): {msg}");
    }
    return parsed;
  }

  static JsonObject MapRoom(JsonObject data)
  {
    var room = new JsonObject
    {
      ["name"] = data["name"]?.GetValue<string>() ?? "",
      ["url"] = data["url"]?.GetValue<string>() ?? "",
    };
    if (data["privacy"]?.GetValue<string>() is { Length: > 0 } priv) room["privacy"] = priv;
    if (data["config"] is JsonObject cfg)
    {
      if (cfg["exp"]?.GetValueKind() == JsonValueKind.Number)
        room["expiresAt"] = DateTimeOffset.FromUnixTimeSeconds(cfg["exp"]!.GetValue<long>()).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss.fffZ");
      if (cfg["max_participants"]?.GetValueKind() == JsonValueKind.Number)
        room["maxParticipants"] = cfg["max_participants"]!.GetValue<int>();
      if (cfg.ContainsKey("enable_recording"))
      {
        var rec = cfg["enable_recording"]?.GetValue<string>();
        room["recording"] = rec != null && rec != "off";
      }
    }
    return room;
  }

  static string MapRecordingStatus(string status) => status switch
  {
    "finished" or "ready" => "ready",
    "in-progress" or "processing" => "processing",
    "failed" or "canceled" => "failed",
    "deleted" => "deleted",
    _ => "processing",
  };

  public async Task<JsonElement> CreateRoom(JsonElement? options = null)
  {
    var props = new JsonObject();
    var body = new JsonObject();
    bool? recOpt = null;
    if (options is { ValueKind: JsonValueKind.Object } opt)
    {
      if (opt.TryGetProperty("expiresAt", out var exp) && exp.ValueKind == JsonValueKind.String)
        props["exp"] = DateTimeOffset.Parse(exp.GetString()!, CultureInfo.InvariantCulture).ToUnixTimeSeconds();
      if (opt.TryGetProperty("maxParticipants", out var mp) && mp.ValueKind == JsonValueKind.Number)
        props["max_participants"] = mp.GetInt32();
      if (opt.TryGetProperty("recording", out var rec) && rec.ValueKind is JsonValueKind.True or JsonValueKind.False)
      {
        recOpt = rec.GetBoolean();
        props["enable_recording"] = recOpt.Value ? "cloud" : null;
      }
      if (opt.TryGetProperty("name", out var n) && n.ValueKind == JsonValueKind.String) body["name"] = n.GetString()!;
      if (opt.TryGetProperty("privacy", out var p) && p.ValueKind == JsonValueKind.String) body["privacy"] = p.GetString()!;
    }
    if (props.Count > 0) body["properties"] = props;

    var data = await SendAsync(HttpMethod.Post, "/rooms", body);
    var room = MapRoom(data ?? new JsonObject());
    if (recOpt == false && !room.ContainsKey("recording")) room["recording"] = false;
    return AmadeusClient.ToElement(room);
  }

  public async Task DeleteRoom(string name)
  {
    try { await SendAsync(HttpMethod.Delete, $"/rooms/{Uri.EscapeDataString(name)}"); }
    catch (InvalidOperationException ex) when (ex.Message.Contains("(404)", StringComparison.Ordinal)) { }
  }

  public async Task<JsonElement?> GetRoom(string name)
  {
    try
    {
      var data = await SendAsync(HttpMethod.Get, $"/rooms/{Uri.EscapeDataString(name)}");
      return AmadeusClient.ToElement(MapRoom(data ?? new JsonObject()));
    }
    catch (InvalidOperationException ex) when (ex.Message.Contains("(404)", StringComparison.Ordinal))
    {
      return null;
    }
  }

  public async Task<string> CreateMeetingToken(string roomName, JsonElement? options = null)
  {
    var props = new JsonObject { ["room_name"] = roomName };
    if (options is { ValueKind: JsonValueKind.Object } opt)
    {
      if (opt.TryGetProperty("isOwner", out var o) && o.ValueKind is JsonValueKind.True or JsonValueKind.False) props["is_owner"] = o.GetBoolean();
      if (opt.TryGetProperty("userName", out var u) && u.ValueKind == JsonValueKind.String) props["user_name"] = u.GetString()!;
      if (opt.TryGetProperty("expiresAt", out var exp) && exp.ValueKind == JsonValueKind.String)
        props["exp"] = DateTimeOffset.Parse(exp.GetString()!, CultureInfo.InvariantCulture).ToUnixTimeSeconds();
    }
    var data = await SendAsync(HttpMethod.Post, "/meeting-tokens", new JsonObject { ["properties"] = props });
    return data?["token"]?.GetValue<string>() ?? "";
  }

  public async Task<JsonElement[]> ListRecordings(string roomName)
  {
    var data = await SendAsync(HttpMethod.Get, $"/recordings?room_name={Uri.EscapeDataString(roomName)}");
    var list = new List<JsonElement>();
    foreach (var row in data?["data"] as JsonArray ?? [])
    {
      if (row is not JsonObject r) continue;
      var rec = new JsonObject
      {
        ["id"] = r["id"]?.GetValue<string>() ?? "",
        ["roomName"] = r["room_name"]?.GetValue<string>() ?? "",
      };
      if (r["start_ts"]?.GetValueKind() == JsonValueKind.Number)
        rec["startedAt"] = DateTimeOffset.FromUnixTimeSeconds(r["start_ts"]!.GetValue<long>()).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss.fffZ");
      if (r["duration"]?.GetValueKind() == JsonValueKind.Number) rec["duration"] = r["duration"]!.GetValue<double>();
      if (r["status"]?.GetValue<string>() is { Length: > 0 } st) rec["status"] = MapRecordingStatus(st);
      if (r["download_link"]?.GetValue<string>() is { Length: > 0 } dl) rec["downloadUrl"] = dl;
      list.Add(AmadeusClient.ToElement(rec));
    }
    return [.. list];
  }
}

public sealed class LiveKitVideoRooms : IVideoRoomsProvider
{
  const int DefaultTokenTtlSeconds = 6 * 60 * 60;
  readonly HttpClient http;
  readonly string httpUrl;
  readonly string wsUrl;
  readonly string apiKey;
  readonly string apiSecret;
  readonly int defaultTokenTtl;
  readonly Func<string, JsonObject?>? recordingEgress;
  readonly TimeProvider clock;

  public LiveKitVideoRooms(
    HttpClient http,
    IConfiguration? config = null,
    string? host = null,
    string? apiKey = null,
    string? apiSecret = null,
    int? defaultTokenTtl = null,
    Func<string, JsonObject?>? recordingEgress = null,
    TimeProvider? clock = null)
  {
    this.http = http;
    var rawHost = host ?? config?["LIVEKIT_URL"];
    this.apiKey = apiKey ?? config?["LIVEKIT_API_KEY"] ?? "";
    this.apiSecret = apiSecret ?? config?["LIVEKIT_API_SECRET"] ?? "";
    if (string.IsNullOrEmpty(rawHost))
      throw new InvalidOperationException("LiveKit host is required. Set config.host or the LIVEKIT_URL environment variable.");
    if (string.IsNullOrEmpty(this.apiKey))
      throw new InvalidOperationException("LiveKit apiKey is required. Set config.apiKey or the LIVEKIT_API_KEY environment variable.");
    if (string.IsNullOrEmpty(this.apiSecret))
      throw new InvalidOperationException("LiveKit apiSecret is required. Set config.apiSecret or the LIVEKIT_API_SECRET environment variable.");

    (httpUrl, wsUrl) = NormalizeHost(rawHost);
    this.defaultTokenTtl = defaultTokenTtl ?? DefaultTokenTtlSeconds;
    this.recordingEgress = recordingEgress;
    this.clock = clock ?? TimeProvider.System;
  }

  public static (string HttpUrl, string WsUrl) NormalizeHost(string host)
  {
    var trimmed = host.TrimEnd('/');
    if (trimmed.StartsWith("wss://", StringComparison.Ordinal)) return ("https://" + trimmed[6..], trimmed);
    if (trimmed.StartsWith("ws://", StringComparison.Ordinal)) return ("http://" + trimmed[5..], trimmed);
    if (trimmed.StartsWith("https://", StringComparison.Ordinal)) return (trimmed, "wss://" + trimmed[8..]);
    if (trimmed.StartsWith("http://", StringComparison.Ordinal)) return (trimmed, "ws://" + trimmed[7..]);
    return ("https://" + trimmed, "wss://" + trimmed);
  }

  static string Base64Url(byte[] bytes) =>
    Convert.ToBase64String(bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_');

  string SignJwt(JsonObject claims)
  {
    var header = Base64Url(Encoding.UTF8.GetBytes("{\"alg\":\"HS256\",\"typ\":\"JWT\"}"));
    var payload = Base64Url(Encoding.UTF8.GetBytes(claims.ToJsonString()));
    var sig = Base64Url(HMACSHA256.HashData(Encoding.UTF8.GetBytes(apiSecret), Encoding.UTF8.GetBytes($"{header}.{payload}")));
    return $"{header}.{payload}.{sig}";
  }

  string Redact(string text) => text.Replace(apiSecret, "[redacted]", StringComparison.Ordinal);

  async Task<JsonObject> TwirpAsync(string service, string method, JsonObject body, JsonObject videoGrant)
  {
    var now = clock.GetUtcNow().ToUnixTimeSeconds();
    var authToken = SignJwt(new JsonObject
    {
      ["iss"] = apiKey,
      ["nbf"] = now,
      ["exp"] = now + 600,
      ["video"] = videoGrant,
    });
    using var req = new HttpRequestMessage(HttpMethod.Post, $"{httpUrl}/twirp/livekit.{service}/{method}")
    {
      Content = new StringContent(body.ToJsonString(), Encoding.UTF8, "application/json"),
    };
    req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", authToken);
    using var res = await http.SendAsync(req);
    var text = await res.Content.ReadAsStringAsync();
    if (!res.IsSuccessStatusCode)
      throw new InvalidOperationException(Redact($"LiveKit {method} failed ({(int)res.StatusCode}): {text}"));
    return string.IsNullOrEmpty(text) ? new JsonObject() : JsonNode.Parse(text)!.AsObject();
  }

  int? ToTtlSeconds(string? expiresAt)
  {
    if (string.IsNullOrEmpty(expiresAt)) return null;
    var diff = (DateTimeOffset.Parse(expiresAt, CultureInfo.InvariantCulture) - clock.GetUtcNow()).TotalSeconds;
    return diff <= 0 ? 1 : (int)Math.Floor(diff);
  }

  JsonObject MapRoom(JsonObject data)
  {
    var room = new JsonObject
    {
      ["name"] = data["name"]?.GetValue<string>() ?? "",
      ["url"] = wsUrl,
    };
    if (data["maxParticipants"]?.GetValueKind() == JsonValueKind.Number && data["maxParticipants"]!.GetValue<int>() > 0)
      room["maxParticipants"] = data["maxParticipants"]!.GetValue<int>();
    else if (data["max_participants"]?.GetValueKind() == JsonValueKind.Number && data["max_participants"]!.GetValue<int>() > 0)
      room["maxParticipants"] = data["max_participants"]!.GetValue<int>();
    if (data["activeRecording"]?.GetValueKind() is JsonValueKind.True or JsonValueKind.False)
      room["recording"] = data["activeRecording"]!.GetValue<bool>();
    return room;
  }

  public string IssueToken(string roomName, bool isOwner = false, string? userName = null, string? expiresAt = null)
  {
    var ttl = ToTtlSeconds(expiresAt) ?? defaultTokenTtl;
    var now = clock.GetUtcNow().ToUnixTimeSeconds();
    var identity = string.IsNullOrEmpty(userName) ? Guid.NewGuid().ToString() : userName;
    var claims = new JsonObject
    {
      ["iss"] = apiKey,
      ["sub"] = identity,
      ["nbf"] = now,
      ["exp"] = now + ttl,
      ["video"] = new JsonObject
      {
        ["room"] = roomName,
        ["roomJoin"] = true,
        ["roomAdmin"] = isOwner,
        ["canPublish"] = true,
        ["canSubscribe"] = true,
        ["canPublishData"] = true,
        ["canUpdateOwnMetadata"] = isOwner,
      },
    };
    if (!string.IsNullOrEmpty(userName)) claims["name"] = userName;
    return SignJwt(claims);
  }

  public async Task<JsonElement> CreateRoom(JsonElement? options = null)
  {
    if (options?.TryGetProperty("privacy", out var priv) == true && priv.GetString() == "public")
      throw new InvalidOperationException(
        "LiveKit does not support public (URL-joinable) rooms: every join requires a meeting token from createMeetingToken(). Use privacy: 'private' (the default enforced by this bond) or omit it.");

    var name = options?.TryGetProperty("name", out var np) == true && np.ValueKind == JsonValueKind.String
      ? np.GetString()!
      : $"room-{clock.GetUtcNow().ToUnixTimeMilliseconds()}-{Random.Shared.Next(1_000_000)}";
    var body = new JsonObject { ["name"] = name };
    if (options?.TryGetProperty("maxParticipants", out var mp) == true && mp.ValueKind == JsonValueKind.Number)
      body["max_participants"] = mp.GetInt32();
    var expStr = options?.TryGetProperty("expiresAt", out var ep) == true && ep.ValueKind == JsonValueKind.String ? ep.GetString() : null;
    if (ToTtlSeconds(expStr) is { } ttl) body["empty_timeout"] = ttl;

    var recEnabled = false;
    if (options?.TryGetProperty("recording", out var rp) == true && rp.ValueKind == JsonValueKind.True)
    {
      var spec = recordingEgress?.Invoke(name);
      if (spec == null)
        throw new InvalidOperationException(
          "LiveKit recording was requested (recording: true) but no egress output is configured. Set config.recordingEgress to a LiveKit RoomEgress with a storage destination (S3 / GCP / Azure / AliOSS file output, or a stream/segment output). LiveKit cannot record without a storage output.");
      body["egress"] = spec.DeepClone();
      recEnabled = true;
    }

    var raw = await TwirpAsync("RoomService", "CreateRoom", body, new JsonObject { ["roomCreate"] = true });
    var room = MapRoom(raw);
    room["privacy"] = "private";
    if (!string.IsNullOrEmpty(expStr)) room["expiresAt"] = expStr;
    if (recEnabled) room["recording"] = true;
    room["token"] = IssueToken(name, isOwner: true, expiresAt: expStr);
    return AmadeusClient.ToElement(room);
  }

  public async Task DeleteRoom(string name)
  {
    try
    {
      await TwirpAsync("RoomService", "DeleteRoom", new JsonObject { ["room"] = name }, new JsonObject { ["roomCreate"] = true });
    }
    catch (InvalidOperationException ex) when (ex.Message.Contains("not_found", StringComparison.OrdinalIgnoreCase) || ex.Message.Contains("404", StringComparison.Ordinal))
    {
    }
  }

  public async Task<JsonElement?> GetRoom(string name)
  {
    var res = await TwirpAsync("RoomService", "ListRooms", new JsonObject { ["names"] = new JsonArray(name) }, new JsonObject { ["roomList"] = true });
    foreach (var r in res["rooms"] as JsonArray ?? [])
      if (r is JsonObject ro && ro["name"]?.GetValue<string>() == name)
        return AmadeusClient.ToElement(MapRoom(ro));
    return null;
  }

  public Task<string> CreateMeetingToken(string roomName, JsonElement? options = null)
  {
    var isOwner = options?.TryGetProperty("isOwner", out var o) == true && o.ValueKind == JsonValueKind.True;
    var userName = options?.TryGetProperty("userName", out var u) == true && u.ValueKind == JsonValueKind.String ? u.GetString() : null;
    var expStr = options?.TryGetProperty("expiresAt", out var e) == true && e.ValueKind == JsonValueKind.String ? e.GetString() : null;
    return Task.FromResult(IssueToken(roomName, isOwner, userName, expStr));
  }

  public async Task<JsonElement[]> ListRecordings(string roomName)
  {
    var res = await TwirpAsync("Egress", "ListEgress", new JsonObject { ["room_name"] = roomName }, new JsonObject { ["roomRecord"] = true });
    var list = new List<JsonElement>();
    foreach (var item in res["items"] as JsonArray ?? [])
    {
      if (item is not JsonObject eg) continue;
      var status = (eg["status"]?.ToString() ?? "") switch
      {
        "3" or "EGRESS_COMPLETE" => "ready",
        "4" or "5" or "6" or "EGRESS_FAILED" or "EGRESS_ABORTED" or "EGRESS_LIMIT_REACHED" => "failed",
        _ => "processing",
      };
      var rec = new JsonObject
      {
        ["id"] = eg["egressId"]?.GetValue<string>() ?? eg["egress_id"]?.GetValue<string>() ?? "",
        ["roomName"] = eg["roomName"]?.GetValue<string>() ?? eg["room_name"]?.GetValue<string>() ?? "",
        ["status"] = status,
      };
      var startedNode = eg["startedAt"] ?? eg["started_at"];
      if (startedNode != null && double.TryParse(startedNode.ToString(), NumberStyles.Float, CultureInfo.InvariantCulture, out var st) && st != 0)
      {
        var ms = Math.Abs(st) > 1e14 ? st / 1e6 : st * 1000.0;
        rec["startedAt"] = DateTimeOffset.FromUnixTimeMilliseconds((long)ms).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss.fffZ");
      }
      var files = eg["fileResults"] as JsonArray ?? eg["file_results"] as JsonArray;
      if (files?[0] is JsonObject f)
      {
        if (f["location"]?.GetValue<string>() is { Length: > 0 } loc) rec["downloadUrl"] = loc;
        if (f["duration"] != null && double.TryParse(f["duration"]!.ToString(), NumberStyles.Float, CultureInfo.InvariantCulture, out var dur) && dur != 0)
          rec["duration"] = dur / 1e9;
      }
      list.Add(AmadeusClient.ToElement(rec));
    }
    return [.. list];
  }
}
