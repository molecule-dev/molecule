namespace Molecule.Core.Delegates;

public delegate string TemplateHelper(params object?[] arguments);
public sealed record CompiledTemplate(string Id, string Source, object Compiled);
public sealed record TemplateOptions(bool? Escape = null, IReadOnlyDictionary<string, TemplateHelper>? Helpers = null, IReadOnlyDictionary<string, string>? Partials = null);

public interface IStreamingEncryptionProvider : IEncryptionProvider
{
  Stream EncryptStream(Stream destination, string? context = null);
  Stream EncryptStream(Stream destination, string? context, int? chunkBytes) => EncryptStream(destination, context);
  Stream DecryptStream(Stream source, string? context = null);
}
public sealed class EncryptionStreamError(string code, string message, Exception? cause = null) : Exception(message, cause)
{
  public const string Format = "mol-aead-chunked-v2";
  public const string ErrorName = nameof(EncryptionStreamError);
  public string Code => code;
  public static bool IsEncryptionStreamError(Exception error) => error is EncryptionStreamError { Code: "bad-header" or "unknown-key-version" or "unknown-key" or "auth" or "truncated" or "overflow" or "internal" };
  public static bool HasStreamEncryption(IEncryptionProvider provider) => provider is IStreamingEncryptionProvider;
}
