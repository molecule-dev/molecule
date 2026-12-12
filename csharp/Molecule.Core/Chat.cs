using System.Text.Json.Nodes;

namespace Molecule.Core;

public interface IChatProvider
{
  string Name { get; }
  IAsyncEnumerable<JsonObject> ChatAsync(JsonObject options, CancellationToken cancel = default);
}
