using Molecule.Core;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class AccessTests
{
  [Fact]
  public async Task PublishedConfigurationAndPermissions()
  {
    var data = JsonNode.Parse(await Published.Run("access.mjs"))!;
    var env = new EnvironmentConfig(new Dictionary<string, string?>());
    int index = 0;
    foreach (var item in data["values"]!.AsArray()) env.Set("k" + index++, item);
    Assert.True(JsonNode.DeepEquals(data["all"], JsonSerializer.SerializeToNode(env.GetAll())));
    Assert.Equal(data["required"]!.ToString(), Assert.Throws<InvalidOperationException>(() => env.GetRequired("absent")).Message);
    Assert.False(env.Has("absent")); Assert.True(env.Has("k0"));
    Assert.Equal("", env.GetRequired("k0")); Assert.Equal("default", env.Get("absent", "default"));
    foreach (var row in data["checks"]!.AsArray())
    {
      var actual = env.Validate(row!["schema"]!.AsArray());
      Assert.True(JsonNode.DeepEquals(row["expected"], actual), $"expected {row["expected"]}, got {actual}");
    }

    // Non-finite numeric formatting via Set()
    var nonFiniteEnv = new EnvironmentConfig(new Dictionary<string, string?>());
    nonFiniteEnv.Set("nan", double.NaN);
    nonFiniteEnv.Set("posInf", double.PositiveInfinity);
    nonFiniteEnv.Set("negInf", double.NegativeInfinity);
    nonFiniteEnv.Set("negZero", -0.0);
    nonFiniteEnv.Set("zero", 0.0);
    nonFiniteEnv.Set("float", 1.5);
    Assert.True(JsonNode.DeepEquals(data["nonFinite"], JsonSerializer.SerializeToNode(nonFiniteEnv.GetAll())));
    var nonFiniteFloatEnv = new EnvironmentConfig(new Dictionary<string, string?>());
    nonFiniteFloatEnv.Set("nan", float.NaN);
    nonFiniteFloatEnv.Set("posInf", float.PositiveInfinity);
    nonFiniteFloatEnv.Set("negInf", float.NegativeInfinity);
    nonFiniteFloatEnv.Set("negZero", -0.0f);
    nonFiniteFloatEnv.Set("zero", 0.0f);
    nonFiniteFloatEnv.Set("float", 1.5f);
    Assert.True(JsonNode.DeepEquals(data["nonFinite"], JsonSerializer.SerializeToNode(nonFiniteFloatEnv.GetAll())));

    // Live process environment mode (environment == null)
    var liveKey = "MOL_CFG_LIVE_TEST_" + Guid.NewGuid().ToString("N");
    var liveProvider = new EnvironmentConfig();
    try
    {
      Environment.SetEnvironmentVariable(liveKey, null);
      var liveExpected = data["live"]!.AsObject();
      Assert.Equal(liveExpected["before"]!["has"]!.GetValue<bool>(), liveProvider.Has(liveKey));
      Assert.Equal(liveExpected["before"]!["get"]!.ToString(), liveProvider.Get(liveKey, "fb"));

      Environment.SetEnvironmentVariable(liveKey, "from-env");
      Assert.Equal(liveExpected["fromEnv"]!["has"]!.GetValue<bool>(), liveProvider.Has(liveKey));
      Assert.Equal(liveExpected["fromEnv"]!["get"]!.ToString(), liveProvider.Get(liveKey));
      Assert.Equal(liveExpected["fromEnv"]!["required"]!.ToString(), liveProvider.GetRequired(liveKey));
      Assert.Equal(liveExpected["fromEnv"]!["inAll"]!.ToString(), liveProvider.GetAll()[liveKey]);

      liveProvider.Set(liveKey, 99);
      Assert.Equal(liveExpected["afterSet"]!["processVal"]!.ToString(), Environment.GetEnvironmentVariable(liveKey));
      Assert.Equal(liveExpected["afterSet"]!["get"]!.ToString(), liveProvider.Get(liveKey));
      Assert.Equal(liveExpected["afterSet"]!["inAll"]!.ToString(), liveProvider.GetAll()[liveKey]);

      Environment.SetEnvironmentVariable(liveKey, null);
      Assert.Equal(liveExpected["afterDelete"]!["has"]!.GetValue<bool>(), liveProvider.Has(liveKey));
      Assert.Equal(liveExpected["afterDelete"]!["get"]!.ToString(), liveProvider.Get(liveKey, "fb"));
    }
    finally
    {
      Environment.SetEnvironmentVariable(liveKey, null);
    }

    // Config facade wired to EnvironmentConfig
    {
      var facadeExpected = data["facade"]!.AsObject();
      var cfg = new Config(new Bonds([]));
      Assert.Equal(facadeExpected["hasBefore"]!.GetValue<bool>(), cfg.HasProvider());
      Assert.Equal(facadeExpected["missingError"]!.ToString(), Assert.Throws<InvalidOperationException>(() => cfg.GetProvider()).Message);
      var backing = new EnvironmentConfig(new Dictionary<string, string?>
      {
        ["STR"] = "hello",
        ["BOOL_T"] = "TRUE",
        ["BOOL_1"] = "1",
        ["BOOL_YES"] = "Yes",
        ["BOOL_F"] = "false",
        ["BOOL_NO"] = "no",
        ["NUM_INT"] = "42",
        ["NUM_HEX"] = "0x10",
        ["NUM_BAD"] = "nope",
        ["JSON_OK"] = "{\"a\":1,\"b\":[2,3]}",
        ["JSON_BAD"] = "{bad",
      });
      cfg.SetProvider(backing);
      Assert.Equal(facadeExpected["hasAfter"]!.GetValue<bool>(), cfg.HasProvider());
      Assert.Equal(facadeExpected["sameProvider"]!.GetValue<bool>(), ReferenceEquals(cfg.GetProvider(), backing));
      Assert.Equal(facadeExpected["getStr"]!.ToString(), cfg.Get("STR"));
      Assert.Equal(facadeExpected["getMissFallback"]!.ToString(), cfg.Get("MISS", "fb"));
      Assert.Equal(facadeExpected["getString"]!.ToString(), cfg.GetString("STR"));
      Assert.Equal(facadeExpected["getRequired"]!.ToString(), cfg.GetRequired("STR"));
      Assert.Equal(facadeExpected["hasStr"]!.GetValue<bool>(), cfg.Has("STR"));
      Assert.Equal(facadeExpected["hasMiss"]!.GetValue<bool>(), cfg.Has("MISS"));

      var bools = facadeExpected["booleans"]!.AsObject();
      Assert.Equal(bools["t"]!.GetValue<bool>(), cfg.GetBoolean("BOOL_T"));
      Assert.Equal(bools["one"]!.GetValue<bool>(), cfg.GetBoolean("BOOL_1"));
      Assert.Equal(bools["yes"]!.GetValue<bool>(), cfg.GetBoolean("BOOL_YES"));
      Assert.Equal(bools["f"]!.GetValue<bool>(), cfg.GetBoolean("BOOL_F"));
      Assert.Equal(bools["no"]!.GetValue<bool>(), cfg.GetBoolean("BOOL_NO"));
      Assert.Equal(bools["missDefault"]!.GetValue<bool>(), cfg.GetBoolean("MISS", true));
      Assert.Null(cfg.GetBoolean("MISS"));

      var nums = facadeExpected["numbers"]!.AsObject();
      Assert.Equal(nums["int"]!.GetValue<double>(), cfg.GetNumber("NUM_INT"));
      Assert.Equal(nums["hex"]!.GetValue<double>(), cfg.GetNumber("NUM_HEX"));
      Assert.Equal(nums["badDefault"]!.GetValue<double>(), cfg.GetNumber("NUM_BAD", 7));
      Assert.Null(cfg.GetNumber("NUM_BAD"));
      Assert.Equal(nums["missDefault"]!.GetValue<double>(), cfg.GetNumber("MISS", 9));
      Assert.Null(cfg.GetNumber("MISS"));

      var jsonExpected = facadeExpected["json"]!.AsObject();
      Assert.True(JsonNode.DeepEquals(jsonExpected["ok"], cfg.GetJson("JSON_OK")));
      Assert.True(JsonNode.DeepEquals(jsonExpected["badDefault"], cfg.GetJson("JSON_BAD", new JsonObject { ["d"] = 1 })));
      Assert.True(JsonNode.DeepEquals(jsonExpected["missDefault"], cfg.GetJson("MISS", new JsonObject { ["d"] = 2 })));
      Assert.Null(cfg.GetJson("MISS"));

      Assert.True(JsonNode.DeepEquals(facadeExpected["validation"], cfg.Validate(facadeExpected["schema"]!.AsArray())));
    }

    // Localized config.error.* via both Translation and ITranslator constructors
    {
      var locExpected = data["localized"]!.AsObject();
      var translations = locExpected["translations"]!.AsObject();
      var locSchema = locExpected["schema"]!.AsArray();
      Dictionary<string, string?> MakeLocDict() => new()
      {
        ["badNum"] = "abc",
        ["lowNum"] = "2",
        ["highNum"] = "99",
        ["badBool"] = "maybe",
        ["badJson"] = "{oops",
        ["badPat"] = "xyz",
        ["badEnum"] = "delta",
      };

      var translation = new Translation(new Bonds([]));
      translation.AddTranslations("es", translations.DeepClone().AsObject());
      translation.SetLocale("es");
      var locViaTranslation = new EnvironmentConfig(MakeLocDict(), translation);
      Assert.Equal(locExpected["requiredError"]!.ToString(), Assert.Throws<InvalidOperationException>(() => locViaTranslation.GetRequired("missing")).Message);
      Assert.True(JsonNode.DeepEquals(locExpected["validation"], locViaTranslation.Validate(locSchema)));

      var translator = new LocaleTranslator();
      translator.AddTranslations("es", translations.DeepClone().AsObject());
      translator.SetLocale("es");
      var locViaTranslator = new EnvironmentConfig(translator, MakeLocDict());
      Assert.Equal(locExpected["requiredError"]!.ToString(), Assert.Throws<InvalidOperationException>(() => locViaTranslator.GetRequired("missing")).Message);
      Assert.True(JsonNode.DeepEquals(locExpected["validation"], locViaTranslator.Validate(locSchema)));
    }

    foreach (var trace in data["traces"]!.AsArray())
    {
      var p = new CustomPermissions(trace!["wildcards"]!.GetValue<bool>());
      foreach (var step in trace["steps"]!.AsArray())
      {
        var args = step!["args"]!.AsArray();
        string A(int i) => args[i]!.ToString();
        JsonElement E(int i) => args[i].Deserialize<JsonElement>();
        object? output = null;
        switch (step["op"]!.ToString())
        {
          case "createRole": output = await p.CreateRole(E(0)); break;
          case "assign": await p.Assign(A(0), A(1), args.Count > 2 ? A(2) : null); break;
          case "revoke": await p.Revoke(A(0), A(1), args.Count > 2 ? A(2) : null); break;
          case "can": output = await p.Can(A(0), A(1), A(2), args.Count > 3 ? E(3) : null); break;
          case "deleteRole": await p.DeleteRole(A(0)); break;
          case "getRoles": output = await p.GetRoles(A(0)); break;
          case "getPermissions": output = await p.GetPermissions(A(0)); break;
          case "addPermission": await p.AddPermission(A(0), E(1)); break;
          case "removePermission": await p.RemovePermission(A(0), A(1)); break;
          default: throw new InvalidOperationException();
        }
        Assert.True(JsonNode.DeepEquals(step["result"], JsonSerializer.SerializeToNode(output)), step.ToString());
      }
      var role = await p.CreateRole(JsonSerializer.SerializeToElement(new { name = "auto", permissions = new[] { new { action = "view", resource = "doc" } } }));
      Assert.Matches(@"^perm-\d+-[a-z0-9]{6}$", role.GetProperty("permissions")[0].GetProperty("id").GetString()!);
    }
  }
}
