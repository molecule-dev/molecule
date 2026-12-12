using Microsoft.Extensions.Configuration;
using System.Net;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Core;

public interface IOAuthVerifier
{
  Task<JsonObject?> Verify(string code, string? verifier = null, string? redirectUri = null);
}
public sealed class OAuthProfile(string name, IConfiguration config, HttpClient http) : IOAuthVerifier
{
  private static readonly Dictionary<string, (string Brand, string Token, string User)> Providers = new()
  {
    ["google"] = ("Google", "https://www.googleapis.com/oauth2/v4/token", "https://www.googleapis.com/oauth2/v3/userinfo"),
    ["github"] = ("GitHub", "https://github.com/login/oauth/access_token", "https://api.github.com/user"),
    ["gitlab"] = ("GitLab", "https://gitlab.com/oauth/token", "https://gitlab.com/api/v4/user"),
    ["discord"] = ("Discord", "https://discord.com/api/oauth2/token", "https://discord.com/api/users/@me"),
    ["facebook"] = ("Facebook", "https://graph.facebook.com/oauth/access_token", "https://graph.facebook.com/me?fields=id,name,email,picture.type(large)"),
    ["linkedin"] = ("LinkedIn", "https://www.linkedin.com/oauth/v2/accessToken", "https://api.linkedin.com/v2/userinfo"),
    ["slack"] = ("Slack", "https://slack.com/api/openid.connect.token", "https://slack.com/api/openid.connect.userInfo"),
    ["twitter"] = ("Twitter", "https://api.twitter.com/2/oauth2/token", "https://api.twitter.com/2/users/me")
  };
  public static bool Supports(string name) => Providers.ContainsKey(name);
  private string? Setting(string suffix, string? fallback = null) => config["OAUTH_" + name.ToUpperInvariant() + "_" + suffix] is { Length: > 0 } value ? value : fallback;
  private static string? Text(JsonNode? n) => n?.GetValueKind() == JsonValueKind.String && n.ToString() != "" ? n.ToString() : null;
  private static bool Yes(JsonNode? n) => n?.GetValueKind() == JsonValueKind.True;
  private static bool No(JsonNode? n) => n?.GetValueKind() == JsonValueKind.False;
  private async Task<JsonNode?> Call(string url, string? authorization, string? body = null)
  {
    using var request = new HttpRequestMessage(body == null ? HttpMethod.Get : HttpMethod.Post, url);
    if (body != null)
    {
      request.Content = new ByteArrayContent(Encoding.UTF8.GetBytes(body));
      request.Content.Headers.ContentType = new("application/x-www-form-urlencoded");
    }
    request.Headers.Accept.ParseAdd("application/json");
    if (authorization != null) request.Headers.Add("Authorization", authorization);
    using var deadline = new CancellationTokenSource(15000);
    using var response = await http.SendAsync(request, deadline.Token);
    if (!response.IsSuccessStatusCode)
    {
      if (body != null && response.StatusCode is HttpStatusCode.BadRequest or HttpStatusCode.Unauthorized)
      {
        var problem = JsonNode.Parse(await response.Content.ReadAsStringAsync(deadline.Token)) as JsonObject;
        if (Text(problem?["error"]) == "invalid_grant") return null;
      }
      throw new InvalidOperationException($"OAuth provider request failed ({(int)response.StatusCode})");
    }
    return JsonNode.Parse(await response.Content.ReadAsStringAsync(deadline.Token));
  }
  public async Task<JsonObject?> Verify(string code, string? verifier = null, string? redirectUri = null)
  {
    var (brand, tokenUrl, userUrl) = Providers[name];
    string? client = Setting("CLIENT_ID"), secret = Setting("CLIENT_SECRET");
    if (name is not ("google" or "twitter") && (client == null || secret == null)) throw new InvalidOperationException("The OAuth client ID and secret are required" + (name == "gitlab" ? "." : ""));
    if (string.IsNullOrEmpty(redirectUri)) redirectUri = config["APP_ORIGIN"];
    Dictionary<string, string?> fields = name switch
    {
      "linkedin" => new() { { "grant_type", "authorization_code" }, { "code", code }, { "redirect_uri", redirectUri }, { "client_id", client }, { "client_secret", secret } },
      "facebook" => new() { { "client_id", client }, { "client_secret", secret }, { "code", code }, { "redirect_uri", redirectUri } },
      _ => new() { { "client_id", client }, { "client_secret", name == "twitter" ? null : secret }, { "code", code }, { "code_verifier", verifier }, { "grant_type", "authorization_code" }, { "redirect_uri", redirectUri } }
    };
    var auth = name == "twitter" ? "Basic " + Convert.ToBase64String(Encoding.UTF8.GetBytes((client ?? "undefined") + ":" + (secret ?? "undefined"))) : null;
    static string Encode(string s) => Uri.EscapeDataString(s).Replace("%20", "+").Replace("~", "%7E").Replace("%2A", "*");
    var body = string.Join("&", fields.Where(p => p.Value != null).Select(p => p.Key + "=" + Encode(p.Value!)));
    var grant = await Call(Setting("TOKEN_URL", tokenUrl)!, auth, body) as JsonObject;
    if (grant == null) return null;
    if (name == "slack" && No(grant["ok"]))
    {
      if (Text(grant["error"]) is "invalid_client" or "invalid_client_id" or "bad_client_secret") throw new InvalidOperationException("Slack OAuth configuration rejected: " + grant["error"]);
      return null;
    }
    if (grant["access_token"] is not { } raw || raw.ToString() == "" || No(raw)) return null;
    if (Text(raw) is not { } token || token.Any(c => c < '!' || c > '~')) throw new InvalidOperationException("Invalid OAuth access token");
    var user = Setting("USER_URL", userUrl)!;
    if (name == "twitter" && !Microsoft.AspNetCore.WebUtilities.QueryHelpers.ParseQuery(new Uri(user).Query).ContainsKey("user.fields")) user = OAuthClient.WithQuery(new Uri(user), new() { { "user.fields", "description,profile_image_url" } });
    var data = await Call(user, "Bearer " + token) as JsonObject;
    if (name == "twitter") data = data?["data"] as JsonObject;
    if (name == "slack" && No(data?["ok"])) throw new InvalidOperationException("Slack userInfo request was rejected");
    var idField = data?[name is "slack" or "google" or "linkedin" ? "sub" : "id"];
    var id = Text(idField);
    if (name is "github" or "gitlab" && idField?.GetValueKind() == JsonValueKind.Number && idField.Deserialize<double>() is > 0 and <= 9007199254740991 and var number && double.IsInteger(number)) id = number.ToString("0", System.Globalization.CultureInfo.InvariantCulture);
    if (data == null || string.IsNullOrWhiteSpace(id)) throw new InvalidOperationException(brand + " profile has no valid user ID");
    string? Get(string key) => Text(data[key]);
    var email = Get("email");
    string? display = Get("name"), avatar = null, bio = null, handle = email;
    bool verified = false;
    switch (name)
    {
      case "google":
      case "linkedin":
      case "slack":
        if (display == null || name == "slack" && string.IsNullOrWhiteSpace(display))
        {
          display = string.Join(" ", new[] { Get("given_name"), Get("family_name") }.Where(s => name == "slack" ? !string.IsNullOrWhiteSpace(s) : s != null));
          if (name != "slack") display = display.Trim();
        }
        verified = Yes(data["email_verified"]) || name == "google" && Yes(data["verified_email"]);
        avatar = Get("picture");
        if (name == "slack") { avatar ??= Get("https://slack.com/user_image_512") ?? Get("https://slack.com/user_image_192"); handle ??= display == "" ? null : display; }
        break;
      case "discord":
        handle = Get("username"); display = Get("global_name") ?? handle; verified = Yes(data["verified"]);
        if (Get("avatar") is { } hash) avatar = $"https://cdn.discordapp.com/avatars/{Uri.EscapeDataString(id)}/{Uri.EscapeDataString(hash)}.png";
        break;
      case "facebook":
        if (data["picture"] is JsonObject picture && picture["data"] is JsonObject image && !Yes(image["is_silhouette"])) avatar = Text(image["url"]);
        break;
      case "twitter":
        handle = Get("username"); bio = Get("description");
        if (Get("profile_image_url") is { } imageUrl) avatar = new Regex("_normal").Replace(imageUrl, "_400x400", 1);
        break;
      case "github":
      case "gitlab":
        handle = Get(name == "github" ? "login" : "username"); bio = Get("bio"); avatar = Get("avatar_url");
        if (name == "github")
        {
          verified = true;
          try
          {
            if (await Call(Setting("EMAILS_URL", "https://api.github.com/user/emails")!, "Bearer " + token) is JsonArray emails)
              email = emails.OfType<JsonObject>().Where(e => Yes(e["verified"])).OrderByDescending(e => Yes(e["primary"])).Select(e => Text(e["email"])).FirstOrDefault(e => e != null) ?? email;
          }
          catch (Exception e) when (e is HttpRequestException or JsonException or InvalidOperationException or OperationCanceledException) {/* Additional verified addresses are optional. */}
        }
        else if (Get("confirmed_at") is { } confirmed)
          verified = Regex.IsMatch(confirmed, @"^[0-9]{4}-[0-9]{2}-[0-9]{2}T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:\.[0-9]+)?(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])\z") && DateOnly.TryParseExact(confirmed[..10], "yyyy-MM-dd", System.Globalization.CultureInfo.InvariantCulture, System.Globalization.DateTimeStyles.None, out _);
        break;
    }
    var result = new JsonObject { ["username"] = (handle ?? id) + "@" + name, ["emailVerified"] = email != null && verified, ["oauthServer"] = name, ["oauthId"] = id, ["oauthData"] = data.DeepClone() };
    if (!string.IsNullOrEmpty(display)) result["name"] = display;
    if (avatar != null) result["avatar"] = avatar;
    if (email != null) result["email"] = email;
    if (bio != null) result["bio"] = bio;
    return result;
  }
}
