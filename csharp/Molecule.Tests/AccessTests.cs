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
