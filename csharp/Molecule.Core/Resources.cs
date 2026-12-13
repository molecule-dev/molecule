using Microsoft.AspNetCore.Http;
using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Core;

public sealed record ResourceResult(int StatusCode, JsonNode Body, IReadOnlyDictionary<string, string>? Headers = null) : IResult
{
  public Task ExecuteAsync(HttpContext http)
  {
    if (Headers != null) foreach (var (key, value) in Headers) http.Response.Headers[key] = value;
    http.Response.StatusCode = StatusCode;
    if (StatusCode is 204 or 304) return Task.CompletedTask;
    return Body.GetValueKind() == JsonValueKind.String ? http.Response.WriteAsync(Body.ToString()) : http.Response.WriteAsJsonAsync(Body);
  }
  public static ResourceResult Error(int status, string code, string error) => new(status, new JsonObject { ["error"] = error, ["errorKey"] = "resource.error." + code });
  public static ResourceResult NotFound() => Error(404, "notFound", "Not found.");
  public static ResourceResult Unauthorized() => Error(401, "unauthorized", "Unauthorized.");
  public static ResourceResult Forbidden() => Error(403, "forbidden", "Forbidden.");
}
public sealed record ResourceDefinition(string Name, string TableName, Func<JsonObject, JsonObject> Validate);
public sealed class ResourceStore(ResourceDefinition definition, IDataStore database, TimeProvider clock)
{
  string Table => definition.TableName;
  static ResourceResult Result(JsonObject props, int status = 200) => new(status, new JsonObject { ["props"] = props.DeepClone() });
  ResourceResult Failure(Exception error, string action) => ResourceResult.Error(error is BadHttpRequestException e ? e.StatusCode : 400, "unableTo" + action, $"Unable to {action.ToLowerInvariant()} {definition.Name}.");
  public async Task<ResourceResult> Read(string id, JsonObject? props = null)
  {
    try
    {
      if (props?["id"]?.ToString() != id) props = await database.FindById(Table, id);
      if (props?["id"]?.ToString() == id) return Result(props);
    }
    catch (Exception e) when (e is not OperationCanceledException) { return ResourceResult.NotFound(); }
    return ResourceResult.NotFound();
  }
  public async Task<ResourceResult> Delete(string id)
  {
    try
    {
      var result = await database.DeleteById(Table, id);
      return result.Affected == 0 ? ResourceResult.NotFound() : Result(new JsonObject { ["id"] = id });
    }
    catch (Exception e) when (e is not OperationCanceledException) { return Failure(e, "Delete"); }
  }
  public Task<ResourceResult> Create(JsonObject props, string? id = null) => Save(props, string.IsNullOrEmpty(id) ? Guid.NewGuid().ToString() : id, true);
  public Task<ResourceResult> Update(string id, JsonObject props) => Save(props, id, false);
  async Task<ResourceResult> Save(JsonObject props, string id, bool create)
  {
    var now = clock.GetUtcNow().UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);
    void Stamp(JsonObject data)
    {
      if (create) { data["id"] = id; data["createdAt"] = now; }
      data["updatedAt"] = now;
    }
    var data = props.DeepClone().AsObject();
    Stamp(data);
    try { data = definition.Validate(data).DeepClone().AsObject(); Stamp(data); }
    catch (ArgumentException error) { return ResourceResult.Error(400, "unknownError", "Error: " + error.Message); }
    try
    {
      var result = create ? await database.Create(Table, data) : await database.UpdateById(Table, id, data);
      if (result.Affected == 0) throw new InvalidOperationException();
      return Result(data, create ? 201 : 200);
    }
    catch (Exception e) when (e is not OperationCanceledException) { return Failure(e, create ? "Create" : "Update"); }
  }
  static string Kind(JsonNode? n) => n?.GetValueKind() switch
  {
    null or JsonValueKind.Null => "null",
    JsonValueKind.True or JsonValueKind.False => "boolean",
    _ => n.GetValueKind().ToString().ToLowerInvariant()
  };
  public async Task<ResourceResult> Query(JsonObject query)
  {
    List<string> errors = [];
    var limit = !query.ContainsKey("limit") ? 100 : query["limit"]?.GetValueKind() switch
    {
      null or JsonValueKind.Null or JsonValueKind.False => 0,
      JsonValueKind.True => 1,
      _ => Config.ParseNumber(query["limit"]!.ToString())
    };
    if (limit == null) errors.Add("Query.limit: Invalid input: expected number, received NaN");
    else if (!double.IsFinite(limit.Value)) errors.Add("Query.limit: Invalid input: expected number, received number");
    else if (limit < 1) errors.Add("Query.limit: Too small: expected number to be >=1");
    else if (limit > 10000) errors.Add("Query.limit: Too big: expected number to be <=10000");
    var field = query.ContainsKey("orderBy") ? query["orderBy"]?.ToString() : "updatedAt";
    var direction = query.ContainsKey("orderDirection") ? query["orderDirection"]?.ToString() : "desc";
    if (field is not ("createdAt" or "updatedAt")) errors.Add("Query.orderBy: Invalid option: expected one of \"createdAt\"|\"updatedAt\"");
    if (direction is not ("asc" or "desc")) errors.Add("Query.orderDirection: Invalid option: expected one of \"asc\"|\"desc\"");
    var where = new JsonArray();
    foreach (var key in new[] { "before", "after" })
    {
      if (!query.TryGetPropertyValue(key, out var node)) continue;
      if (node is not JsonObject objectNode) { errors.Add($"Query.{key}: Invalid input: expected object, received {Kind(node)}"); continue; }
      foreach (var column in new[] { "createdAt", "updatedAt" })
      {
        if (!objectNode.TryGetPropertyValue(column, out var value)) continue;
        if (value?.GetValueKind() != JsonValueKind.String) errors.Add($"Query.{key}.{column}: Invalid input: expected string, received {Kind(value)}");
        else if (value.ToString() != "") where.Add(new JsonObject { ["field"] = column, ["operator"] = key == "before" ? "<" : ">", ["value"] = value.ToString() });
      }
    }
    if (errors.Count != 0) return ResourceResult.Error(400, "badRequest", string.Join(", ", errors));
    var options = new JsonObject { ["limit"] = limit, ["orderBy"] = JsonSerializer.SerializeToNode(new[] { new { field, direction } }) };
    if (where.Count > 0) options["where"] = where;
    try { return new(200, await database.FindMany(Table, JsonSerializer.SerializeToElement(options))); }
    catch (Exception e) when (e is not OperationCanceledException) { return ResourceResult.Error(400, "badRequest", "Bad request."); }
  }
}
public static class ResourceRoutes
{
  public static string? QueryString(object? value) => value is string s && s.Trim() is { Length: > 0 } text ? text : null;
  static double? Integer(object? value)
  {
    var run = Regex.Match(value?.ToString() ?? "", @"^\s*([+-]?[0-9]+)");
    return run.Success && double.TryParse(run.Groups[1].Value, NumberStyles.Float, CultureInfo.InvariantCulture, out var number) && double.IsFinite(number) ? number : null;
  }
  public static double? QueryLimit(object? value, double max = 100) => Integer(value) is { } n ? Math.Min(max, Math.Max(1, n)) : null;
  public static double? QueryOffset(object? value) => Integer(value) is { } n ? Math.Max(0, n) : null;
  public static string? GetUserId(JsonObject? session) => session?["userId"]?.GetValueKind() == JsonValueKind.String && session["userId"]!.ToString() is { Length: > 0 } id ? id : null;
}

public sealed record ResourceRequest(JsonObject Params, JsonObject Query, JsonNode? Body);
public sealed record ResourceMapping(ResourceRequest? Request = null, ResourceResult? Response = null);
public delegate Task<ResourceResult?> ResourceHandler(ResourceRequest request);
public static class ResourcePipeline
{
  public static ResourceHandler AdaptHandler(ResourceHandler handler, Func<ResourceRequest, Task<ResourceMapping>>? mapRequest = null, Func<ResourceResult, ResourceRequest, Task<ResourceResult>>? mapResponse = null)
  {
    return async request =>
    {
      var mapping = mapRequest == null ? null : await mapRequest(request);
      var mapped = mapping?.Response == null ? mapping?.Request ?? request : request;
      var result = mapping?.Response ?? await handler(mapped);
      return result != null && mapResponse != null ? await mapResponse(result, mapped) : result;
    };
  }
  public static async Task Dispatch(HttpContext context, ResourceRequest request, ResourceHandler handler, RequestDelegate next)
  {
    var response = await handler(request);
    if (response == null) await next(context);
    else await response.ExecuteAsync(context);
  }
  public static ResourceResult RespondError(JsonObject? error, int status, string message, string errorKey)
  {
    if (error?["statusCode"]?.GetValueKind() == JsonValueKind.Number && error["errorKey"]?.GetValueKind() == JsonValueKind.String)
    {
      status = error["statusCode"]!.GetValue<int>();
      errorKey = error["errorKey"]!.ToString();
      if (error["message"]?.GetValueKind() == JsonValueKind.String) message = error["message"]!.ToString();
    }
    return new(status, new JsonObject { ["error"] = message, ["errorKey"] = errorKey });
  }
  public static async Task<ResourceResult?> RateLimit(HttpContext context, Bonds bonds, string scope, string? actorId = null, RouteLimits? limits = null)
  {
    if (bonds.Get<IRateLimit>("rate-limit") is not { } limiter) return null;
    var client = string.IsNullOrEmpty(actorId) ? "ip:" + (context.Connection.RemoteIpAddress?.ToString() ?? "unknown") : "actor:" + actorId;
    LimitResult result;
    try
    {
      var key = $"resource:{scope}:{client}";
      result = limits == null ? await limiter.Consume(key) : await limiter.ConsumeRoute(key, limits);
    }
    catch (Exception e) when (e is not OperationCanceledException) { return null; }
    result.SetHeaders(context.Response);
    return result.Allowed ? null : RespondError(null, 429, "Too many requests. Please try again later.", "rateLimit.error.tooManyRequests");
  }
}
