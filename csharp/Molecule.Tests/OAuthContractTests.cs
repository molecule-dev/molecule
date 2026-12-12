using Molecule.Core;
using System.Reflection;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class OAuthContractTests
{
  static string TypeName(Type type)
  {
    var t = Nullable.GetUnderlyingType(type) ?? type;
    if (t == typeof(bool)) return "boolean";
    if (t == typeof(string)) return "string";
    if (t == typeof(JsonObject)) return "Record<string, unknown>";
    if (t.IsEnum) return string.Join(" | ", Enum.GetValues(t).Cast<object>().Select(v => "'" + JsonSerializer.SerializeToNode(v) + "'"));
    return t.Name;
  }
  static JsonObject Describe(IEnumerable<ParameterInfo> args)
  {
    var result = new JsonObject();
    var nullable = new NullabilityInfoContext();
    foreach (var p in args)
    {
      var optional = nullable.Create(p).ReadState == NullabilityState.Nullable;
      Assert.Equal(optional, p.IsOptional);
      result[JsonNamingPolicy.CamelCase.ConvertName(p.Name!)] = new JsonArray(TypeName(p.ParameterType), optional);
    }
    return result;
  }
  sealed class Source(JsonNode? value) : IOAuthVerifier, IOAuthAuthorization
  {
    public Task<JsonObject?> Verify(string code, string? verifier = null, string? redirectUri = null)
    {
      Assert.Equal(("abc", "challenge", "https://app.example/callback"), (code, verifier, redirectUri));
      return Task.FromResult(value?.AsObject());
    }
    public string? GetAuthorizeUrl(string state, string? redirectUri = null, string? codeChallenge = null, string? codeChallengeMethod = null) => string.Join("|", state, redirectUri, codeChallenge, codeChallengeMethod);
  }
  [Fact]
  public async Task PublishedSignaturesAndProfiles()
  {
    var expected = JsonNode.Parse(await Published.Run("oauth-contracts.mjs"))!;
    Assert.Empty(expected["runtime"]!.AsArray());
    var types = new JsonObject();
    foreach (var t in new[] { typeof(OAuthUserProps), typeof(OAuthAuthorizeUrlParams), typeof(OAuthProviderConfig) }) types[t.Name] = Describe(t.GetConstructors().Single().GetParameters());
    foreach (var t in new[] { typeof(OAuthVerifier), typeof(OAuthAuthorizeUrlBuilder) })
    {
      var method = t.GetMethod("Invoke")!;
      var ret = new NullabilityInfoContext().Create(method.ReturnParameter);
      static string NullableResult(NullabilityInfo n) => TypeName(n.Type) + (n.ReadState == NullabilityState.Nullable ? " | null" : "");
      string result = ret.Type.IsGenericType && ret.Type.GetGenericTypeDefinition() == typeof(Task<>) ? "Promise<" + NullableResult(ret.GenericTypeArguments.Single()) + ">" : NullableResult(ret);
      types[t.Name] = new JsonObject { ["args"] = Describe(method.GetParameters()), ["result"] = result };
    }
    Assert.True(JsonNode.DeepEquals(expected["types"], types), types.ToJsonString());
    var profiles = JsonNode.Parse(await Published.Run("oauth-verify.mjs"))!.AsArray();
    Assert.Equal(112, profiles.Count);
    int accepted = 0;
    foreach (var entry in profiles)
    {
      var value = entry!["outcome"]!["result"];
      var source = new Source(value);
      var config = OAuthProviderConfig.From(entry["name"]!.ToString(), source, source);
      var result = await config.Verify("abc", "challenge", "https://app.example/callback");
      if (result != null) accepted++;
      Assert.True(JsonNode.DeepEquals(value, JsonSerializer.SerializeToNode(result, JsonSerializerOptions.Web)), entry["name"]!.ToString());
      Assert.Equal("state|uri|challenge|plain", config.GetAuthorizeUrl!(new("state", "uri", "challenge", ChallengeMethod.Plain)));
      Assert.Equal("state|||S256", config.GetAuthorizeUrl!(new("state", CodeChallengeMethod: ChallengeMethod.S256)));
      Assert.Equal("state|||", config.GetAuthorizeUrl!(new("state")));
    }
    Assert.True(accepted > 0);
  }
}
