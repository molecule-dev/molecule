using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Molecule.Core;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class HttpClientTests
{
  [Fact]
  public async Task PublishedHttpTransports()
  {
    var builder = WebApplication.CreateSlimBuilder();
    builder.WebHost.UseUrls("http://127.0.0.1:0").ConfigureKestrel(o => o.AddServerHeader = false);
    builder.Services.AddMolecule();
    await using var app = builder.Build();
    app.Run(async http =>
    {
      var path = http.Request.Path.Value;
      var response = http.Response;
      response.Headers.Date = "Tue, 01 Jan 2030 00:00:00 GMT";
      response.Headers["X-Test"] = "value";
      response.ContentType = "application/json";
      if (path == "/timeout") await Task.Delay(500, http.RequestAborted);
      if (path == "/redirect") { response.StatusCode = 302; response.Headers.Location = "/echo"; }
      if (path == "/bad") response.StatusCode = 409;
      if (path == "/fail") response.StatusCode = 502;
      if (path == "/empty") { response.StatusCode = 204; return; }
      using var reader = new StreamReader(http.Request.Body);
      var text = await reader.ReadToEndAsync();
      byte[] data = path switch
      {
        "/plain" or "/invalid" => "plain"u8.ToArray(),
        "/binary" => [1, 2, 255, 0],
        _ => JsonSerializer.SerializeToUtf8Bytes(new { method = http.Request.Method, query = http.Request.QueryString.Value ?? "", type = http.Request.ContentType, added = http.Request.Headers["X-Added"].ToString(), text })
      };
      response.ContentLength = data.Length;
      await response.Body.WriteAsync(data);
    });
    await app.StartAsync();
    try
    {
      var rows = JsonNode.Parse(await Published.Run("http-clients.mjs", app.Urls.Single()))!.AsArray();
      Assert.Equal(40, rows.Count);
      var factory = app.Services.GetRequiredService<IHttpClientFactory>();
      var api = app.Services.GetRequiredService<HttpApi>();
      var axios = new AxiosClient(factory);
      var fetch = new FetchClient(factory);
      var calls = new JsonArray();
      Action[] remove = [
        axios.AddRequestInterceptor(opts=>{calls.Add("request");opts["headers"]??=new JsonObject();opts["headers"]!["X-Added"]="fixture";return Task.FromResult(opts);}),
        axios.AddResponseInterceptor(result=>{calls.Add("response");return Task.FromResult(result with{Data=new JsonObject{["wrapped"]=result.Data?.DeepClone()}});}),
        axios.AddErrorInterceptor(error=>{calls.Add("error");return Task.FromResult(error);})
      ];
      foreach (var item in rows)
      {
        var row = item!;
        bool useAxios = row["axios"]!.GetValue<bool>();
        var path = row["path"]!.ToString();
        if (useAxios && path == "/binary") foreach (var eject in remove) eject();
        api.SetClient(useAxios ? axios : fetch);
        calls.Clear();
        var options = row["options"]!.AsObject();
        var copy = options.DeepClone();
        JsonNode? actual;
        try
        {
          var result = await api.Request(path, options);
          actual = JsonSerializer.SerializeToNode(result, JsonSerializerOptions.Web);
          Assert.NotNull(row["result"]);
        }
        catch (HttpFailure e)
        {
          var error = new JsonObject { ["message"] = e.Message, ["request"] = JsonSerializer.SerializeToNode(e.Request, JsonSerializerOptions.Web) };
          if (e.Response != null) error["response"] = JsonSerializer.SerializeToNode(e.Response, JsonSerializerOptions.Web);
          if (useAxios)
          {
            error["isAborted"] = e.IsAborted; error["isTimeout"] = e.IsTimeout;
            if (e.Code != null) error["code"] = e.Code;
          }
          actual = error;
        }
        catch (JsonException) { actual = "SyntaxError"; }
        catch (OperationCanceledException) { actual = "AbortError"; }
        catch (HttpRequestException e) { actual = e.Message; }
        Assert.True(JsonNode.DeepEquals(options, copy));
        Assert.True(JsonNode.DeepEquals(row["calls"], calls), $"{rows.IndexOf(row)} expected {row["calls"]} got {calls}");
        var expected = row["result"] ?? row["error"];
        Assert.True(JsonNode.DeepEquals(expected, actual), $"{rows.IndexOf(row)} expected {expected} got {actual}");
      }
    }
    finally { await app.StopAsync(); }
  }
}
