using System.Diagnostics;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

internal static class Published
{
  internal static async Task<JsonNode> RunJson(string script, string? input = null) =>
    JsonNode.Parse(await Run(script, input))!;

  internal static async Task<string> Run(string script, string? input = null)
  {
    using var node = Process.Start(new ProcessStartInfo("node")
    {
      ArgumentList = { Path.Combine(AppContext.BaseDirectory, "../../../../reference", script) },
      RedirectStandardInput = input != null,
      RedirectStandardOutput = true
    })!;
    if (input is not null) { await node.StandardInput.WriteAsync(input); node.StandardInput.Close(); }
    var expected = await node.StandardOutput.ReadToEndAsync();
    await node.WaitForExitAsync();
    Assert.Equal(0, node.ExitCode);
    return expected.Trim();
  }
}
