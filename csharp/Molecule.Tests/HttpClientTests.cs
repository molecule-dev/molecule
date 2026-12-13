using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Molecule.Core;
using System.Net;
using System.Net.Sockets;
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
      if (path == "/slow") await Task.Delay(80, http.RequestAborted);
      if (path == "/redirect") { response.StatusCode = 302; response.Headers.Location = "/echo"; }
      if (path == "/bad") response.StatusCode = 409;
      if (path == "/fail") response.StatusCode = 502;
      if (path == "/empty") { response.StatusCode = 204; return; }
      if (path == "/set-cookie") response.Headers.Append("Set-Cookie", "sid=abc123; Path=/");
      using var reader = new StreamReader(http.Request.Body);
      var text = await reader.ReadToEndAsync();
      byte[] data = path switch
      {
        "/plain" or "/invalid" => "plain"u8.ToArray(),
        "/binary" => [1, 2, 255, 0],
        "/cookie" => JsonSerializer.SerializeToUtf8Bytes(new { cookie = http.Request.Headers.Cookie.ToString() }),
        _ => JsonSerializer.SerializeToUtf8Bytes(new { method = http.Request.Method, query = http.Request.QueryString.Value ?? "", type = http.Request.ContentType, added = http.Request.Headers["X-Added"].ToString(), text })
      };
      response.ContentLength = data.Length;
      await response.Body.WriteAsync(data);
    });
    await app.StartAsync();
    try
    {
      var baseUrl = app.Urls.Single();
      var payload = JsonNode.Parse(await Published.Run("http-clients.mjs", baseUrl))!;
      var rows = payload["traces"]!.AsArray();
      Assert.Equal(50, rows.Count);
      var factory = app.Services.GetRequiredService<IHttpClientFactory>();
      var api = app.Services.GetRequiredService<HttpApi>();
      var axios = new AxiosClient(factory);
      var fetch = new FetchClient(factory);
      var calls = new JsonArray();
      Action[] remove =
      [
        axios.AddRequestInterceptor(opts => { calls.Add("request"); opts["headers"] ??= new JsonObject(); opts["headers"]!["X-Added"] = "fixture"; return Task.FromResult(opts); }),
        axios.AddResponseInterceptor(result => { calls.Add("response"); return Task.FromResult(result with { Data = new JsonObject { ["wrapped"] = result.Data?.DeepClone() } }); }),
        axios.AddErrorInterceptor(error => { calls.Add("error"); return Task.FromResult(error); })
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

      // Extended contracts compared against published npm
      var extras = payload["extras"]!.AsObject();

      // 1. Verb helpers (Get/Post/Put/Patch/Delete) on both FetchClient and AxiosClient
      foreach (var (name, client, opts) in new (string, IHttpProvider, JsonObject?)[]
      {
        ("fetch", fetch, new JsonObject { ["baseURL"] = baseUrl }),
        ("axios", new AxiosClient(factory, new JsonObject { ["baseURL"] = baseUrl }), null)
      })
      {
        var observedVerbs = new JsonObject
        {
          ["get"] = (await client.Get("/echo", opts)).Data?.DeepClone(),
          ["post"] = (await client.Post("/echo", new JsonObject { ["v"] = 1 }, opts)).Data?.DeepClone(),
          ["put"] = (await client.Put("/echo", new JsonObject { ["v"] = 2 }, opts)).Data?.DeepClone(),
          ["patch"] = (await client.Patch("/echo", new JsonObject { ["v"] = 3 }, opts)).Data?.DeepClone(),
          ["delete"] = (await client.Delete("/echo", opts)).Data?.DeepClone()
        };
        Assert.True(JsonNode.DeepEquals(extras["verbs"]![name], observedVerbs), $"{name} verbs expected {extras["verbs"]![name]}, got {observedVerbs}");
      }

      // 2. responseType: "blob" returns raw bytes on both FetchClient and AxiosClient
      var fetchBlob = await fetch.Request("/binary", new JsonObject { ["baseURL"] = baseUrl, ["responseType"] = "blob" });
      Assert.Equal(extras["fetchBlobBase64"]!.ToString(), Convert.ToBase64String(fetchBlob.Data!.GetValue<byte[]>()));
      var axiosBlob = await new AxiosClient(factory, new JsonObject { ["baseURL"] = baseUrl }).Request("/binary", new JsonObject { ["responseType"] = "blob" });
      Assert.Equal(new byte[] { 1, 2, 255, 0 }, axiosBlob.Data!.GetValue<byte[]>());

      // 3. FetchClient case-insensitive GET/HEAD body rejection
      var observedGetHead = new JsonArray();
      foreach (var method in new[] { "get", "GET", "head", "HEAD" })
      {
        var ex = await Assert.ThrowsAsync<InvalidOperationException>(() =>
          fetch.Request("/echo", new JsonObject { ["baseURL"] = baseUrl, ["method"] = method, ["body"] = "x" }));
        observedGetHead.Add(new JsonObject { ["method"] = method, ["message"] = ex.Message });
      }
      Assert.True(JsonNode.DeepEquals(extras["fetchGetHeadBody"], observedGetHead));

      // 4. AxiosClient Create(defaults) + overrides + interceptor isolation + chained interceptors & error transformation
      {
        var parent = new AxiosClient(factory, new JsonObject { ["baseURL"] = baseUrl, ["headers"] = new JsonObject { ["X-Added"] = "from-parent" } });
        var parentOrder = new JsonArray();
        parent.AddRequestInterceptor(o => { parentOrder.Add("parent-req"); return Task.FromResult(o); });
        var child = parent.Create(new JsonObject { ["headers"] = new JsonObject { ["X-Added"] = "from-child" } });
        var childOrder = new JsonArray();
        child.AddRequestInterceptor(o =>
        {
          childOrder.Add("c-req-1");
          o["headers"] ??= new JsonObject();
          o["headers"]!["X-Added"] = "chain-1";
          return Task.FromResult(o);
        });
        child.AddRequestInterceptor(o =>
        {
          childOrder.Add("c-req-2");
          o["headers"]!["X-Added"] = o["headers"]!["X-Added"]!.ToString() + "+chain-2";
          return Task.FromResult(o);
        });
        child.AddResponseInterceptor(r =>
        {
          childOrder.Add("c-res-1");
          return Task.FromResult(r with { Data = new JsonObject { ["step1"] = r.Data?.DeepClone() } });
        });
        child.AddResponseInterceptor(r =>
        {
          childOrder.Add("c-res-2");
          return Task.FromResult(r with { Data = new JsonObject { ["step2"] = r.Data?.DeepClone() } });
        });
        child.AddErrorInterceptor(e =>
        {
          childOrder.Add("c-err-1");
          return Task.FromResult(new HttpFailure("transformed:" + e.Message, e.Request, e.Response, e.IsTimeout, e.Code));
        });
        var childOk = await ((IHttpProvider)child).Get("/echo");
        var childErr = await Assert.ThrowsAsync<HttpFailure>(() => ((IHttpProvider)child).Get("/bad"));
        var isolatedChild = ((IHttpProvider)parent).Create(new JsonObject());
        var isolatedRes = await isolatedChild.Get("/echo");
        var observedChains = new JsonObject
        {
          ["parentOrder"] = parentOrder,
          ["childOrder"] = childOrder,
          ["childData"] = childOk.Data?.DeepClone(),
          ["childErrMsg"] = childErr.Message,
          ["isolatedAdded"] = isolatedRes.Data!["added"]!.ToString()
        };
        Assert.True(JsonNode.DeepEquals(extras["createAndChains"], observedChains), $"expected {extras["createAndChains"]}, got {observedChains}");
      }

      // 5. CancellationToken abort (axios ERR_CANCELED/isAborted, fetch OperationCanceledException, fetch timeout suppressed when token passed)
      {
        var ax = new AxiosClient(factory, new JsonObject { ["baseURL"] = baseUrl });
        using var cts1 = new CancellationTokenSource(30);
        var axAbortErr = await Assert.ThrowsAsync<HttpFailure>(() => ax.Request("/timeout", null, cts1.Token));
        var axAbort = new JsonObject
        {
          ["message"] = axAbortErr.Message,
          ["code"] = axAbortErr.Code,
          ["isAborted"] = axAbortErr.IsAborted,
          ["isTimeout"] = axAbortErr.IsTimeout
        };
        using var cts2 = new CancellationTokenSource(30);
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => fetch.Request("/timeout", new JsonObject { ["baseURL"] = baseUrl }, cts2.Token));
        using var cts3 = new CancellationTokenSource();
        var slowOk = await fetch.Request("/slow", new JsonObject { ["baseURL"] = baseUrl, ["timeout"] = 20 }, cts3.Token);
        var observedAbort = new JsonObject
        {
          ["axAbort"] = axAbort,
          ["fetchAbort"] = "AbortError",
          ["fetchSlowWithSignalStatus"] = slowOk.Status
        };
        Assert.True(JsonNode.DeepEquals(extras["abortAndSignal"], observedAbort), $"expected {extras["abortAndSignal"]}, got {observedAbort}");
      }

      // 6. Connection refused (ECONNREFUSED on AxiosClient, HttpRequestException on FetchClient)
      {
        using var probe = new TcpListener(IPAddress.Loopback, 0);
        probe.Start();
        var closedPort = ((IPEndPoint)probe.LocalEndpoint).Port;
        probe.Stop();
        var closedUrl = $"http://127.0.0.1:{closedPort}/x";
        var ax = new AxiosClient(factory);
        var axErr = await Assert.ThrowsAsync<HttpFailure>(() => ax.Request(closedUrl));
        var observedRefused = new JsonObject
        {
          ["code"] = axErr.Code,
          ["isAborted"] = axErr.IsAborted,
          ["isTimeout"] = axErr.IsTimeout
        };
        Assert.True(JsonNode.DeepEquals(extras["connRefused"]!["axRefused"], observedRefused), $"expected {extras["connRefused"]!["axRefused"]}, got {observedRefused}");
        await Assert.ThrowsAsync<HttpRequestException>(() => fetch.Request(closedUrl));
      }

      // 7. AxiosClient credentials: "include" UseCookies + null params + IHttpProvider optional default throws on FetchClient
      {
        var cookieClient = new AxiosClient(factory, new JsonObject { ["baseURL"] = baseUrl });
        await cookieClient.Request("/set-cookie", new JsonObject { ["credentials"] = "include" });
        var withCookie = await cookieClient.Request("/cookie", new JsonObject { ["credentials"] = "include", ["params"] = null });
        Assert.Equal("sid=abc123", withCookie.Data!["cookie"]!.ToString());
        var withoutCookie = await cookieClient.Request("/cookie");
        Assert.Equal("", withoutCookie.Data!["cookie"]!.ToString());

        IHttpProvider fetchProvider = fetch;
        Assert.Throws<NotSupportedException>(() => fetchProvider.Create(new JsonObject()));
        Assert.Throws<NotSupportedException>(() => fetchProvider.AddRequestInterceptor(Task.FromResult));
        Assert.Throws<NotSupportedException>(() => fetchProvider.AddResponseInterceptor(Task.FromResult));
        Assert.Throws<NotSupportedException>(() => fetchProvider.AddErrorInterceptor(Task.FromResult));
      }
    }
    finally { await app.StopAsync(); }
  }
}
