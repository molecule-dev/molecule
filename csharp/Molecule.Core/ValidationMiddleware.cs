using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Http;

namespace Molecule.Core;

public sealed record ValidationIssue(string Field, string Message, string Code);
public sealed class SchemaException(params ValidationIssue[] issues) : Exception("Validation failed")
{
  public ValidationIssue[] Issues { get; } = issues;
}
public delegate JsonNode? ParseValue(JsonNode? value);
public sealed record ValidationSchema(ParseValue? Body = null, ParseValue? Params = null, ParseValue? Query = null);
public sealed record ValidationOptions(int Status = 400, Func<ValidationIssue[], object>? Body = null);
public sealed class ValidationInput(JsonNode? body, JsonNode? parameters, JsonNode? query)
{
  public JsonNode? Body { get; set; } = body;
  public JsonNode? Params { get; set; } = parameters;
  public JsonNode? Query { get; set; } = query;
}
public static class ValidationMiddleware
{
  public static object Paginated<T>(T[] data, long total, long page, long perPage) => new { data, pagination = new { page, perPage, total, totalPages = Math.Ceiling((double)total / perPage), hasMore = (double)page * perPage < total } };
  public static object Success<T>(T data) => new { data };
  public static object Error(string message, object[]? errors = null) => errors == null ? new { error = message } : new { error = message, errors };
  private static string Kind(JsonNode? value) => value?.GetValueKind() switch
  {
    JsonValueKind.True or JsonValueKind.False => "boolean",
    null => "null",
    var kind => kind.Value.ToString().ToLowerInvariant()
  };
  private static ValidationIssue Invalid(string key, string expected, string actual) => new(key, $"Invalid input: expected {expected}, received {actual}", "invalid_type");
  private static JsonObject Object(JsonNode? data) => data as JsonObject ?? throw new SchemaException(Invalid("", "object", Kind(data)));
  public static JsonNode IdParamSchema(JsonNode? value)
  {
    var data = Object(value);
    if (!data.TryGetPropertyValue("id", out var id)) throw new SchemaException(Invalid("id", "string", "undefined"));
    if (Kind(id) != "string") throw new SchemaException(Invalid("id", "string", Kind(id)));
    if (!Regex.IsMatch(id!.ToString(), @"\A(?:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)\z", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant))
      throw new SchemaException(new ValidationIssue("id", "Invalid UUID", "invalid_format"));
    return new JsonObject { ["id"] = id.DeepClone() };
  }
  internal static double Number(JsonNode? value)
  {
    if (value == null) return 0;
    if (value is JsonArray array) return array.Count switch { 0 => 0, 1 => Kind(array[0]) == "boolean" ? double.NaN : Number(array[0]), _ => double.NaN };
    if (Kind(value) == "boolean") return value.GetValue<bool>() ? 1 : 0;
    var text = value.ToString().Trim().Trim('\ufeff').Trim();
    if (text.Length == 0) return 0;
    if (text.Length > 2 && text[0] == '0' && "xXbBoO".Contains(text[1]))
    {
      int radix = char.ToLowerInvariant(text[1]) switch { 'x' => 16, 'b' => 2, _ => 8 };
      double result = 0;
      foreach (var c in text.AsSpan(2))
      {
        int digit = "0123456789abcdef".IndexOf(char.ToLowerInvariant(c));
        if (digit < 0 || digit >= radix) return double.NaN;
        result = result * radix + digit;
      }
      return result;
    }
    if (!Regex.IsMatch(text, @"\A[+-]?(?:Infinity|(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?)\z", RegexOptions.NonBacktracking)) return double.NaN;
    return double.TryParse(text, NumberStyles.Float, CultureInfo.InvariantCulture, out var number) ? number : double.NaN;
  }
  public static JsonNode PaginationSchema(JsonNode? data) => QuerySchema(Object(data), false);
  public static JsonNode SearchQuerySchema(JsonNode? data) => QuerySchema(Object(data), true);
  private static JsonObject QuerySchema(JsonObject data, bool search)
  {
    JsonObject result = new();
    List<ValidationIssue> issues = [];
    void Integer(string key, int fallback)
    {
      var n = data.TryGetPropertyValue(key, out var value) ? Number(value) : fallback;
      if (!double.IsFinite(n)) { issues.Add(Invalid(key, "number", n.ToString(CultureInfo.InvariantCulture))); return; }
      if (!double.IsInteger(n)) { issues.Add(Invalid(key, "int", "number")); return; }
      if (n > 9007199254740991) issues.Add(new(key, "Too big: expected int to be <=9007199254740991", "too_big"));
      if (n < -9007199254740991) issues.Add(new(key, "Too small: expected int to be >=-9007199254740991", "too_small"));
      if (n <= 0) issues.Add(new(key, "Too small: expected number to be >0", "too_small"));
      if (key == "perPage" && n > 100) issues.Add(new(key, "Too big: expected number to be <=100", "too_big"));
      result[key] = (long)n;
    }
    void Text(string key)
    {
      if (!data.TryGetPropertyValue(key, out var value)) return;
      if (Kind(value) != "string") issues.Add(Invalid(key, "string", Kind(value)));
      else result[key] = value!.DeepClone();
    }
    Integer("page", 1); Integer("perPage", 20); Text("sort");
    if (!data.TryGetPropertyValue("order", out var order)) result["order"] = "desc";
    else if (order?.ToString() is "asc" or "desc") result["order"] = order.DeepClone();
    else issues.Add(new("order", "Invalid option: expected one of \"asc\"|\"desc\"", "invalid_value"));
    if (search) Text("q");
    if (issues.Count > 0) throw new SchemaException(issues.ToArray());
    return result;
  }

  public static HttpMiddleware ValidateBody(ParseValue schema, ValidationOptions? options = null) => Validate(new(Body: schema), options);
  public static HttpMiddleware ValidateParams(ParseValue schema, ValidationOptions? options = null) => Validate(new(Params: schema), options);
  public static HttpMiddleware ValidateQuery(ParseValue schema, ValidationOptions? options = null) => Validate(new(Query: schema), options);
  public static HttpMiddleware Validate(ValidationSchema schema, ValidationOptions? options = null) => async (context, next) =>
  {
    var request = context.Request;
    var input = context.Features.Get<ValidationInput>();
    if (input == null)
    {
      var body = schema.Body != null && request.HasJsonContentType() ? await request.ReadFromJsonAsync<JsonNode>(context.RequestAborted) : null;
      input = new(body, JsonSerializer.SerializeToNode(request.RouteValues), JsonSerializer.SerializeToNode(request.Query.ToDictionary(p => p.Key, p => p.Value.Count == 1 ? (object?)p.Value[0] : p.Value.ToArray())));
      context.Features.Set(input);
    }
    try
    {
      if (schema.Body != null) input.Body = schema.Body(input.Body);
      if (schema.Params != null) input.Params = schema.Params(input.Params);
      if (schema.Query != null) input.Query = schema.Query(input.Query);
    }
    catch (SchemaException error)
    {
      context.Response.StatusCode = options?.Status ?? 400;
      await context.Response.WriteAsJsonAsync(options?.Body?.Invoke(error.Issues) ?? new { error = "Validation failed", errors = error.Issues }, context.RequestAborted);
      return;
    }
    await next(context);
  };
}
