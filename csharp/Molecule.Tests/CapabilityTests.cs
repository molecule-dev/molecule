using Molecule.Core;
using Molecule.Core.Delegates;
using System.Reflection;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class CapabilityTests
{
  private sealed class Pdf : IPdfProvider
  {
    public Task<byte[]> FromHTML(string html, JsonElement? options = null) => throw new NotImplementedException();
    public Task<byte[]> FromTemplate(string template, JsonElement data, JsonElement? options = null) => throw new NotImplementedException();
    public Task<byte[]> Merge(byte[][] pdfs) => throw new NotImplementedException();
    public Task<byte[]> AddWatermark(byte[] pdf, string text, JsonElement? options = null) => throw new NotImplementedException();
    public Task<double> GetPageCount(byte[] pdf) => throw new NotImplementedException();
  }
  private sealed class Geo : IGeolocationProvider
  {
    public Task<JsonElement[]> Geocode(string address) => throw new NotImplementedException();
    public Task<JsonElement[]> ReverseGeocode(double lat, double lng) => throw new NotImplementedException();
    public double Distance(JsonElement from, JsonElement to, JsonElement? unit = null) => throw new NotImplementedException();
  }
  [Fact]
  public async Task PublishedOptionalCapabilities()
  {
    var registry = new Bonds([]);
    var pdf = new PdfApi(registry);
    var geo = new GeolocationApi(registry);
    pdf.SetProvider(new Pdf());
    geo.SetProvider(new Geo());
    List<string> messages = [];
    foreach (var call in new Func<Task>[] { () => pdf.GetMetadata([]), () => pdf.ToImages([]), () => geo.Autocomplete(""), () => geo.GetTimezone(0, 0) })
      messages.Add((await Assert.ThrowsAsync<NotSupportedException>(call)).Message);
    var expected = JsonNode.Parse(await Published.Run("capabilities.mjs"))!;
    Assert.Equal(8, expected["errors"]!.AsArray().Count);
    var errors = expected["errors"]!.AsArray().Select(row =>
    {
      var e = new EncryptionStreamError(row![0]!.ToString(), "sample", new Exception("cause"));
      return new object?[] { e.Code, e.GetType().Name, e.Message, e.InnerException?.Message, EncryptionStreamError.IsEncryptionStreamError(e) };
    });
    bool[] stream = [EncryptionStreamError.HasStreamEncryption(DispatchProxy.Create<IEncryptionProvider, RecordingProvider>()), EncryptionStreamError.HasStreamEncryption(DispatchProxy.Create<IStreamingEncryptionProvider, RecordingProvider>())];
    var actual = JsonSerializer.SerializeToNode(new { messages, errors, format = EncryptionStreamError.Format, name = EncryptionStreamError.ErrorName, stream });
    Assert.True(JsonNode.DeepEquals(expected, actual), $"expected {expected}, got {actual}");
  }
}
