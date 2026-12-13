using System.Buffers.Binary;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Molecule.Api;
using Molecule.Core;
using Molecule.Core.Delegates;

namespace Molecule.Tests;

public class EncryptionTests
{
  [Fact]
  public async Task PublishedBidirectionalAesAndWebCrypto()
  {
    var key = Convert.ToHexString(RandomNumberGenerator.GetBytes(32));
    var other = Convert.ToHexString(RandomNumberGenerator.GetBytes(32));
    const string context = "tenant/👋";
    var source = new AesEncryption(key, 3, [(7, other)], 4096);
    string[] values = ["", "abc", "🪷\0\nಕನ್ನಡ", "\uFEFFtest", new string('x', 4097)];
    var webSource = new WebCryptoAes(key, 3, [(7, other)]);
    var strings = await Task.WhenAll(values.Select(async value => new { value, webCipher = await webSource.Encrypt(value, context), cipher = await source.Encrypt(value, context) }));
    var frames = new List<object>(); var originals = new List<byte[]>();
    foreach (var size in new[] { 0, 1, 4095, 4096, 4097, 8192, 9001 })
    {
      var input = RandomNumberGenerator.GetBytes(size);
      using var destination = new MemoryStream();
      await using (var writer = source.EncryptStream(destination, context))
      {
        for (int i = 0; i < size; i += 251) await writer.WriteAsync(input.AsMemory(i, Math.Min(251, size - i)));
      }
      Assert.Equal(54 + size + 16 * (1 + size / 4096), destination.Length);
      originals.Add(input); frames.Add(new { input, cipher = destination.ToArray() });
    }
    var data = JsonNode.Parse(await Published.Run("encryption.mjs", JsonSerializer.Serialize(new { key, other, context, strings, frames })))!;
    foreach (bool web in new[] { true, false })
    {
      AesKeyRing Create(string k, int v = 1, (int, string)[]? prior = null) => web ? new WebCryptoAes(k, v, prior) : new AesEncryption(k, v, prior);
      var p = Create(key, 3, [(7, other)]);
      var peer = data[web ? "web" : "aes"]!;
      for (int i = 0; i < values.Length; i++)
      {
        var row = peer["cases"]![i]!;
        string value = values[i], hash = await p.Hash(value), cipher = row["cipher"]!.ToString();
        Assert.Equal(row["hash"]!.ToString(), hash);
        Assert.Equal(row["plain"]!.ToString(), await p.Decrypt(cipher, context));
        Assert.Equal(row["checks"]!.Deserialize<bool[]>(), await Task.WhenAll(new[] { hash, hash.ToUpperInvariant(), hash[1..], "" }.Select(h => p.Verify(value, h))));
        await Assert.ThrowsAnyAsync<CryptographicException>(() => p.Decrypt(cipher, "wrong"));
      }
      Func<Task>[] bad = [() => Task.FromResult(Create("bad")), () => Task.FromResult(Create(key, 65536)), () => Task.FromResult(Create(key, 1, [(1, key)])), () => p.Decrypt("bad"), () => p.Decrypt("x:::"), () => p.Decrypt(strings[0].cipher.Replace("v3", "v4"), context), () => p.RotateKey(other, key), () => Create(key, 65535).RotateKey(key, other)];
      for (int i = 0; i < bad.Length; i++) Assert.Equal(peer["errors"]![i]!.ToString(), (await Assert.ThrowsAnyAsync<Exception>(bad[i])).Message);
      await p.RotateKey(key, other);
      Assert.StartsWith("v8:", await p.Encrypt("next"));
      Assert.Equal("next", await p.Decrypt(peer["rotated"]!.ToString()));
      Assert.Equal(peer["old"]!.ToString(), await p.Decrypt(strings[1].cipher, context));
      if (p is AesEncryption aes)
      {
        Assert.Equal(peer["removed"]!.Deserialize<int[]>(), aes.PruneKeyVersions([7]));
        await Assert.ThrowsAsync<CryptographicException>(() => aes.Decrypt(strings[1].cipher, context));
        Assert.Equal(new[] { 7 }, aes.PruneKeyVersions());
      }
    }
    async Task<byte[]> Open(AesEncryption provider, byte[] bytes, string? aad = context)
    {
      using var destination = new MemoryStream();
      using var stream = provider.DecryptStream(new MemoryStream(bytes), aad);
      await stream.CopyToAsync(destination, 101);
      return destination.ToArray();
    }
    var index = 0; foreach (var frame in data["frames"]!.AsArray())
    {
      var bytes = frame!["encrypted"]!.Deserialize<byte[]>()!;
      Assert.Equal(originals[index], frame["clear"]!.Deserialize<byte[]>()); Assert.Equal(originals[index++], await Open(source, bytes));
      Assert.Equal("auth", (await Assert.ThrowsAsync<EncryptionStreamError>(() => Open(source, bytes, "other"))).Code);
    }
    foreach (var row in data["failures"]!.AsArray())
    {
      var error = await Assert.ThrowsAsync<EncryptionStreamError>(() => Open(source, row!["data"]!.Deserialize<byte[]>()!));
      Assert.Equal(row!["failure"]!.Deserialize<string[]>(), new[] { error.Code, error.Message });
    }

    // Extended AES contract parity
    var ext = data["aesExtended"]!;
    Assert.Equal(ext["missingEnvError"]!.GetValue<string>(), Assert.Throws<InvalidOperationException>(() => AesEncryption.FromEnvironment(_ => null)).Message);

    // DI registration without ENCRYPTION_KEY throws the same error
    var missingConfig = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?> { ["injected:0"] = "@molecule/api-encryption-aes" }).Build();
    var diServices = new ServiceCollection();
    diServices.AddMolecule();
    diServices.AddProviders(missingConfig);
    await using (var sp = diServices.BuildServiceProvider())
      Assert.Equal(ext["missingEnvError"]!.GetValue<string>(), Assert.Throws<InvalidOperationException>(() => sp.GetRequiredService<Bonds>().Require<IEncryptionProvider>("encryption")).Message);

    // Secrets definition parity
    var secrets = new Secrets(new Bonds([]), new InstalledBonds(["@molecule/api-encryption-aes"]));
    foreach (var def in ext["secrets"]!.AsArray())
    {
      var actual = secrets.GetSecretDefinition(def!["key"]!.GetValue<string>());
      Assert.NotNull(actual);
      Assert.Equal(def["description"]!.GetValue<string>(), actual!.Description);
      Assert.Equal(def["required"]!.GetValue<bool>(), actual.Required);
    }

    // Negative/overflow keyVersion & priorKeys, malformed RotateKey, out-of-range chunkBytes via IStreamingEncryptionProvider
    IStreamingEncryptionProvider streaming = source;
    Func<Task>[] extBad =
    [
      () => Task.FromResult(new AesEncryption(key, -1)),
      () => Task.FromResult(new AesEncryption(key, 1, [(-1, other)])),
      () => Task.FromResult(new AesEncryption(key, 1, [(65536, other)])),
      () => source.RotateKey(key, "not-hex"),
      () => source.RotateKey("not-hex", other),
      () => Task.FromResult(streaming.EncryptStream(new MemoryStream(), null, 4095)),
      () => Task.FromResult(streaming.EncryptStream(new MemoryStream(), null, 16777217)),
    ];
    for (int i = 0; i < extBad.Length; i++)
    {
      var thrown = await Assert.ThrowsAnyAsync<Exception>(extBad[i]);
      if (thrown is EncryptionStreamError streamErr)
      {
        Assert.Equal(ext["errors"]![i]!.Deserialize<string[]>(), new[] { streamErr.Code, streamErr.Message });
      }
      else
      {
        Assert.Equal(ext["errors"]![i]!.GetValue<string>(), thrown.Message);
      }
    }

    // 64-char multi-byte Verify returns false without throwing
    Assert.Equal(ext["multibyteVerify"]!.GetValue<bool>(), await source.Verify("hello", new string('é', 64)));

    // Per-call chunkBytes + null context stream (bidirectional with JS)
    var jsNullCtxBytes = Convert.FromBase64String(ext["nullCtxEncrypted"]!.GetValue<string>());
    Assert.Equal(ext["nullCtxDecrypted"]!.GetValue<string>(), Encoding.UTF8.GetString(await Open(source, jsNullCtxBytes, null)));
    using (var dest = new MemoryStream())
    {
      await using (var writer = streaming.EncryptStream(dest, null, 8192))
        await writer.WriteAsync(Encoding.UTF8.GetBytes("null-context-stream-payload-0123456789"));
      var raw = dest.ToArray();
      Assert.Equal(ext["nullCtxChunkSize"]!.GetValue<uint>(), BinaryPrimitives.ReadUInt32BigEndian(raw.AsSpan(10)));
      Assert.Equal("null-context-stream-payload-0123456789", Encoding.UTF8.GetString(await Open(source, raw, null)));
    }

    // Stream decrypt across RotateKey / priorKeys / PruneKeyVersions
    var rotateBond = new AesEncryption(key, 1, [(0, other)], 4096);
    async Task<byte[]> Seal(AesEncryption p, string text)
    {
      using var ms = new MemoryStream();
      await using (var w = p.EncryptStream(ms, context))
        await w.WriteAsync(Encoding.UTF8.GetBytes(text));
      return ms.ToArray();
    }
    var preRotateStream = await Seal(rotateBond, "before-rotation");
    var priorStream = await Seal(new AesEncryption(other, 0, streamChunkBytes: 4096), "from-prior-key");
    const string thirdKey = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    await rotateBond.RotateKey(key, thirdKey);
    var postRotateStream = await Seal(rotateBond, "after-rotation");
    Assert.Equal(ext["streamAfterRotate"]!["prior"]!.GetValue<string>(), Encoding.UTF8.GetString(await Open(rotateBond, priorStream)));
    Assert.Equal(ext["streamAfterRotate"]!["pre"]!.GetValue<string>(), Encoding.UTF8.GetString(await Open(rotateBond, preRotateStream)));
    Assert.Equal(ext["streamAfterRotate"]!["post"]!.GetValue<string>(), Encoding.UTF8.GetString(await Open(rotateBond, postRotateStream)));
    Assert.Equal(ext["prunedVersions"]!.Deserialize<int[]>(), rotateBond.PruneKeyVersions([1]));
    var prunedErr = await Assert.ThrowsAsync<EncryptionStreamError>(() => Open(rotateBond, priorStream));
    Assert.Equal(ext["prunedPriorError"]!.Deserialize<string[]>(), new[] { prunedErr.Code, prunedErr.Message });
  }
}
