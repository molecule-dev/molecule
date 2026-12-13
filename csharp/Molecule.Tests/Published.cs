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
    var stdoutTask = node.StandardOutput.ReadToEndAsync();
    var stderrTask = node.StandardError.ReadToEndAsync();
    if (input is not null)
    {
      try { await node.StandardInput.WriteAsync(input); }
      catch (IOException) { }
      try { node.StandardInput.Close(); }
      catch (IOException) { }
    }
    await Task.WhenAll(node.WaitForExitAsync(), stdoutTask, stderrTask);
    var expected = await stdoutTask;
    var stderr = await stderrTask;
    Assert.True(node.ExitCode == 0, $"{script} exited {node.ExitCode}: {stderr}");
    return expected.Trim();
  }
}
