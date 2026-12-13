using Microsoft.Extensions.Configuration;
namespace Molecule.Core;

public interface IOAuthAuthorization
{
  string? GetAuthorizeUrl(string state, string? redirectUri = null, string? codeChallenge = null, string? codeChallengeMethod = null);
}
public sealed class OAuthAuthorization(string name, IConfiguration config) : IOAuthAuthorization
{
  private static readonly Dictionary<string, (string Url, string Scope)> Providers = new()
  {
    ["apple"] = ("https://appleid.apple.com/auth/authorize", "name email"),
    ["discord"] = ("https://discord.com/oauth2/authorize", "identify email"),
    ["facebook"] = ("https://www.facebook.com/dialog/oauth", "email,public_profile"),
    ["github"] = ("https://github.com/login/oauth/authorize", "read:user user:email"),
    ["gitlab"] = ("https://gitlab.com/oauth/authorize", "read_user"),
    ["google"] = ("https://accounts.google.com/o/oauth2/v2/auth", "openid email profile"),
    ["linkedin"] = ("https://www.linkedin.com/oauth/v2/authorization", "openid profile email"),
    ["microsoft"] = ("https://login.microsoftonline.com/{tenant}/oauth2/v2.0/authorize", "openid email profile User.Read"),
    ["slack"] = ("https://slack.com/openid/connect/authorize", "openid profile email"),
    ["twitter"] = ("https://x.com/i/oauth2/authorize", "users.read tweet.read")
  };
  public static bool Supports(string name) => Providers.ContainsKey(name);
  public string? GetAuthorizeUrl(string state, string? redirectUri = null, string? codeChallenge = null, string? codeChallengeMethod = null)
  {
    var prefix = "OAUTH_" + name.ToUpperInvariant() + "_";
    if (config[prefix + "CLIENT_ID"] is not { Length: > 0 } clientId) return null;
    if (string.IsNullOrWhiteSpace(state)) throw new ArgumentException("OAuth state is required");
    var (endpoint, scope) = Providers[name];
    if (name == "microsoft") endpoint = endpoint.Replace("{tenant}", NativeHttpProvider.Encode(config[prefix + "TENANT_ID"] is { Length: > 0 } tenant ? tenant : "common"));
    else if (name == "apple") { if (string.IsNullOrEmpty(redirectUri)) redirectUri = config["APP_ORIGIN"]; }
    else if (config[prefix + "AUTHORIZE_URL"] is { Length: > 0 } custom) endpoint = custom;
    if (!Uri.TryCreate(endpoint, UriKind.Absolute, out var uri))
      throw new ArgumentException(name == "github" ? "Invalid URL" : "OAuth authorize endpoint requires HTTP or HTTPS");
    if (uri.Scheme is not ("http" or "https"))
      throw new ArgumentException("OAuth authorize endpoint requires HTTP or HTTPS");
    if (uri.UserInfo.Length != 0)
      throw new ArgumentException(name == "github" ? "OAuth authorize endpoint cannot include credentials" : "OAuth authorize endpoint requires HTTP or HTTPS");
    Dictionary<string, string> fields = [];
    if (name is "linkedin" or "twitter") fields["response_type"] = "code";
    fields["client_id"] = clientId;
    if (name == "microsoft") fields["response_type"] = "code";
    if (!string.IsNullOrEmpty(redirectUri)) fields["redirect_uri"] = redirectUri;
    if (name != "github") fields["response_type"] = "code";
    if (name is "microsoft" or "apple") fields["response_mode"] = name == "apple" ? "form_post" : "query";
    if (name is "github" or "gitlab") fields["state"] = state;
    fields["scope"] = scope;
    fields["state"] = state;
    if (name is not ("apple" or "facebook" or "linkedin") && !string.IsNullOrEmpty(codeChallenge))
    {
      fields["code_challenge"] = codeChallenge;
      fields["code_challenge_method"] = codeChallengeMethod ?? "S256";
    }
    return OAuthClient.WithQuery(uri, fields);
  }
}
