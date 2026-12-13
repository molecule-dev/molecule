using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Core;

public sealed record GitRepository(string FullName, string Url, bool? Private, string? DefaultBranch, double? SizeKb, string? UpdatedAt, string? Description);
public interface IGitForge : IGitProvider
{
  string Label { get; }
  string DefaultHost { get; }
  JsonObject Auth { get; }
  string? BasicAuthUsername { get; }
  string ApiBaseForHost(string host);
  JsonObject ApiHeaders(string? token);
  Task<GitRepository[]> ListRepositories(string host, string? token, int perPage, int page, CancellationToken cancel = default);
  Task<GitRepository?> GetRepository(string host, string? token, string path, CancellationToken cancel = default);
}
public sealed class GitForge(string id, IHttpProvider http) : IGitForge
{
  public string Id => id;
  public string Label => id switch { "github" => "GitHub", "gitlab" => "GitLab", "gitea" => "Gitea", "smolforge" => "SmolForge", _ => throw new ArgumentException("Unknown Git provider.") };
  public string DefaultHost => id == "smolforge" ? "forge.smol.ai" : id + ".com";
  public JsonObject Auth => id == "smolforge" ? new() { ["kind"] = "pat", ["tokensUrl"] = "https://forge.smol.ai/settings/tokens" } : new()
  {
    ["kind"] = "oauth",
    ["authorizeUrl"] = id == "gitlab" ? "https://gitlab.com/oauth/authorize" : $"https://{DefaultHost}/login/oauth/authorize",
    ["tokenUrl"] = id == "gitlab" ? "https://gitlab.com/oauth/token" : $"https://{DefaultHost}/login/oauth/access_token",
    ["scope"] = id switch { "gitlab" => "read_api read_repository write_repository", "gitea" => "write:repository", _ => "repo" }
  };
  public string? BasicAuthUsername => id switch { "smolforge" => null, "gitlab" => "oauth2", _ => "x-access-token" };
  public string ApiBaseForHost(string host)
  {
    if (!Regex.IsMatch(host, @"\A[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?(?::[0-9]{1,5})?\z", RegexOptions.NonBacktracking))
      throw new ArgumentException("Invalid git provider host: " + JsonSerializer.Serialize(host, new JsonSerializerOptions { Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping }));
    if (id == "github" && host == "github.com") return "https://api.github.com";
    return "https://" + host + "/api" + (id switch { "github" => "/v3", "gitlab" => "/v4", "gitea" => "/v1", _ => "" });
  }
  public JsonObject ApiHeaders(string? token)
  {
    var headers = new JsonObject { ["user-agent"] = "molecule-dev" };
    if (id != "gitlab") headers["accept"] = id == "github" ? "application/vnd.github+json" : "application/json";
    if (!string.IsNullOrEmpty(token)) headers["authorization"] = (id == "gitea" ? "token " : "Bearer ") + token;
    return headers;
  }
  private JsonObject Options(string? token) => new() { ["headers"] = ApiHeaders(token), ["timeout"] = 15000 };
  private GitRepository? Normalize(JsonNode? item, string host)
  {
    if (item is not JsonObject row) return null;
    string? Field(string key) => row[key]?.GetValueKind() == JsonValueKind.String ? row[key]!.GetValue<string>() : null;
    string? name, url, updated;
    double? size = null;
    bool? privacy;
    if (id is "gitlab" or "smolforge")
    {
      privacy = Field("visibility") is string visibility ? visibility != "public" : null;
      if (id == "gitlab")
      {
        name = Field("path_with_namespace"); url = Field("http_url_to_repo"); updated = Field("last_activity_at");
        if (row["statistics"]?["repository_size"] is { } bytes && bytes.GetValueKind() == JsonValueKind.Number) size = Math.Floor(bytes.Deserialize<double>() / 1024 + 0.5);
      }
      else
      {
        var user = row["owner"]?["username"]?.ToString();
        if (string.IsNullOrEmpty(user) || string.IsNullOrEmpty(Field("name"))) return null;
        name = user + "/" + Field("name"); url = $"https://{host}/{name}.git"; updated = Field("updated_at") ?? Field("created_at");
      }
    }
    else
    {
      name = Field("full_name"); url = Field("clone_url"); updated = Field(id == "github" ? "pushed_at" : "updated_at");
      privacy = row["private"]?.GetValueKind() switch { JsonValueKind.True => true, JsonValueKind.False => false, _ => null };
      if (row["size"]?.GetValueKind() == JsonValueKind.Number) size = row["size"]!.Deserialize<double>();
    }
    return string.IsNullOrEmpty(name) || string.IsNullOrEmpty(url) ? null : new(name, url, privacy, Field("default_branch"), size, updated, Field("description"));
  }
  public async Task<GitRepository[]> ListRepositories(string host, string? token, int perPage, int page, CancellationToken cancel = default)
  {
    var suffix = id switch
    {
      "github" => $"/user/repos?sort=pushed&per_page={perPage}&page={page}&affiliation=owner,collaborator,organization_member",
      "gitlab" => $"/projects?membership=true&order_by=last_activity_at&sort=desc&per_page={perPage}&page={page}&statistics=true",
      "gitea" => $"/user/repos?limit={perPage}&page={page}",
      _ => $"/repos?per_page={perPage}&page={page}"
    };
    var data = (await http.Get(ApiBaseForHost(host) + suffix, Options(token), cancel)).Data;
    if (id == "smolforge") data = data is JsonObject wrapper ? wrapper["repositories"] : null;
    return data?.AsArray().Select(row => Normalize(row, host)).OfType<GitRepository>().ToArray() ?? [];
  }
  public async Task<GitRepository?> GetRepository(string host, string? token, string path, CancellationToken cancel = default)
  {
    var suffix = id == "gitlab" ? "/projects/" + NativeHttpProvider.Encode(path) + "?statistics=true" : "/repos/" + string.Join("/", path.Split('/').Select(NativeHttpProvider.Encode));
    try
    {
      var data = (await http.Get(ApiBaseForHost(host) + suffix, Options(token), cancel)).Data;
      return Normalize(id == "smolforge" ? data?["repository"] ?? data : data, host);
    }
    catch (HttpFailure failure) when (failure.Response?.Status == 404) { return null; }
  }
}
