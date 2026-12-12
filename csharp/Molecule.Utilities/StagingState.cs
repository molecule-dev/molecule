using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Utilities;

public sealed class StagingState(string projectPath)
{
  public string StatePath { get; } = Path.Combine(projectPath, ".molecule", "staging.json");
  private static readonly JsonSerializerOptions Format = new() { WriteIndented = true, Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };
  public async Task<JsonObject> LoadState()
  {
    try { return JsonNode.Parse(await File.ReadAllTextAsync(StatePath))!.AsObject(); }
    catch (Exception e) when (e is IOException or UnauthorizedAccessException or JsonException)
    {
      return new() { ["version"] = 1, ["environments"] = new JsonObject() };
    }
  }
  public async Task SaveState(JsonObject state)
  {
    Directory.CreateDirectory(Path.GetDirectoryName(StatePath)!);
    await File.WriteAllTextAsync(StatePath, state.ToJsonString(Format) + "\n");
  }
  public async Task AddEnvironment(JsonObject record)
  {
    var state = await LoadState();
    state["environments"]![record["slug"]!.ToString()] = record.DeepClone();
    await SaveState(state);
  }
  public async Task RemoveEnvironment(string slug)
  {
    var state = await LoadState();
    state["environments"]!.AsObject().Remove(slug);
    await SaveState(state);
  }
  public async Task<JsonObject?> GetEnvironment(string slug) => (await LoadState())["environments"]?[slug]?.AsObject();
  public async Task<JsonObject[]> ListEnvironments() => (await LoadState())["environments"]!.AsObject().Select(pair => pair.Value!.AsObject()).ToArray();
  public async Task<(int Api, int App, int Db)> AllocatePort(int start, int end)
  {
    HashSet<int> used = [];
    foreach (var item in await ListEnvironments())
      foreach (var key in new[] { "api", "app", "db" })
        if (item["ports"]?[key] is JsonValue value && value.GetValue<int>() != 0) used.Add(value.GetValue<int>());
    List<int> ports = [];
    for (long port = start; port <= end && ports.Count < 3; port++) if (!used.Contains((int)port)) ports.Add((int)port);
    if (ports.Count < 3) throw new InvalidOperationException($"No free ports available in range {start}-{end}. Tear down unused staging environments with 'mlcl stage down'.");
    return (ports[0], ports[1], ports[2]);
  }
}
