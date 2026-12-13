using System.Text.Json.Nodes;
using Molecule.Utilities;
using Xunit;

namespace Molecule.Tests;

public sealed class OpenApiTests
{
  [Fact]
  public async Task DocumentBuilderRouteConversionValidationAndHandlerMatchPublishedOpenApi()
  {
    var expected = (await Published.RunJson("openapi.mjs", "{}")).AsObject();
    Assert.Equal(expected["normalized"]!.GetValue<string>(), OpenApi.NormalizePath("/orgs/:orgId/users/:userId"));

    var userSchema = new JsonObject
    {
      ["type"] = "object",
      ["properties"] = new JsonObject
      {
        ["email"] = new JsonObject { ["type"] = "string", ["minLength"] = 3 },
        ["role"] = new JsonObject { ["type"] = "string", ["enum"] = new JsonArray("admin", "member") }
      },
      ["required"] = new JsonArray("email"),
      ["additionalProperties"] = false
    };

    var doc = OpenApi.DefineOpenApi(new JsonObject
    {
      ["info"] = new JsonObject { ["title"] = "Demo API", ["version"] = "1.2.3", ["description"] = "Test API" },
      ["components"] = new JsonObject
      {
        ["schemas"] = new JsonObject { ["User"] = userSchema }
      }
    });

    var route = new OpenApiRouteDefinition(
      Method: "post",
      Path: "/orgs/:orgId/users",
      Summary: "Create user",
      OperationId: "createUser",
      Tags: ["users"],
      Request: new OpenApiRouteRequest(
        Params: new JsonObject
        {
          ["type"] = "object",
          ["properties"] = new JsonObject { ["orgId"] = new JsonObject { ["type"] = "string", ["minLength"] = 2 } },
          ["required"] = new JsonArray("orgId")
        },
        Query: new JsonObject
        {
          ["type"] = "object",
          ["properties"] = new JsonObject { ["dryRun"] = new JsonObject { ["type"] = "boolean" } }
        },
        Body: new JsonObject { ["$ref"] = "#/components/schemas/User" }),
      Response: new Dictionary<string, object>
      {
        ["201"] = new OpenApiResponseInput("Created", new JsonObject { ["$ref"] = "#/components/schemas/User" })
      });

    var op = OpenApi.AnnotateOperation(route, OpenApi.RouteToOperation(route), doc);
    OpenApi.AddRouteToDoc(doc, route.Method, route.Path, op);

    Assert.True(JsonNode.DeepEquals(expected["doc"], doc),
      $"Expected:\n{expected["doc"]!.ToJsonString()}\nActual:\n{doc.ToJsonString()}");

    var valid = OpenApi.ValidateRequest(op, new OpenApiRequestPayload(
      Params: new JsonObject { ["orgId"] = "o1" },
      Query: new JsonObject { ["dryRun"] = true },
      Body: new JsonObject { ["email"] = "a@b.co", ["role"] = "admin" }));
    Assert.True(valid.Success);
    Assert.True(expected["validRes"]!["success"]!.GetValue<bool>());

    var invalid = OpenApi.ValidateRequest(op, new OpenApiRequestPayload(
      Params: new JsonObject { ["orgId"] = "x" },
      Body: new JsonObject { ["role"] = "invalid", ["extra"] = 1 }));
    Assert.False(invalid.Success);
    var expErrors = expected["invalidRes"]!["errors"]!.AsArray();
    Assert.Equal(expErrors.Count, invalid.Errors!.Count);
    for (var i = 0; i < expErrors.Count; i++)
    {
      Assert.Equal(expErrors[i]!["in"]!.GetValue<string>(), invalid.Errors[i].In);
      Assert.Equal(expErrors[i]!["path"]!.GetValue<string>(), invalid.Errors[i].Path);
      Assert.Equal(expErrors[i]!["code"]!.GetValue<string>(), invalid.Errors[i].Code);
    }

    var handler = OpenApi.CreateOpenApiHandler(doc, pretty: false);
    var getRes = handler("GET");
    var headRes = handler("HEAD");
    var postRes = handler("POST");
    Assert.Equal(expected["getRes"]!["status"]!.GetValue<int>(), getRes.Status);
    Assert.Equal(expected["getRes"]!["headers"]!["Content-Type"]!.GetValue<string>(), getRes.Headers["Content-Type"]);
    Assert.True(JsonNode.DeepEquals(JsonNode.Parse(expected["getRes"]!["body"]!.GetValue<string>()), JsonNode.Parse(getRes.Body)));
    Assert.Equal(expected["headRes"]!["status"]!.GetValue<int>(), headRes.Status);
    Assert.Equal("", headRes.Body);
    Assert.Equal(expected["postRes"]!["status"]!.GetValue<int>(), postRes.Status);
    Assert.Equal(expected["postRes"]!["headers"]!["Allow"]!.GetValue<string>(), postRes.Headers["Allow"]);
  }
}
