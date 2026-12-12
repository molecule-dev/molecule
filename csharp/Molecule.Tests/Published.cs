using System.Diagnostics;

namespace Molecule.Tests;

internal static class Published
{
  internal static async Task<string> Run(string script)
  {
    using var node = Process.Start(new ProcessStartInfo("node")
    {
      ArgumentList = { Path.Combine(AppContext.BaseDirectory, "../../../../reference", script) },
      RedirectStandardOutput = true
    })!;
    var expected = await node.StandardOutput.ReadToEndAsync();
    await node.WaitForExitAsync();
    Assert.Equal(0, node.ExitCode);
    return expected.Trim();
  }
}
