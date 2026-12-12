using Molecule.Core;
using Molecule.Core.Delegates;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;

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
    async Task<byte[]> Open(byte[] bytes, string aad = context)
    {
      using var destination = new MemoryStream();
      using var stream = source.DecryptStream(new MemoryStream(bytes), aad);
      await stream.CopyToAsync(destination, 101);
      return destination.ToArray();
    }
    var index = 0; foreach (var frame in data["frames"]!.AsArray())
    {
      var bytes = frame!["encrypted"]!.Deserialize<byte[]>()!;
      Assert.Equal(originals[index], frame["clear"]!.Deserialize<byte[]>()); Assert.Equal(originals[index++], await Open(bytes));
      Assert.Equal("auth", (await Assert.ThrowsAsync<EncryptionStreamError>(() => Open(bytes, "other"))).Code);
    }
    foreach (var row in data["failures"]!.AsArray())
    {
      var error = await Assert.ThrowsAsync<EncryptionStreamError>(() => Open(row!["data"]!.Deserialize<byte[]>()!));
      Assert.Equal(row!["failure"]!.Deserialize<string[]>(), new[] { error.Code, error.Message });
    }
  }
}
