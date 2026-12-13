using System.Text.Json.Nodes;
namespace Molecule.Core;

public sealed class ImageApi(Bonds bonds)
{
  private readonly ProviderAccess<IImageTransform> access = new(bonds, "image", "Image provider not configured. Call setProvider() first.");
  public IImageTransform GetProvider() => access.RequireProvider();
  public void SetProvider(IImageTransform provider) => access.SetProvider(provider);
  public bool HasProvider() => access.HasProvider();
  public Task<byte[]> Resize(byte[] image, JsonObject options) => GetProvider().Resize(image, options);
  public Task<byte[]> Crop(byte[] image, JsonObject options) => GetProvider().Crop(image, options);
  public Task<byte[]> ConvertFormat(byte[] image, string format, int? quality = null) => GetProvider().ConvertFormat(image, format, quality);
  public Task<byte[]> Thumbnail(byte[] image, int size) => GetProvider().Thumbnail(image, size);
  public Task<byte[]> Optimize(byte[] image, JsonObject? options = null) => GetProvider().Optimize(image, options);
  public Task<byte[]> Rotate(byte[] image, JsonObject options) => GetProvider().Rotate(image, options);
  public Task<byte[]> Flip(byte[] image) => GetProvider().Flip(image);
  public Task<byte[]> Flop(byte[] image) => GetProvider().Flop(image);
  public Task<JsonObject> GetMetadata(byte[] image) => GetProvider().GetMetadata(image);
}
