using System.IO.Compression;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Molecule.Api;
using Org.BouncyCastle.Asn1;
using Org.BouncyCastle.Cms;
using Xunit;

namespace Molecule.Tests;

public sealed class WalletPassTests
{
  private sealed class FakeResponse : IWalletPassResponse
  {
    public int? Status { get; private set; }
    public Dictionary<string, string> Headers { get; } = new(StringComparer.Ordinal);
    public byte[]? Buffer { get; private set; }
    public JsonObject? Json { get; private set; }
    public string? RedirectUrl { get; private set; }

    public void SetHeader(string name, string value) => Headers[name] = value;
    public void SetStatus(int status) => Status = status;
    public void SendBuffer(byte[] buffer) => Buffer = buffer;
    public void SendJson(JsonObject body) => Json = body;
    public void Redirect(string url) => RedirectUrl = url;
  }

  private static (string CertPem, string KeyPem, RSA Rsa) MakeSelfSignedCert(string cn)
  {
    var rsa = RSA.Create(2048);
    var req = new CertificateRequest($"CN={cn}", rsa, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
    using var cert = req.CreateSelfSigned(DateTimeOffset.UtcNow.AddDays(-1), DateTimeOffset.UtcNow.AddDays(30));
    return (cert.ExportCertificatePem(), rsa.ExportPkcs8PrivateKeyPem(), rsa);
  }

  private static Dictionary<string, byte[]> Unzip(byte[] zipBytes)
  {
    using var ms = new MemoryStream(zipBytes);
    using var zip = new ZipArchive(ms, ZipArchiveMode.Read);
    var map = new Dictionary<string, byte[]>(StringComparer.Ordinal);
    foreach (var entry in zip.Entries)
    {
      using var s = entry.Open();
      using var copy = new MemoryStream();
      s.CopyTo(copy);
      map[entry.FullName] = copy.ToArray();
    }
    return map;
  }

  private static void VerifyCmsDetached(byte[] manifestBytes, byte[] signatureBytes, RSA signerRsa, bool strictDerSetOrder)
  {
    var signedData = new CmsSignedData(new CmsProcessableByteArray(manifestBytes), signatureBytes);
    var certStore = signedData.GetCertificates();
    var signers = signedData.GetSignerInfos().GetSigners();
    Assert.NotEmpty(signers);
    foreach (var signer in signers)
    {
      var matches = certStore.EnumerateMatches(signer.SignerID).ToList();
      Assert.NotEmpty(matches);
      if (strictDerSetOrder)
      {
        Assert.True(signer.Verify(matches[0]));
      }
      else
      {
        // node-forge encodes authenticatedAttributes in insertion order rather than canonical DER SET order.
        // Verify both the manifest SHA-256 messageDigest attribute and the raw RSA-SHA256 signature.
        var digestAttr = signer.SignedAttributes?[Org.BouncyCastle.Asn1.Cms.CmsAttributes.MessageDigest];
        Assert.NotNull(digestAttr);
        var embeddedDigest = ((Asn1OctetString)digestAttr!.AttrValues[0]).GetOctets();
        Assert.Equal(SHA256.HashData(manifestBytes), embeddedDigest);

        var rawSet = new DerSequence(signer.SignerInfo.SignedAttrs.ToArray()).GetEncoded();
        rawSet[0] = 0x31; // EXPLICIT UNIVERSAL SET tag preserving wire attribute order
        var sigBytes = signer.GetSignature();
        Assert.True(signerRsa.VerifyData(rawSet, sigBytes, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1));
        sigBytes[^1] ^= 1;
        Assert.False(signerRsa.VerifyData(rawSet, sigBytes, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1));
      }
    }
    Assert.Equal(2, certStore.EnumerateMatches(null).Count());
  }

  private static (JsonObject Header, JsonObject Payload) VerifyRs256Jwt(string jwt, RSA rsa)
  {
    var parts = jwt.Split('.');
    Assert.Equal(3, parts.Length);
    var sig = DecodeBase64Url(parts[2]);
    Assert.True(rsa.VerifyData(Encoding.UTF8.GetBytes($"{parts[0]}.{parts[1]}"), sig, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1));
    var header = JsonNode.Parse(DecodeBase64Url(parts[0]))!.AsObject();
    var payload = JsonNode.Parse(DecodeBase64Url(parts[1]))!.AsObject();
    return (header, payload);
  }

  private static byte[] DecodeBase64Url(string segment)
  {
    var s = segment.Replace('-', '+').Replace('_', '/');
    var pad = (4 - s.Length % 4) % 4;
    return Convert.FromBase64String(s + new string('=', pad));
  }

  [Fact]
  public async Task ApplePkpassGoogleJwtAndHandlersMatchPublishedWalletPass()
  {
    var (signerCertPem, signerKeyPem, signerRsa) = MakeSelfSignedCert("pass.com.example.event");
    var (wwdrCertPem, _, wwdrRsa) = MakeSelfSignedCert("Apple WWDR");
    using var _s = signerRsa;
    using var _w = wwdrRsa;

    var iconBytes = Encoding.UTF8.GetBytes("PNG-FAKE-ICON-BYTES");
    var passData = new JsonObject
    {
      ["formatVersion"] = 1,
      ["passTypeIdentifier"] = "pass.com.example.event",
      ["teamIdentifier"] = "ABCDE12345",
      ["serialNumber"] = "ticket-9001",
      ["organizationName"] = "Example Events",
      ["description"] = "Doors open 7pm"
    };
    var certs = new ApplePassCertificates(signerCertPem, signerKeyPem, wwdrCertPem);
    var passClass = new JsonObject { ["id"] = "3388000000022123456.event-class" };
    var passObject = new JsonObject { ["id"] = "3388000000022123456.event-obj", ["classId"] = "3388000000022123456.event-class", ["state"] = "ACTIVE" };
    var serviceAccount = new GoogleWalletServiceAccount("wallet-issuer@example.iam.gserviceaccount.com", signerKeyPem);

    var expected = (await Published.RunJson("wallet-pass.mjs", JsonSerializer.Serialize(new
    {
      passData,
      certificates = new { signerCertPem, signerKeyPem, wwdrCertPem },
      iconBase64 = Convert.ToBase64String(iconBytes),
      passClass,
      passObject,
      serviceAccount = new { clientEmail = serviceAccount.ClientEmail, privateKey = serviceAccount.PrivateKey }
    }))).AsObject();

    Assert.Equal(WalletPass.PkpassContentType, expected["contentType"]!.GetValue<string>());

    var publishedZip = Unzip(Convert.FromBase64String(expected["pkpassBase64"]!.GetValue<string>()));
    var csharpZipBytes = await WalletPass.CreateApplePass(passData, certs, new Dictionary<string, byte[]> { ["icon.png"] = iconBytes });
    var csharpZip = Unzip(csharpZipBytes);

    Assert.Equal(publishedZip.Keys.OrderBy(x => x), csharpZip.Keys.OrderBy(x => x));
    Assert.Equal(publishedZip["pass.json"], csharpZip["pass.json"]);
    Assert.Equal(publishedZip["icon.png"], csharpZip["icon.png"]);
    Assert.Equal(publishedZip["manifest.json"], csharpZip["manifest.json"]);
    VerifyCmsDetached(publishedZip["manifest.json"], publishedZip["signature"], signerRsa, strictDerSetOrder: false);
    VerifyCmsDetached(csharpZip["manifest.json"], csharpZip["signature"], signerRsa, strictDerSetOrder: true);

    var badAsset = await Assert.ThrowsAsync<InvalidOperationException>(() =>
      WalletPass.CreateApplePass(passData, certs, new Dictionary<string, byte[]> { ["../evil.png"] = [1, 2, 3] }));
    Assert.Equal(expected["badAssetError"]!.GetValue<string>(), badAsset.Message);

    var pubTicket = VerifyRs256Jwt(expected["ticketJwt"]!.GetValue<string>(), signerRsa);
    var csTicketJwt = WalletPass.CreateGoogleWalletJwt(passClass, passObject, serviceAccount, ["https://app.example.com"], "eventTicket");
    var csTicket = VerifyRs256Jwt(csTicketJwt, signerRsa);
    Assert.True(JsonNode.DeepEquals(pubTicket.Header, csTicket.Header));
    Assert.Equal(pubTicket.Payload["iss"]!.GetValue<string>(), csTicket.Payload["iss"]!.GetValue<string>());
    Assert.Equal(pubTicket.Payload["aud"]!.GetValue<string>(), csTicket.Payload["aud"]!.GetValue<string>());
    Assert.Equal(pubTicket.Payload["typ"]!.GetValue<string>(), csTicket.Payload["typ"]!.GetValue<string>());
    Assert.True(JsonNode.DeepEquals(pubTicket.Payload["origins"], csTicket.Payload["origins"]));
    Assert.True(JsonNode.DeepEquals(pubTicket.Payload["payload"], csTicket.Payload["payload"]));

    var pubCoupon = VerifyRs256Jwt(expected["couponJwt"]!.GetValue<string>(), signerRsa);
    var csCouponJwt = WalletPass.CreateGoogleWalletJwt(passClass, passObject, serviceAccount, passType: "coupon");
    var csCoupon = VerifyRs256Jwt(csCouponJwt, signerRsa);
    Assert.True(JsonNode.DeepEquals(pubCoupon.Payload["payload"], csCoupon.Payload["payload"]));

    var appleHandler = WalletPass.CreateApplePassHandler(id =>
      Task.FromResult(id == "ticket-1"
        ? new ResolvedApplePass(passData, certs, new Dictionary<string, byte[]> { ["icon.png"] = iconBytes })
        : null));
    var aOk = new FakeResponse();
    await appleHandler(new WalletPassRequest("ticket-1"), aOk);
    var aMissing = new FakeResponse();
    await appleHandler(new WalletPassRequest("missing"), aMissing);
    var aBad = new FakeResponse();
    await appleHandler(new WalletPassRequest(""), aBad);

    var expApple = expected["appleHandler"]!.AsObject();
    Assert.Equal(expApple["ok"]!["status"]!.GetValue<int>(), aOk.Status);
    Assert.Equal(expApple["ok"]!["headers"]!["Content-Type"]!.GetValue<string>(), aOk.Headers["Content-Type"]);
    Assert.Equal(expApple["ok"]!["headers"]!["Content-Disposition"]!.GetValue<string>(), aOk.Headers["Content-Disposition"]);
    Assert.NotNull(aOk.Buffer);
    Assert.Equal(expApple["missing"]!["status"]!.GetValue<int>(), aMissing.Status);
    Assert.Equal(expApple["missing"]!["json"]!["error"]!.GetValue<string>(), aMissing.Json!["error"]!.GetValue<string>());
    Assert.Equal(expApple["bad"]!["status"]!.GetValue<int>(), aBad.Status);
    Assert.Equal(expApple["bad"]!["json"]!["error"]!.GetValue<string>(), aBad.Json!["error"]!.GetValue<string>());

    var googleHandler = WalletPass.CreateGoogleWalletPassHandler(id =>
      Task.FromResult(id == "ticket-1"
        ? new ResolvedGoogleWalletPass(passClass, passObject, serviceAccount, PassType: "coupon")
        : null));
    var gOk = new FakeResponse();
    await googleHandler(new WalletPassRequest("ticket-1"), gOk);
    var gMissing = new FakeResponse();
    await googleHandler(new WalletPassRequest("missing"), gMissing);

    var expGoogle = expected["googleHandler"]!.AsObject();
    Assert.StartsWith("https://pay.google.com/gp/v/save/", gOk.RedirectUrl!);
    Assert.Equal(expGoogle["missing"]!["status"]!.GetValue<int>(), gMissing.Status);
    Assert.Equal(expGoogle["missing"]!["json"]!["error"]!.GetValue<string>(), gMissing.Json!["error"]!.GetValue<string>());
  }
}
