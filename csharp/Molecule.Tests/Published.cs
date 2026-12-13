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
      RedirectStandardOutput = true,
      RedirectStandardError = true
    })!;
    if (input is not null) { await node.StandardInput.WriteAsync(input); node.StandardInput.Close(); }
    var stdoutTask = node.StandardOutput.ReadToEndAsync();
    var stderrTask = node.StandardError.ReadToEndAsync();
    await Task.WhenAll(node.WaitForExitAsync(), stdoutTask, stderrTask);
    var expected = await stdoutTask;
    var stderr = await stderrTask;
    Assert.True(node.ExitCode == 0, $"{script} exited {node.ExitCode}: {stderr}");
    return expected.Trim();
  }
}
