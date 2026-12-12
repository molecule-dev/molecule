using Microsoft.AspNetCore.Http;
using Molecule.Core;
using System.Text.Json;
using System.Text.Json.Nodes;
using static Molecule.Core.ValidationMiddleware;

namespace Molecule.Tests;

public class ValidationTests
{
  [Fact]
  public async Task PublishedValidationAndPagination()
  {
    var expected = JsonNode.Parse(await Published.Run("validation.mjs"))!;
    var traces = expected["traces"]!.AsArray();
    Assert.Equal(76, traces.Count);
    foreach (var trace in traces)
    {
      var input = trace!["input"]!.AsObject();
      var request = new ValidationInput(input["body"], input["params"], input["query"]);
      var options = trace["custom"]!.GetValue<bool>() ? new ValidationOptions(422, errors => new { fields = errors.Select(e => e.Field) }) : null;
      var handler = trace["kind"]!.ToString() switch
      {
        "body" => ValidateBody(PaginationSchema, options),
        "params" => ValidateParams(IdParamSchema, options),
        "query" => ValidateQuery(SearchQuerySchema, options),
        "all" => Validate(new(PaginationSchema, IdParamSchema, SearchQuerySchema), options),
        _ => throw new InvalidOperationException()
      };
      var context = new DefaultHttpContext();
      context.Features.Set(request);
      using var body = new MemoryStream();
      context.Response.Body = body;
      bool next = false;
      await handler(context, _ => { next = true; return Task.CompletedTask; });
      var values = new Dictionary<string, JsonNode?>();
      if (input.ContainsKey("body")) values["body"] = request.Body;
      if (input.ContainsKey("params")) values["params"] = request.Params;
      if (input.ContainsKey("query")) values["query"] = request.Query;
      var result = JsonSerializer.SerializeToNode(new object?[] { values, context.Response.StatusCode, body.Length == 0 ? null : JsonNode.Parse(body.ToArray()), next });
      Assert.True(JsonNode.DeepEquals(trace["result"], result), $"expected {trace}, got {result}");
    }
    var helpers = JsonSerializer.SerializeToNode(new object[] { Paginated(new[] { "x" }, 21, 1, 20), Paginated(Array.Empty<string>(), 0, 1, 20), Success("ok"), Error("bad"), Error("bad", [new { field = "a", message = "b" }]) });
    Assert.True(JsonNode.DeepEquals(expected["helpers"], helpers));
    var http = new DefaultHttpContext();
    http.Request.QueryString = new("?page=4&q=test");
    await ValidateQuery(SearchQuerySchema)(http, _ => Task.CompletedTask);
    Assert.Equal("4", http.Features.Get<ValidationInput>()!.Query!["page"]!.ToString());
    await Assert.ThrowsAsync<InvalidOperationException>(() => ValidateBody(_ => throw new InvalidOperationException())(http, _ => Task.CompletedTask));
  }
}
