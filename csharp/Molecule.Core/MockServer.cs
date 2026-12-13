using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Logging;

namespace Molecule.Core;

public sealed record MockResponseState(string State, int? StatusCode = null, int? Delay = null);

public sealed record MockEndpointMeta(string Method, string Path);

public sealed record MockRoutableFixture(
  MockEndpointMeta Endpoint,
  JsonNode? SuccessResponse,
  JsonNode? EmptyResponse,
  JsonObject ErrorResponse);

public sealed record MockCompiledRoute(
  string Key,
  string Method,
  string Path,
  Regex Pattern,
  string[] ParamNames,
  MockRoutableFixture Fixture);

public sealed record MockRouteMatch(MockCompiledRoute Route, Dictionary<string, string> Params);

public sealed record MockFixtureResponse(int Status, JsonNode? Body);

public sealed record MockFixtureSet(string AppType, Dictionary<string, MockRoutableFixture> Endpoints);

public static class MockSeed
{
  public static readonly DateTimeOffset FixtureNow = DateTimeOffset.Parse("2026-04-01T12:00:00Z", CultureInfo.InvariantCulture);

  public static Func<double> CreateSeededRandom(int seed)
  {
    var s = seed;
    return () =>
    {
      unchecked
      {
        s = (int)((uint)s + 0x6d2b79f5u);
        var t = (int)((uint)(s ^ (int)((uint)s >> 15)) * (uint)(1 | s));
        t = (t + (int)((uint)(t ^ (int)((uint)t >> 7)) * (uint)(61 | t))) ^ t;
        return ((uint)(t ^ (int)((uint)t >> 14))) / 4294967296.0;
      }
    };
  }

  public static uint SeedFromPath(string appType, string path)
  {
    var str = $"{appType}:{path}";
    var hash = 0;
    foreach (var ch in str)
    {
      unchecked
      {
        hash = ((hash << 5) - hash + ch);
      }
    }
    return unchecked((uint)hash);
  }

  public static T Pick<T>(Func<double> rng, IReadOnlyList<T> items) =>
    items[(int)Math.Floor(rng() * items.Count)];

  public static int RandomInt(Func<double> rng, int min, int max) =>
    (int)Math.Floor(rng() * (max - min + 1)) + min;

  public static double RandomDollars(Func<double> rng, double min, double max) =>
    Math.Round((rng() * (max - min) + min) * 100.0, MidpointRounding.AwayFromZero) / 100.0;

  public static string RecentDate(Func<double> rng, int daysBack = 90)
  {
    var offsetMs = (long)Math.Floor(rng() * daysBack) * 24L * 60L * 60L * 1000L;
    return DateTimeOffset.FromUnixTimeMilliseconds(FixtureNow.ToUnixTimeMilliseconds() - offsetMs)
      .UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);
  }

  public static string FutureDate(Func<double> rng, int daysAhead = 365)
  {
    var offsetMs = (long)Math.Floor(rng() * daysAhead) * 24L * 60L * 60L * 1000L;
    return DateTimeOffset.FromUnixTimeMilliseconds(FixtureNow.ToUnixTimeMilliseconds() + offsetMs)
      .UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);
  }

  public static string SeededUuid(Func<double> rng)
  {
    string Hex(int n)
    {
      var sb = new StringBuilder(n);
      for (var i = 0; i < n; i++) sb.Append(((int)Math.Floor(rng() * 16)).ToString("x", CultureInfo.InvariantCulture));
      return sb.ToString();
    }
    return $"{Hex(8)}-{Hex(4)}-4{Hex(3)}-{Hex(1)}{Hex(3)}-{Hex(12)}";
  }
}

public static class MockStates
{
  public static readonly MockResponseState Success = new("success");
  public static readonly MockResponseState Empty = new("empty");
  public static readonly MockResponseState Error = new("error", 500);
  public static readonly MockResponseState Unauthorized = new("unauthorized", 401);

  public static int GetStatusCode(MockResponseState state, string method)
  {
    if (state.StatusCode.HasValue && state.StatusCode.Value != 0) return state.StatusCode.Value;
    return state.State switch
    {
      "success" => method.Equals("POST", StringComparison.OrdinalIgnoreCase) ? 201
        : method.Equals("DELETE", StringComparison.OrdinalIgnoreCase) ? 204 : 200,
      "empty" => 200,
      "error" => 500,
      "unauthorized" => 401,
      _ => 200,
    };
  }

  public static JsonNode? GetResponseBody(MockResponseState state, string method, MockRoutableFixture fixture) =>
    state.State switch
    {
      "success" => method.Equals("DELETE", StringComparison.OrdinalIgnoreCase) ? null : fixture.SuccessResponse?.DeepClone(),
      "empty" => fixture.EmptyResponse?.DeepClone(),
      "error" => fixture.ErrorResponse.DeepClone(),
      "unauthorized" => new JsonObject { ["error"] = "Unauthorized" },
      _ => fixture.SuccessResponse?.DeepClone(),
    };

  public static MockResponseState ParseState(string stateStr) => stateStr.Trim().ToLowerInvariant() switch
  {
    "success" => Success,
    "empty" => Empty,
    "error" => Error,
    "unauthorized" => Unauthorized,
    _ => Success,
  };
}

public static partial class MockFixtureRouter
{
  public const int MaxMockDelayMs = 60_000;

  [GeneratedRegex(@"^[A-Za-z_$][\w$]*")]
  private static partial Regex ParamIdentRegex();

  [GeneratedRegex(@"[.+?^$|()[\]\\]")]
  private static partial Regex RegexMetaRegex();

  public static string ToApiPath(string path) =>
    path.StartsWith("/api", StringComparison.Ordinal) ? path : $"/api{path}";

  public static int ParamCount(string path) =>
    path.Split('/').Count(seg => seg.StartsWith(':'));

  public static (Regex Pattern, string[] ParamNames) CompileRoutePath(string path)
  {
    var paramNames = new List<string>();
    var source = new StringBuilder();
    for (var i = 0; i < path.Length; i++)
    {
      var ch = path[i];
      if (ch is ':' or '*')
      {
        var match = ParamIdentRegex().Match(path[(i + 1)..]);
        if (match.Success)
        {
          paramNames.Add(match.Value);
          source.Append(ch == ':' ? "([^/]+?)" : "(.+?)");
          i += match.Value.Length;
          continue;
        }
      }
      if (ch == '{') { source.Append("(?:"); continue; }
      if (ch == '}') { source.Append(")?"); continue; }
      source.Append(RegexMetaRegex().Replace(ch.ToString(), m => "\\" + m.Value));
    }
    var src = source.ToString();
    var trimmed = src.EndsWith('/') && src.Length > 1 ? src[..^1] : src;
    return (new Regex($"^{trimmed}/?$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant), [.. paramNames]);
  }

  public static MockCompiledRoute[] CompileFixtureRoutes(IEnumerable<KeyValuePair<string, MockRoutableFixture>> entries)
  {
    return entries
      .Select((kv, idx) =>
      {
        var path = ToApiPath(kv.Value.Endpoint.Path);
        var (pattern, paramNames) = CompileRoutePath(path);
        return (Index: idx, Route: new MockCompiledRoute(kv.Key, kv.Value.Endpoint.Method.ToUpperInvariant(), path, pattern, paramNames, kv.Value));
      })
      .OrderBy(x => ParamCount(x.Route.Path))
      .ThenBy(x => x.Index)
      .Select(x => x.Route)
      .ToArray();
  }

  public static MockRouteMatch? MatchFixtureRoute(IReadOnlyList<MockCompiledRoute> routes, string method, string pathname)
  {
    var upper = method.ToUpperInvariant();
    foreach (var route in routes)
    {
      if (route.Method != upper) continue;
      var m = route.Pattern.Match(pathname);
      if (!m.Success) continue;
      var parameters = new Dictionary<string, string>(StringComparer.Ordinal);
      for (var i = 0; i < route.ParamNames.Length; i++)
      {
        var group = m.Groups[i + 1];
        if (!group.Success) continue;
        try { parameters[route.ParamNames[i]] = Uri.UnescapeDataString(group.Value); }
        catch { parameters[route.ParamNames[i]] = group.Value; }
      }
      return new MockRouteMatch(route, parameters);
    }
    return null;
  }

  public static MockFixtureResponse FixtureResponse(MockRoutableFixture fixture, string method, MockResponseState state)
  {
    var status = MockStates.GetStatusCode(state, method);
    var body = MockStates.GetResponseBody(state, method, fixture);
    return new MockFixtureResponse(status, status == 204 ? null : body);
  }

  public static MockFixtureResponse UnmatchedFixtureResponse(string method, MockResponseState? state)
  {
    if (state?.State == "error") return new MockFixtureResponse(500, new JsonObject { ["error"] = "Internal server error" });
    if (state?.State == "unauthorized") return new MockFixtureResponse(401, new JsonObject { ["error"] = "Unauthorized" });
    var upper = method.ToUpperInvariant();
    if (upper == "GET") return new MockFixtureResponse(200, new JsonArray());
    if (upper == "DELETE") return new MockFixtureResponse(204, null);
    return new MockFixtureResponse(200, new JsonObject());
  }

  public static JsonObject SerializeFixtureSet(MockFixtureSet set)
  {
    var endpoints = new JsonArray();
    foreach (var (key, f) in set.Endpoints)
    {
      endpoints.Add(new JsonArray
      {
        key,
        new JsonObject
        {
          ["endpoint"] = new JsonObject { ["method"] = f.Endpoint.Method, ["path"] = f.Endpoint.Path },
          ["successResponse"] = f.SuccessResponse?.DeepClone(),
          ["emptyResponse"] = f.EmptyResponse?.DeepClone(),
          ["errorResponse"] = f.ErrorResponse.DeepClone(),
        },
      });
    }
    return new JsonObject
    {
      ["appType"] = set.AppType,
      ["endpoints"] = endpoints,
    };
  }

  public static MockFixtureSet? GenerateFixtures(string fixturesDir, string appType)
  {
    if (!Directory.Exists(fixturesDir)) return null;
    var files = Directory.GetFiles(fixturesDir, "*.json").Order(StringComparer.Ordinal).ToArray();
    if (files.Length == 0) return null;

    var resources = new Dictionary<string, JsonArray>(StringComparer.Ordinal);
    var reports = new Dictionary<string, JsonNode?>(StringComparer.Ordinal);
    var subEndpointFiles = new HashSet<string>(["reports", "storefront", "admin"], StringComparer.Ordinal);
    var crudSubEndpointFiles = new HashSet<string>(["admin"], StringComparer.Ordinal);

    foreach (var filePath in files)
    {
      var name = Path.GetFileNameWithoutExtension(filePath);
      var raw = File.ReadAllText(filePath);
      JsonNode? data;
      try { data = JsonNode.Parse(raw); }
      catch (Exception ex) { throw new InvalidOperationException($"Invalid JSON in fixture file {filePath}: {ex.Message}", ex); }

      if (data is JsonArray arr)
      {
        resources[name] = arr;
      }
      else if (data is JsonObject obj)
      {
        if (subEndpointFiles.Contains(name))
        {
          foreach (var (k, v) in obj)
          {
            var fullKey = (name == "reports" ? k : $"{name}/{k}").TrimStart('/');
            if (v is JsonArray subArr && crudSubEndpointFiles.Contains(name))
              resources[fullKey] = subArr;
            else
              reports[fullKey] = v?.DeepClone();
          }
        }
        else
        {
          resources[name] = new JsonArray(obj.DeepClone());
        }
      }
    }

    var fixtureMap = new Dictionary<string, MockRoutableFixture>(StringComparer.Ordinal);
    static JsonObject DefaultErr() => new() { ["error"] = "Internal server error" };

    foreach (var (resourceName, records) in resources)
    {
      var basePath = $"/api/{resourceName}";
      var first = records.Count > 0 ? records[0]?.DeepClone() : new JsonObject();

      fixtureMap[$"GET {basePath}"] = new MockRoutableFixture(new("GET", basePath), records.DeepClone(), new JsonArray(), DefaultErr());
      fixtureMap[$"GET {basePath}/:id"] = new MockRoutableFixture(new("GET", $"{basePath}/:id"), first?.DeepClone(), null, DefaultErr());
      fixtureMap[$"POST {basePath}"] = new MockRoutableFixture(new("POST", basePath), first?.DeepClone(), first?.DeepClone(), DefaultErr());
      fixtureMap[$"PUT {basePath}/:id"] = new MockRoutableFixture(new("PUT", $"{basePath}/:id"), first?.DeepClone(), first?.DeepClone(), DefaultErr());
      fixtureMap[$"PATCH {basePath}/:id"] = new MockRoutableFixture(new("PATCH", $"{basePath}/:id"), first?.DeepClone(), first?.DeepClone(), DefaultErr());
      fixtureMap[$"DELETE {basePath}/:id"] = new MockRoutableFixture(new("DELETE", $"{basePath}/:id"), null, null, DefaultErr());
    }

    foreach (var (reportKey, reportData) in reports)
    {
      var reportPath = reportKey.Contains('/') ? $"/api/{reportKey}" : $"/api/reports/{reportKey}";
      JsonNode empty = reportData is JsonArray ? new JsonArray() : new JsonObject();
      fixtureMap[$"GET {reportPath}"] = new MockRoutableFixture(new("GET", reportPath), reportData?.DeepClone(), empty, DefaultErr());
    }

    return new MockFixtureSet(appType, fixtureMap);
  }
}

public sealed class MockApiServer : IAsyncDisposable
{
  private readonly WebApplication app;
  private readonly MockFixtureSet fixtures;
  private readonly Dictionary<string, MockResponseState> stateOverrides;
  private readonly int defaultDelay;
  private MockResponseState currentDefaultState;

  public string Host { get; }
  public int Port { get; }
  public string Url => $"http://{Host}:{Port}";
  public string AppType => fixtures.AppType;

  private MockApiServer(
    WebApplication app,
    string host,
    int port,
    MockFixtureSet fixtures,
    Dictionary<string, MockResponseState> stateOverrides,
    MockResponseState defaultState,
    int defaultDelay)
  {
    this.app = app;
    Host = host;
    Port = port;
    this.fixtures = fixtures;
    this.stateOverrides = stateOverrides;
    currentDefaultState = defaultState;
    this.defaultDelay = defaultDelay;
  }

  public static async Task<MockApiServer> CreateAsync(
    string appType,
    string? fixturesPath = null,
    MockFixtureSet? customFixtures = null,
    string host = "127.0.0.1",
    int port = 0,
    string defaultState = "success",
    int defaultDelay = 0,
    Dictionary<string, MockResponseState>? endpointStates = null)
  {
    MockFixtureSet fixtures;
    if (customFixtures is not null)
    {
      fixtures = customFixtures;
    }
    else if (fixturesPath is not null)
    {
      fixtures = MockFixtureRouter.GenerateFixtures(fixturesPath, appType)
        ?? throw new InvalidOperationException($"No fixture data available at path: {fixturesPath} — the directory is missing or contains no *.json fixture files.");
    }
    else
    {
      throw new InvalidOperationException(
        $"No fixture data available for app type: {appType}. Pass fixturesPath (a directory of *.json fixture files, e.g. './api/fixtures'). " +
        $"Resolving by appType alone looks up mlcl/templates/apps/{appType}/api/fixtures/ and only works inside the molecule workspace — in a scaffolded project, fixturesPath is required.");
    }

    var overrides = new Dictionary<string, MockResponseState>(endpointStates ?? [], StringComparer.Ordinal);
    var stateRef = new MockResponseState(defaultState, Delay: defaultDelay);
    var routes = MockFixtureRouter.CompileFixtureRoutes(fixtures.Endpoints);

    var builder = WebApplication.CreateSlimBuilder();
    builder.Logging.ClearProviders();
    builder.WebHost.UseUrls($"http://{host}:{port}");
    var app = builder.Build();

    MockApiServer? instance = null;

    app.Run(async ctx =>
    {
      ctx.Response.Headers["Access-Control-Allow-Origin"] = "*";
      ctx.Response.Headers["Access-Control-Allow-Methods"] = "GET, POST, PUT, DELETE, OPTIONS, PATCH";
      ctx.Response.Headers["Access-Control-Allow-Headers"] = "Content-Type, Authorization, X-Mock-State, X-Mock-Delay, X-Mock-Status";
      ctx.Response.Headers["Access-Control-Max-Age"] = "86400";
      if (HttpMethods.IsOptions(ctx.Request.Method))
      {
        ctx.Response.StatusCode = 204;
        return;
      }

      if (HttpMethods.IsGet(ctx.Request.Method) && ctx.Request.Path == "/health")
      {
        ctx.Response.StatusCode = 200;
        ctx.Response.ContentType = "application/json";
        await ctx.Response.WriteAsync(new JsonObject
        {
          ["status"] = "ok",
          ["appType"] = appType,
          ["endpoints"] = fixtures.Endpoints.Count,
        }.ToJsonString());
        return;
      }

      var baseState = instance is not null ? instance.currentDefaultState : stateRef;
      var effectiveState = baseState;

      static string? SingleQuery(IQueryCollection q, string name) =>
        q.TryGetValue(name, out var vals) && vals.Count == 1 ? vals[0] : null;

      var stateParam = SingleQuery(ctx.Request.Query, "_state") ?? ctx.Request.Headers["X-Mock-State"].FirstOrDefault();
      var delayParam = SingleQuery(ctx.Request.Query, "_delay") ?? ctx.Request.Headers["X-Mock-Delay"].FirstOrDefault();
      var statusParam = SingleQuery(ctx.Request.Query, "_status") ?? ctx.Request.Headers["X-Mock-Status"].FirstOrDefault();

      if (!string.IsNullOrEmpty(stateParam))
      {
        var norm = stateParam.Trim().ToLowerInvariant();
        if (norm is "success" or "empty" or "error" or "unauthorized")
          effectiveState = effectiveState with { State = norm };
        else
          ctx.Response.Headers["X-Mock-Invalid-State"] = stateParam;
      }
      if (!string.IsNullOrEmpty(delayParam) && int.TryParse(delayParam, NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsedDelay) && parsedDelay >= 0)
        effectiveState = effectiveState with { Delay = parsedDelay };
      if (!string.IsNullOrEmpty(statusParam) && int.TryParse(statusParam, NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsedStatus) && parsedStatus >= 100 && parsedStatus < 600)
        effectiveState = effectiveState with { StatusCode = parsedStatus };

      var path = ctx.Request.Path.Value ?? "/";
      if (!path.StartsWith("/api", StringComparison.Ordinal))
      {
        ctx.Response.StatusCode = 404;
        return;
      }

      var match = MockFixtureRouter.MatchFixtureRoute(routes, ctx.Request.Method, path);
      if (match is null)
      {
        ctx.Response.Headers["X-Mock-Unmatched"] = "true";
        await WriteFixtureAsync(ctx, MockFixtureRouter.UnmatchedFixtureResponse(ctx.Request.Method, effectiveState));
        return;
      }

      var key = match.Route.Key;
      var apiKey = key.Replace(" /", " /api/", StringComparison.Ordinal).Replace(" /api/api/", " /api/", StringComparison.Ordinal);
      var bareKey = key.Replace(" /api/", " /", StringComparison.Ordinal);
      MockResponseState? endpointOverride;
      lock (overrides)
      {
        if (!overrides.TryGetValue(key, out endpointOverride) &&
            !overrides.TryGetValue(apiKey, out endpointOverride))
          overrides.TryGetValue(bareKey, out endpointOverride);
      }

      var finalState = endpointOverride is not null
        ? new MockResponseState(endpointOverride.State, endpointOverride.StatusCode ?? effectiveState.StatusCode, endpointOverride.Delay ?? effectiveState.Delay)
        : effectiveState;

      if (finalState.Delay is > 0)
        await Task.Delay(Math.Min(finalState.Delay.Value, MockFixtureRouter.MaxMockDelayMs));

      await WriteFixtureAsync(ctx, MockFixtureRouter.FixtureResponse(match.Route.Fixture, match.Route.Method, finalState));
    });

    await app.StartAsync();
    var boundUri = new Uri(app.Urls.First());
    instance = new MockApiServer(app, host, boundUri.Port, fixtures, overrides, stateRef, defaultDelay);
    return instance;
  }

  private static async Task WriteFixtureAsync(HttpContext ctx, MockFixtureResponse response)
  {
    ctx.Response.StatusCode = response.Status;
    if (response.Body is null) return;
    ctx.Response.ContentType = "application/json";
    await ctx.Response.WriteAsync(response.Body.ToJsonString());
  }

  public void SetState(string endpointKey, MockResponseState state)
  {
    lock (stateOverrides) stateOverrides[endpointKey] = state;
  }

  public void ClearState(string endpointKey)
  {
    lock (stateOverrides) stateOverrides.Remove(endpointKey);
  }

  public void SetDefaultState(string state) =>
    currentDefaultState = new MockResponseState(state, Delay: defaultDelay);

  public MockFixtureSet GetFixtures() => fixtures;

  public async ValueTask DisposeAsync() => await app.DisposeAsync();
}
