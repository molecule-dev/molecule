using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;

namespace Molecule.Core;

public sealed record OAuthUserProps(string Username, string OauthServer, string OauthId, JsonObject OauthData,
 [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Name = null,
 [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Bio = null,
 [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Avatar = null,
 [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Email = null,
 [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] bool? EmailVerified = null);

[JsonConverter(typeof(JsonStringEnumConverter<ChallengeMethod>))]
public enum ChallengeMethod { S256, [JsonStringEnumMemberName("plain")] Plain }
public sealed record OAuthAuthorizeUrlParams(string State,
 [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? RedirectUri = null,
 [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? CodeChallenge = null,
 [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] ChallengeMethod? CodeChallengeMethod = null);
public delegate Task<OAuthUserProps?> OAuthVerifier(string code, string? codeVerifier = null, string? redirectUri = null);
public delegate string? OAuthAuthorizeUrlBuilder(OAuthAuthorizeUrlParams @params);
public sealed record OAuthProviderConfig(string ServerName, OAuthVerifier Verify, OAuthAuthorizeUrlBuilder? GetAuthorizeUrl = null)
{
  public static OAuthProviderConfig From(string serverName, IOAuthVerifier verifier, IOAuthAuthorization? authorize = null) => new(serverName,
  async (code, verifierCode, uri) => (await verifier.Verify(code, verifierCode, uri))?.Deserialize<OAuthUserProps>(JsonSerializerOptions.Web),
  authorize == null ? null : input => authorize.GetAuthorizeUrl(input.State, input.RedirectUri, input.CodeChallenge, input.CodeChallengeMethod switch { ChallengeMethod.Plain => "plain", ChallengeMethod.S256 => "S256", _ => null }));
}
