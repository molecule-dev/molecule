using Molecule.Core.Delegates;
using System.Buffers.Binary;
using System.Security.Cryptography;
using System.Text;

namespace Molecule.Core;

public sealed class AesEncryption(string key, int keyVersion = 1, IEnumerable<(int Version, string Key)>? priorKeys = null, int streamChunkBytes = 1024 * 1024)
  : AesKeyRing(key, keyVersion, priorKeys, false), IStreamingEncryptionProvider
{
  public static AesEncryption FromEnvironment(Func<string, string?>? env = null)
  {
    var key = (env ?? Environment.GetEnvironmentVariable)("ENCRYPTION_KEY");
    if (string.IsNullOrEmpty(key))
      throw new InvalidOperationException("ENCRYPTION_KEY environment variable is required for AES encryption provider");
    return new(key);
  }
  public int[] PruneKeyVersions(IEnumerable<int>? keep = null) => Prune(keep);
  public Stream EncryptStream(Stream destination, string? context = null) => EncryptStream(destination, context, streamChunkBytes);
  public Stream EncryptStream(Stream destination, string? context, int? chunkBytes) => EncryptStream(destination, context, chunkBytes ?? streamChunkBytes);
  public Stream EncryptStream(Stream destination, string? context, int chunkBytes)
  {
    var (version, active) = Active();
    if (chunkBytes is < 4096 or > 16777216) throw new EncryptionStreamError("internal", $"Stream chunk size must be a whole number of bytes between 4096 and 16777216; got {chunkBytes}.");
    var header = new byte[54];
    "MOLAEAD2"u8.CopyTo(header);
    BinaryPrimitives.WriteUInt16BigEndian(header.AsSpan(8), (ushort)version);
    BinaryPrimitives.WriteInt32BigEndian(header.AsSpan(10), chunkBytes);
    RandomNumberGenerator.Fill(header.AsSpan(14, 32));
    KeyId(active).CopyTo(header, 46);
    return new Records(destination, context, null, header, active);
  }
  static byte[] KeyId(byte[] key) => HMACSHA256.HashData(key, "mol-aead-chunked-v2/kid"u8)[..8];
  public Stream DecryptStream(Stream source, string? context = null) => new Records(source, context, Resolve, new byte[54], null);

  // The caller owns the underlying stream. A full record always precedes a separate final record.
  sealed class Records : Stream
  {
    readonly Stream inner;
    readonly Func<int, byte[]?>? resolve;
    readonly byte[] header, aad;
    readonly byte[] nonce = new byte[12];
    AesGcm? cipher;
    byte[] plain = [], sealedBytes = [];
    long counter;
    int offset, available;
    bool started, final, closed;
    public Records(Stream stream, string? context, Func<int, byte[]?>? lookup, byte[] prefix, byte[]? active)
    {
      inner = stream; resolve = lookup; header = prefix;
      aad = [.. header, .. Encoding.UTF8.GetBytes(context ?? ""), 0, 0, 0, 0, 0];
      if (active != null) Init(active);
    }
    void Init(byte[]? key)
    {
      if (!header.AsSpan(0, 8).SequenceEqual("MOLAEAD2"u8)) throw new EncryptionStreamError("bad-header", "This is not an encrypted stream (its header does not start with MOLAEAD2).");
      int version = BinaryPrimitives.ReadUInt16BigEndian(header.AsSpan(8));
      var size = BinaryPrimitives.ReadUInt32BigEndian(header.AsSpan(10));
      if (size is < 4096 or > 16777216) throw new EncryptionStreamError("bad-header", $"The encrypted stream's header names an invalid chunk size ({size} bytes).");
      key ??= resolve!(version) ?? throw new EncryptionStreamError("unknown-key-version", Missing(version));
      if (!CryptographicOperations.FixedTimeEquals(header.AsSpan(46), KeyId(key))) throw new EncryptionStreamError("unknown-key", $"The encrypted stream was written under a different key for key version {version} than the one configured (key id mismatch). Check the encryption key configuration.");
      Span<byte> material = stackalloc byte[40];
      HKDF.DeriveKey(HashAlgorithmName.SHA256, key, material, header.AsSpan(14, 32), "mol-aead-chunked-v2"u8);
      cipher = new AesGcm(material[..32], 16);
      material[32..].CopyTo(nonce);
      CryptographicOperations.ZeroMemory(material);
      header.CopyTo(aad, 0);
      plain = new byte[size]; sealedBytes = new byte[size + 16];
    }
    void Prepare(bool last)
    {
      if (counter > uint.MaxValue) throw new EncryptionStreamError("overflow", CanRead ? "The encrypted stream has more than 2^32 chunks." : "The stream is too long to encrypt: it would need more than 2^32 chunks. Use a larger chunk size.");
      BinaryPrimitives.WriteUInt32BigEndian(nonce.AsSpan(8), (uint)counter);
      BinaryPrimitives.WriteUInt32BigEndian(aad.AsSpan(aad.Length - 5), (uint)counter);
      aad[^1] = last ? (byte)1 : (byte)0;
    }
    async ValueTask Seal(bool last, CancellationToken cancel)
    {
      Prepare(last);
      cipher!.Encrypt(nonce, plain.AsSpan(0, offset), sealedBytes.AsSpan(0, offset), sealedBytes.AsSpan(offset, 16), aad);
      counter++;
      await inner.WriteAsync(sealedBytes.AsMemory(0, offset + 16), cancel).ConfigureAwait(false);
      offset = 0;
    }
    public override async ValueTask WriteAsync(ReadOnlyMemory<byte> data, CancellationToken cancel = default)
    {
      if (!CanWrite) throw new NotSupportedException();
      try
      {
        if (!started) { await inner.WriteAsync(header, cancel).ConfigureAwait(false); started = true; }
        while (!data.IsEmpty)
        {
          int n = Math.Min(data.Length, plain.Length - offset);
          data[..n].CopyTo(plain.AsMemory(offset)); offset += n; data = data[n..];
          if (offset == plain.Length) await Seal(false, cancel).ConfigureAwait(false);
        }
      }
      catch { Clear(); throw; }
    }
    public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancel = default)
    {
      if (!CanRead) throw new NotSupportedException();
      if (buffer.IsEmpty) return 0;
      try
      {
        if (!started)
        {
          int count = await inner.ReadAtLeastAsync(header, 54, false, cancel).ConfigureAwait(false);
          if (count < 54) throw new EncryptionStreamError("bad-header", $"The encrypted stream ended before its 54-byte header was complete ({count} byte(s)).");
          Init(null); started = true;
        }
        if (available == 0)
        {
          if (final) return 0;
          int count = await inner.ReadAtLeastAsync(sealedBytes, sealedBytes.Length, false, cancel).ConfigureAwait(false);
          if (count < 16) throw new EncryptionStreamError("truncated", $"The encrypted stream was truncated: it ended after {counter} chunk(s) without its final chunk.");
          final = count < sealedBytes.Length;
          Prepare(final);
          try { cipher!.Decrypt(nonce, sealedBytes.AsSpan(0, count - 16), sealedBytes.AsSpan(count - 16, 16), plain.AsSpan(0, count - 16), aad); }
          catch (AuthenticationTagMismatchException e) { throw new EncryptionStreamError("auth", $"Chunk {counter} of the encrypted stream failed authentication: the data or header was altered, chunks were reordered or cut, or the context does not match.", e); }
          counter++; offset = 0; available = count - 16;
        }
        int n = Math.Min(available, buffer.Length);
        plain.AsMemory(offset, n).CopyTo(buffer);
        offset += n; available -= n; return n;
      }
      catch { Clear(); throw; }
    }
    void Clear() { closed = true; cipher?.Dispose(); CryptographicOperations.ZeroMemory(plain); }
    public override async ValueTask DisposeAsync()
    {
      if (closed) return;
      try
      {
        if (CanWrite)
        {
          if (!started) await WriteAsync(ReadOnlyMemory<byte>.Empty).ConfigureAwait(false);
          await Seal(true, default).ConfigureAwait(false);
          await inner.FlushAsync().ConfigureAwait(false);
        }
      }
      finally { Clear(); GC.SuppressFinalize(this); }
    }
    protected override void Dispose(bool disposing) { if (disposing) DisposeAsync().AsTask().GetAwaiter().GetResult(); base.Dispose(disposing); }
    public override void Flush() => inner.Flush();
    public override Task FlushAsync(CancellationToken cancellationToken) => inner.FlushAsync(cancellationToken);
    public override int Read(byte[] buffer, int offset, int count) => ReadAsync(buffer.AsMemory(offset, count)).AsTask().GetAwaiter().GetResult();
    public override void Write(byte[] buffer, int offset, int count) => WriteAsync(buffer.AsMemory(offset, count)).AsTask().GetAwaiter().GetResult();
    public override bool CanRead => resolve != null && !closed;
    public override bool CanWrite => resolve == null && !closed;
    public override bool CanSeek => false;
    public override long Length => throw new NotSupportedException();
    public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
    public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
    public override void SetLength(long value) => throw new NotSupportedException();
  }
}
