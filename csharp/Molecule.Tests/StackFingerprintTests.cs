using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using Molecule.Utilities;

namespace Molecule.Tests;

public class StackFingerprintTests
{
  private static readonly JsonSerializerOptions WebOmitNull = new(JsonSerializerDefaults.Web)
  {
    DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
  };

  [Fact]
  public async Task PublishedStackFingerprint()
  {
    var expected = JsonNode.Parse(await Published.Run("stack-fingerprint.mjs"))!.AsObject();
    var v8Stack = string.Join('\n',
      "TypeError: Cannot read properties of undefined",
      "    at Object.handleRequest [as run] (file:///Users/alice/repo/src/handlers/user.abc123def.js?t=99:42:17)",
      "    at new Worker (C:\\Users\\bob\\app\\node_modules\\@scope\\pkg@1.2.3\\dist\\worker-deadbeef12.mjs:10:4)",
      "    at eval (eval at outer (/private/var/folders/xx/yy/T/run/index.js:1:1), <anonymous>:2:3)",
      "    at /var/folders/aa/bb/T/src/bare.js:7:8",
      "    at <anonymous>",
      "    at Array.forEach (native)",
      "    at node:internal/timers:512:7");
    var mozStack = string.Join('\n',
      "handle@https://app.example/app/main.abcdef12.js?v=1:12:34",
      "@https://app.example/lib/outer.js line 1 > eval:5:6",
      "unparseable custom line here");

    var v8Frames = StackFingerprint.ParseStackFrames(v8Stack);
    var mozFrames = StackFingerprint.ParseStackFrames(mozStack);

    static void AssertJson(JsonNode? exp, object actual)
    {
      var obs = JsonSerializer.SerializeToNode(actual, WebOmitNull);
      Assert.True(JsonNode.DeepEquals(exp, obs), $"expected {exp}, got {obs}");
    }

    AssertJson(expected["v8Frames"], v8Frames);
    AssertJson(expected["mozFrames"], mozFrames);
    Assert.Empty(StackFingerprint.ParseStackFrames(""));
    AssertJson(expected["v8Normalized"], v8Frames.Select(f => StackFingerprint.NormalizeFrame(f)).ToArray());
    AssertJson(expected["mozNormalized"], mozFrames.Select(f => StackFingerprint.NormalizeFrame(f)).ToArray());
    AssertJson(expected["customNormalized"], StackFingerprint.NormalizeFrame(v8Frames[0], new(PathNormalizers: [p => p.StartsWith("src/", StringComparison.Ordinal) ? "custom/" + p[4..] : p])));

    FingerprintInput[] inputs =
    [
      new("TypeError", "msg 1", v8Stack),
      new("TypeError", "msg 2", v8Stack.Replace("/Users/alice/repo/", "/home/ci/work/", StringComparison.Ordinal).Replace(":42:17", ":99:1", StringComparison.Ordinal)),
      new("RangeError", "out of range", mozStack),
      new("Error", "bare only"),
      new("Error", "bare only"),
      new("Error", "bare only"),
      new(),
    ];

    AssertJson(expected["fingerprintsDefault"], inputs.Select(i => StackFingerprint.FingerprintError(i)).ToArray());
    AssertJson(expected["fingerprintsWithMsg"], inputs.Select(i => StackFingerprint.FingerprintError(i, new(TopFrames: 2, IncludeType: true, IncludeMessage: true))).ToArray());
    AssertJson(expected["fingerprintsNoType"], inputs.Select(i => StackFingerprint.FingerprintError(i, new(IncludeType: false))).ToArray());
    AssertJson(expected["grouped"], StackFingerprint.GroupErrors(inputs));
  }
}
