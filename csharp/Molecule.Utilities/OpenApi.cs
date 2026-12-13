using System.Runtime.CompilerServices;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Utilities;

public sealed record OpenApiRouteRequest(
  JsonObject? Params = null,
  JsonObject? Query = null,
  JsonObject? Headers = null,
  JsonObject? Body = null,
  string BodyContentType = "application/json",
  string? BodyDescription = null);

public sealed record OpenApiResponseInput(
  string? Description = null,
  JsonObject? Body = null,
  string? ContentType = null,
  JsonObject? Headers = null);

public sealed record OpenApiRouteDefinition(
  string Method,
  string Path,
  string? Summary = null,
  string? Description = null,
  string? OperationId = null,
  IReadOnlyList<string>? Tags = null,
  bool Deprecated = false,
  JsonArray? Security = null,
  OpenApiRouteRequest? Request = null,
  IReadOnlyDictionary<string, object>? Response = null);

public sealed record OpenApiValidationIssue(
  string In,
  string Path,
  string Message,
  string? Code = null);

public sealed record OpenApiRequestPayload(
  JsonObject? Params = null,
  JsonObject? Query = null,
  JsonObject? Headers = null,
  JsonNode? Body = null);

public sealed record OpenApiValidationResult(
  bool Success,
  OpenApiRequestPayload? Data = null,
  IReadOnlyList<OpenApiValidationIssue>? Errors = null);

public sealed record OpenApiHandlerResponse(
  int Status,
  IReadOnlyDictionary<string, string> Headers,
  string Body);

public static partial class OpenApi
{
  private sealed class OperationSource
  {
    public JsonObject? Params;
    public JsonObject? Query;
    public JsonObject? Headers;
    public JsonObject? Body;
    public JsonNode? Root;
  }

  private static readonly ConditionalWeakTable<JsonObject, OperationSource> Sources = new();

  private static readonly JsonSerializerOptions CompactJson = new()
  {
    Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
    WriteIndented = false
  };

  private static readonly JsonSerializerOptions PrettyJson = new()
  {
    Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
    WriteIndented = true,
    IndentSize = 2,
    NewLine = "\n"
  };

  [GeneratedRegex(@":([A-Za-z0-9_]+)")]
  private static partial Regex ExpressParamRegex();

  public static string NormalizePath(string path) =>
    ExpressParamRegex().Replace(path, "{$1}");

  public static bool IsJsonSchema(JsonNode? node)
  {
    if (node is not JsonObject obj) return false;
    return obj["type"]?.GetValueKind() == JsonValueKind.String
      || obj["$ref"]?.GetValueKind() == JsonValueKind.String
      || obj["allOf"] is JsonArray
      || obj["oneOf"] is JsonArray
      || obj["anyOf"] is JsonArray
      || obj["properties"] is JsonObject
      || obj["items"] is JsonObject
      || obj["enum"] is JsonArray
      || obj.ContainsKey("const");
  }

  public static JsonNode? ResolveRef(JsonNode? root, string reference)
  {
    if (root is null || !reference.StartsWith("#/", StringComparison.Ordinal)) return null;
    var segments = reference[2..].Split('/')
      .Select(s => s.Replace("~1", "/", StringComparison.Ordinal).Replace("~0", "~", StringComparison.Ordinal));
    JsonNode? current = root;
    foreach (var seg in segments)
    {
      if (current is JsonObject obj && obj.TryGetPropertyValue(seg, out var next))
        current = next;
      else
        return null;
    }
    return current;
  }

  public static JsonObject StripSchemaTag(JsonObject schema)
  {
    var copy = schema.DeepClone().AsObject();
    copy.Remove("$schema");
    return copy;
  }

  public static JsonObject DefineOpenApi(JsonObject spec)
  {
    var info = spec["info"] as JsonObject;
    var title = info?["title"]?.GetValueKind() == JsonValueKind.String ? info["title"]!.GetValue<string>() : null;
    var version = info?["version"]?.GetValueKind() == JsonValueKind.String ? info["version"]!.GetValue<string>() : null;
    if (string.IsNullOrEmpty(title) || string.IsNullOrEmpty(version))
      throw new ArgumentException("defineOpenApi: info.title and info.version are required");

    var components = new JsonObject
    {
      ["schemas"] = new JsonObject(),
      ["parameters"] = new JsonObject(),
      ["responses"] = new JsonObject(),
      ["requestBodies"] = new JsonObject(),
      ["securitySchemes"] = new JsonObject()
    };
    if (spec["components"] is JsonObject customComp)
    {
      foreach (var kv in customComp)
        components[kv.Key] = kv.Value?.DeepClone();
    }

    var paths = new JsonObject();
    if (spec["paths"] is JsonObject rawPaths)
    {
      foreach (var kv in rawPaths)
        paths[NormalizePath(kv.Key)] = kv.Value?.DeepClone();
    }

    var doc = new JsonObject
    {
      ["openapi"] = "3.1.0",
      ["info"] = info!.DeepClone()
    };
    if (spec["servers"] is JsonNode servers) doc["servers"] = servers.DeepClone();
    doc["paths"] = paths;
    doc["components"] = components;
    if (spec["security"] is JsonNode sec) doc["security"] = sec.DeepClone();
    if (spec["tags"] is JsonNode tags) doc["tags"] = tags.DeepClone();
    return doc;
  }

  public static JsonObject RouteToOperation(OpenApiRouteDefinition route)
  {
    var operation = new JsonObject
    {
      ["responses"] = BuildResponses(route.Response)
    };
    if (!string.IsNullOrEmpty(route.Summary)) operation["summary"] = route.Summary;
    if (!string.IsNullOrEmpty(route.Description)) operation["description"] = route.Description;
    if (!string.IsNullOrEmpty(route.OperationId)) operation["operationId"] = route.OperationId;
    if (route.Tags is { Count: > 0 })
      operation["tags"] = new JsonArray(route.Tags.Select(t => JsonValue.Create(t)).ToArray<JsonNode?>());
    if (route.Deprecated) operation["deprecated"] = true;
    if (route.Security != null) operation["security"] = route.Security.DeepClone();

    var parameters = new JsonArray();
    if (route.Request?.Params != null)
      foreach (var p in SchemaToParameters(route.Request.Params, "path", forceRequired: true)) parameters.Add(p);
    if (route.Request?.Query != null)
      foreach (var p in SchemaToParameters(route.Request.Query, "query", forceRequired: false)) parameters.Add(p);
    if (route.Request?.Headers != null)
      foreach (var p in SchemaToParameters(route.Request.Headers, "header", forceRequired: false)) parameters.Add(p);
    if (parameters.Count > 0) operation["parameters"] = parameters;

    if (route.Request?.Body != null)
    {
      var rb = new JsonObject { ["required"] = true };
      if (!string.IsNullOrEmpty(route.Request.BodyDescription)) rb["description"] = route.Request.BodyDescription;
      var ct = string.IsNullOrEmpty(route.Request.BodyContentType) ? "application/json" : route.Request.BodyContentType;
      rb["content"] = new JsonObject
      {
        [ct] = new JsonObject { ["schema"] = StripSchemaTag(route.Request.Body) }
      };
      operation["requestBody"] = rb;
    }
    return operation;
  }

  public static JsonObject AddRouteToDoc(JsonObject doc, string method, string path, JsonObject operation)
  {
    var normalized = NormalizePath(path);
    var paths = doc["paths"] as JsonObject ?? new JsonObject();
    doc["paths"] = paths;
    var existing = paths[normalized] as JsonObject ?? new JsonObject();
    existing[method.ToLowerInvariant()] = operation;
    paths[normalized] = existing;
    return doc;
  }

  public static JsonObject AnnotateOperation(OpenApiRouteDefinition route, JsonObject operation, JsonNode? root = null)
  {
    Sources.Remove(operation);
    Sources.Add(operation, new OperationSource
    {
      Params = route.Request?.Params,
      Query = route.Request?.Query,
      Headers = route.Request?.Headers,
      Body = route.Request?.Body,
      Root = root
    });
    return operation;
  }

  private static IEnumerable<JsonObject> SchemaToParameters(JsonObject schema, string location, bool forceRequired)
  {
    var clean = StripSchemaTag(schema);
    if (clean["type"]?.GetValueKind() != JsonValueKind.String || clean["type"]!.GetValue<string>() != "object")
      yield break;
    if (clean["properties"] is not JsonObject props) yield break;
    var reqSet = new HashSet<string>(StringComparer.Ordinal);
    if (clean["required"] is JsonArray reqArr)
      foreach (var r in reqArr)
        if (r?.GetValueKind() == JsonValueKind.String) reqSet.Add(r.GetValue<string>());

    foreach (var kv in props)
    {
      var propSchema = kv.Value is JsonObject po ? po.DeepClone().AsObject() : new JsonObject();
      var param = new JsonObject
      {
        ["name"] = kv.Key,
        ["in"] = location,
        ["required"] = forceRequired || reqSet.Contains(kv.Key),
        ["schema"] = propSchema
      };
      if (propSchema["description"]?.GetValueKind() == JsonValueKind.String)
        param["description"] = propSchema["description"]!.GetValue<string>();
      yield return param;
    }
  }

  private static JsonObject BuildResponses(IReadOnlyDictionary<string, object>? responses)
  {
    if (responses is null || responses.Count == 0)
      return new JsonObject { ["200"] = new JsonObject { ["description"] = "OK" } };

    var outObj = new JsonObject();
    foreach (var (code, val) in responses)
    {
      if (val is OpenApiResponseInput ri)
      {
        var resp = new JsonObject { ["description"] = ri.Description ?? "OK" };
        if (ri.Body != null)
        {
          resp["content"] = new JsonObject
          {
            [ri.ContentType ?? "application/json"] = new JsonObject { ["schema"] = StripSchemaTag(ri.Body) }
          };
        }
        if (ri.Headers != null) resp["headers"] = ri.Headers.DeepClone();
        outObj[code] = resp;
      }
      else if (val is JsonObject jo && IsJsonSchema(jo))
      {
        outObj[code] = new JsonObject
        {
          ["description"] = "OK",
          ["content"] = new JsonObject
          {
            ["application/json"] = new JsonObject { ["schema"] = StripSchemaTag(jo) }
          }
        };
      }
      else
      {
        outObj[code] = new JsonObject { ["description"] = "OK" };
      }
    }
    return outObj;
  }

  public static OpenApiValidationResult ValidateRequest(JsonObject operation, OpenApiRequestPayload payload)
  {
    Sources.TryGetValue(operation, out var source);
    List<OpenApiValidationIssue> issues = [];

    JsonObject? validatedParams = null;
    JsonObject? validatedQuery = null;
    JsonObject? validatedHeaders = null;
    JsonNode? validatedBody = null;

    validatedParams = ValidateSection("params", payload.Params, source?.Params, () => CollectParameterSchema(operation, "path"), source?.Root, issues);
    validatedQuery = ValidateSection("query", payload.Query, source?.Query, () => CollectParameterSchema(operation, "query"), source?.Root, issues);
    validatedHeaders = ValidateSection("headers", payload.Headers, source?.Headers, () => CollectParameterSchema(operation, "header"), source?.Root, issues);

    var bodySchema = source?.Body ?? operation["requestBody"]?["content"]?["application/json"]?["schema"] as JsonObject;
    if (bodySchema is null)
    {
      validatedBody = payload.Body;
    }
    else
    {
      var before = issues.Count;
      ValidateAgainstJsonSchema(payload.Body, bodySchema, [], "body", source?.Root, issues);
      if (issues.Count == before) validatedBody = payload.Body;
    }

    if (issues.Count > 0) return new OpenApiValidationResult(false, Errors: issues);
    return new OpenApiValidationResult(true, Data: new OpenApiRequestPayload(validatedParams, validatedQuery, validatedHeaders, validatedBody));
  }

  private static JsonObject? ValidateSection(
    string section,
    JsonObject? value,
    JsonObject? sourceSchema,
    Func<JsonObject?> fallbackSchema,
    JsonNode? root,
    List<OpenApiValidationIssue> issues)
  {
    var supplied = value ?? new JsonObject();
    var schema = sourceSchema ?? fallbackSchema();
    if (schema is null) return supplied;
    var before = issues.Count;
    ValidateAgainstJsonSchema(supplied, schema, [], section, root, issues);
    return issues.Count == before ? supplied : null;
  }

  private static JsonObject? CollectParameterSchema(JsonObject operation, string location)
  {
    if (operation["parameters"] is not JsonArray parameters || parameters.Count == 0) return null;
    var properties = new JsonObject();
    var required = new JsonArray();
    foreach (var node in parameters)
    {
      if (node is not JsonObject p) continue;
      if (p["in"]?.GetValueKind() != JsonValueKind.String || p["in"]!.GetValue<string>() != location) continue;
      var name = p["name"]!.GetValue<string>();
      properties[name] = p["schema"]?.DeepClone() ?? new JsonObject();
      if (p["required"]?.GetValueKind() == JsonValueKind.True) required.Add(name);
    }
    if (properties.Count == 0) return null;
    var obj = new JsonObject { ["type"] = "object", ["properties"] = properties };
    if (required.Count > 0) obj["required"] = required;
    return obj;
  }

  private static void ValidateAgainstJsonSchema(
    JsonNode? value,
    JsonObject schema,
    List<string> path,
    string section,
    JsonNode? root,
    List<OpenApiValidationIssue> issues)
  {
    if (schema["$ref"]?.GetValueKind() == JsonValueKind.String)
    {
      var refStr = schema["$ref"]!.GetValue<string>();
      if (ResolveRef(root, refStr) is JsonObject resolved)
      {
        ValidateAgainstJsonSchema(value, resolved, path, section, root, issues);
        return;
      }
      issues.Add(new(section, string.Join('.', path), $"unresolvable $ref: {refStr}", "unresolved_ref"));
      return;
    }

    if (schema["allOf"] is JsonArray allOf)
    {
      foreach (var sub in allOf.OfType<JsonObject>())
        ValidateAgainstJsonSchema(value, sub, path, section, root, issues);
    }

    if (schema["anyOf"] is JsonArray anyOf)
    {
      var anyMatch = false;
      foreach (var sub in anyOf.OfType<JsonObject>())
      {
        List<OpenApiValidationIssue> bag = [];
        ValidateAgainstJsonSchema(value, sub, path, section, root, bag);
        if (bag.Count == 0) { anyMatch = true; break; }
      }
      if (!anyMatch)
        issues.Add(new(section, string.Join('.', path), "value did not match any anyOf branch", "invalid_union"));
      return;
    }

    if (schema["oneOf"] is JsonArray oneOf)
    {
      var matches = 0;
      foreach (var sub in oneOf.OfType<JsonObject>())
      {
        List<OpenApiValidationIssue> bag = [];
        ValidateAgainstJsonSchema(value, sub, path, section, root, bag);
        if (bag.Count == 0) matches++;
      }
      if (matches != 1)
        issues.Add(new(section, string.Join('.', path), $"value matched {matches} oneOf branches (expected exactly 1)", "invalid_union"));
      return;
    }

    if (schema.TryGetPropertyValue("const", out var constVal))
    {
      if (!JsonNode.DeepEquals(value, constVal))
      {
        issues.Add(new(section, string.Join('.', path), $"expected const {constVal?.ToJsonString() ?? "null"}", "invalid_literal"));
        return;
      }
    }

    if (schema["enum"] is JsonArray enumArr)
    {
      if (!enumArr.Any(e => JsonNode.DeepEquals(e, value)))
      {
        var list = string.Join(", ", enumArr.Select(e => e?.GetValueKind() == JsonValueKind.String ? e.GetValue<string>() : e?.ToJsonString() ?? "null"));
        issues.Add(new(section, string.Join('.', path), $"expected one of {list}", "invalid_enum_value"));
        return;
      }
    }

    var type = schema["type"]?.GetValueKind() == JsonValueKind.String ? schema["type"]!.GetValue<string>() : null;
    if (type != null && !MatchesType(value, type))
    {
      issues.Add(new(section, string.Join('.', path), $"expected type {type}", "invalid_type"));
      return;
    }

    if (type == "object" && value is JsonObject obj)
    {
      if (schema["required"] is JsonArray reqArr)
      {
        foreach (var r in reqArr)
        {
          if (r?.GetValueKind() != JsonValueKind.String) continue;
          var key = r.GetValue<string>();
          if (!obj.ContainsKey(key))
            issues.Add(new(section, string.Join('.', [.. path, key]), "required", "invalid_type"));
        }
      }
      if (schema["properties"] is JsonObject props)
      {
        foreach (var kv in props)
        {
          if (obj.TryGetPropertyValue(kv.Key, out var propVal) && kv.Value is JsonObject sub)
            ValidateAgainstJsonSchema(propVal, sub, [.. path, kv.Key], section, root, issues);
        }
        if (schema["additionalProperties"]?.GetValueKind() == JsonValueKind.False)
        {
          foreach (var kv in obj)
          {
            if (!props.ContainsKey(kv.Key))
              issues.Add(new(section, string.Join('.', [.. path, kv.Key]), "unexpected property", "unrecognized_keys"));
          }
        }
      }
    }

    if (type == "array" && value is JsonArray arr && schema["items"] is JsonObject itemSchema)
    {
      for (var i = 0; i < arr.Count; i++)
        ValidateAgainstJsonSchema(arr[i], itemSchema, [.. path, i.ToString(System.Globalization.CultureInfo.InvariantCulture)], section, root, issues);
    }

    if (type == "string" && value?.GetValueKind() == JsonValueKind.String)
    {
      var s = value.GetValue<string>();
      if (schema["minLength"]?.GetValueKind() == JsonValueKind.Number)
      {
        var minL = schema["minLength"]!.GetValue<int>();
        if (s.Length < minL) issues.Add(new(section, string.Join('.', path), $"string shorter than {minL}", "too_small"));
      }
      if (schema["maxLength"]?.GetValueKind() == JsonValueKind.Number)
      {
        var maxL = schema["maxLength"]!.GetValue<int>();
        if (s.Length > maxL) issues.Add(new(section, string.Join('.', path), $"string longer than {maxL}", "too_big"));
      }
      if (schema["pattern"]?.GetValueKind() == JsonValueKind.String)
      {
        var pat = schema["pattern"]!.GetValue<string>();
        if (!Regex.IsMatch(s, pat)) issues.Add(new(section, string.Join('.', path), $"does not match pattern {pat}", "invalid_string"));
      }
    }

    if (type is "number" or "integer" && value?.GetValueKind() == JsonValueKind.Number)
    {
      var n = value.GetValue<double>();
      if (schema["minimum"]?.GetValueKind() == JsonValueKind.Number)
      {
        var min = schema["minimum"]!.GetValue<double>();
        if (n < min) issues.Add(new(section, string.Join('.', path), $"value < minimum {min}", "too_small"));
      }
      if (schema["maximum"]?.GetValueKind() == JsonValueKind.Number)
      {
        var max = schema["maximum"]!.GetValue<double>();
        if (n > max) issues.Add(new(section, string.Join('.', path), $"value > maximum {max}", "too_big"));
      }
    }
  }

  private static bool MatchesType(JsonNode? value, string type) => type switch
  {
    "string" => value?.GetValueKind() == JsonValueKind.String,
    "number" => value?.GetValueKind() == JsonValueKind.Number && double.IsFinite(value.GetValue<double>()),
    "integer" => value?.GetValueKind() == JsonValueKind.Number && value.GetValue<double>() is var d && double.IsFinite(d) && Math.Truncate(d) == d,
    "boolean" => value?.GetValueKind() is JsonValueKind.True or JsonValueKind.False,
    "null" => value is null || value.GetValueKind() == JsonValueKind.Null,
    "array" => value is JsonArray,
    "object" => value is JsonObject,
    _ => false
  };

  public static Func<string?, OpenApiHandlerResponse> CreateOpenApiHandler(
    JsonObject doc,
    bool pretty = false,
    string contentType = "application/json; charset=utf-8")
  {
    var body = doc.ToJsonString(pretty ? PrettyJson : CompactJson);
    return method =>
    {
      var m = (method ?? "GET").ToUpperInvariant();
      if (m is not ("GET" or "HEAD"))
      {
        return new OpenApiHandlerResponse(405, new Dictionary<string, string> { ["Allow"] = "GET, HEAD" }, "Method Not Allowed");
      }
      return new OpenApiHandlerResponse(200, new Dictionary<string, string> { ["Content-Type"] = contentType }, m == "HEAD" ? "" : body);
    };
  }
}
