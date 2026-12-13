using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Org.BouncyCastle.Cms;
using Org.BouncyCastle.Crypto;
using Org.BouncyCastle.OpenSsl;
using Org.BouncyCastle.Utilities.Collections;
using Org.BouncyCastle.X509;

namespace Molecule.Api;

public sealed record ApplePassCertificates(
  string SignerCertPem,
  string SignerKeyPem,
  string WwdrCertPem,
  string? Password = null);

public sealed record GoogleWalletServiceAccount(string ClientEmail, string PrivateKey);

public sealed record WalletPassRequest(string? PassId);

public interface IWalletPassResponse
{
  void SetHeader(string name, string value);
  void SetStatus(int status);
  void SendBuffer(byte[] buffer);
  void SendJson(JsonObject body);
  void Redirect(string url);
}

public sealed record ResolvedApplePass(
  JsonObject PassData,
  ApplePassCertificates Certificates,
  IReadOnlyDictionary<string, byte[]>? Assets = null);

public sealed record ResolvedGoogleWalletPass(
  JsonObject PassClass,
  JsonObject PassObject,
  GoogleWalletServiceAccount ServiceAccount,
  IReadOnlyList<string>? Origins = null,
  string PassType = "eventTicket");

public static partial class WalletPass
{
  public const string PkpassContentType = "application/vnd.apple.pkpass";
  private const string DefaultAudience = "google";
  private const string DefaultType = "savetowallet";
  private static readonly string[] DefaultOrigins = ["https://wallet.google"];
  private static readonly HashSet<string> ReservedFiles = new(StringComparer.Ordinal)
  {
    "pass.json", "manifest.json", "signature"
  };

  private static readonly IReadOnlyDictionary<string, (string ClassKey, string ObjectKey)> PassTypePayloadKeys =
    new Dictionary<string, (string, string)>(StringComparer.Ordinal)
    {
      ["eventTicket"] = ("eventTicketClasses", "eventTicketObjects"),
      ["offer"] = ("offerClasses", "offerObjects"),
      ["coupon"] = ("offerClasses", "offerObjects"),
      ["loyalty"] = ("loyaltyClasses", "loyaltyObjects"),
      ["giftCard"] = ("giftCardClasses", "giftCardObjects"),
      ["flight"] = ("flightClasses", "flightObjects"),
      ["transit"] = ("transitClasses", "transitObjects"),
      ["generic"] = ("genericClasses", "genericObjects")
    };

  private static readonly JsonSerializerOptions CompactJson = new()
  {
    Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
    WriteIndented = false
  };

  [GeneratedRegex(@"^[A-Za-z]:")]
  private static partial Regex DriveLetterRegex();

  [GeneratedRegex(@"[\\\u0000-\u001f\u007f]")]
  private static partial Regex ForbiddenAssetCharsRegex();

  [GeneratedRegex(@"[""\\\u0000-\u001f\u007f]")]
  private static partial Regex ForbiddenDispositionCharsRegex();

  private sealed class StaticPasswordFinder(string password) : IPasswordFinder
  {
    public char[] GetPassword() => password.ToCharArray();
  }

  public static Task<byte[]> CreateApplePass(
    JsonObject passData,
    ApplePassCertificates certificates,
    IReadOnlyDictionary<string, byte[]>? assets = null)
  {
    var passJson = Encoding.UTF8.GetBytes(passData.ToJsonString(CompactJson));
    List<(string Name, byte[] Data)> fileEntries = [("pass.json", passJson)];

    if (assets != null)
    {
      foreach (var (name, data) in assets)
      {
        if (ReservedFiles.Contains(name) ||
            name.Split('/').Any(part => part is "" or "." or "..") ||
            DriveLetterRegex().IsMatch(name) ||
            ForbiddenAssetCharsRegex().IsMatch(name))
        {
          throw new InvalidOperationException("Invalid Apple Wallet asset filename.");
        }
        fileEntries.Add((name, data));
      }
    }

    var manifest = new JsonObject();
    foreach (var (name, data) in fileEntries)
    {
#pragma warning disable CA5350 // Apple PassKit manifest.json mandates SHA-1 digests
      var digest = Convert.ToHexStringLower(SHA1.HashData(data));
#pragma warning restore CA5350
      manifest[name] = digest;
    }
    var manifestJson = Encoding.UTF8.GetBytes(manifest.ToJsonString(CompactJson));
    var signature = SignManifest(manifestJson, certificates);

    fileEntries.Add(("manifest.json", manifestJson));
    fileEntries.Add(("signature", signature));

    using var ms = new MemoryStream();
    using (var zip = new ZipArchive(ms, ZipArchiveMode.Create, leaveOpen: true))
    {
      foreach (var (name, data) in fileEntries)
      {
        var entry = zip.CreateEntry(name, CompressionLevel.Optimal);
        using var stream = entry.Open();
        stream.Write(data, 0, data.Length);
      }
    }
    return Task.FromResult(ms.ToArray());
  }

  private static byte[] SignManifest(byte[] manifest, ApplePassCertificates certificates)
  {
    X509Certificate signerCert;
    X509Certificate wwdrCert;
    AsymmetricKeyParameter signerKey;

    try
    {
      using var sr = new StringReader(certificates.SignerCertPem);
      signerCert = new PemReader(sr).ReadObject() as X509Certificate
        ?? throw new InvalidOperationException("Not a certificate");
    }
    catch (Exception ex)
    {
      throw new InvalidOperationException("Invalid Apple Wallet signer certificate (signerCertPem).", ex);
    }

    try
    {
      using var sr = new StringReader(certificates.WwdrCertPem);
      wwdrCert = new PemReader(sr).ReadObject() as X509Certificate
        ?? throw new InvalidOperationException("Not a certificate");
    }
    catch (Exception ex)
    {
      throw new InvalidOperationException("Invalid Apple WWDR intermediate certificate (wwdrCertPem).", ex);
    }

    try
    {
      using var sr = new StringReader(certificates.SignerKeyPem);
      var pemObj = string.IsNullOrEmpty(certificates.Password)
        ? new PemReader(sr).ReadObject()
        : new PemReader(sr, new StaticPasswordFinder(certificates.Password)).ReadObject();
      signerKey = pemObj switch
      {
        AsymmetricCipherKeyPair pair => pair.Private,
        AsymmetricKeyParameter key when key.IsPrivate => key,
        _ => throw new InvalidOperationException("decrypt failed")
      };
    }
    catch (Exception ex)
    {
      throw new InvalidOperationException("Invalid Apple Wallet signer private key (signerKeyPem).", ex);
    }

    var generator = new CmsSignedDataGenerator();
    generator.AddSigner(signerKey, signerCert, CmsSignedGenerator.DigestSha256);
    generator.AddCertificates(CollectionUtilities.CreateStore<X509Certificate>([signerCert, wwdrCert]));
    var signed = generator.Generate(new CmsProcessableByteArray(manifest), encapsulate: false);
    return signed.GetEncoded();
  }

  public static string CreateGoogleWalletJwt(
    JsonObject passClass,
    JsonObject passObject,
    GoogleWalletServiceAccount serviceAccount,
    IReadOnlyList<string>? origins = null,
    string passType = "eventTicket",
    TimeProvider? clock = null)
  {
    if (!PassTypePayloadKeys.TryGetValue(passType, out var keys))
      throw new ArgumentException($"Unsupported Google Wallet passType: {passType}", nameof(passType));

    var header = new JsonObject { ["alg"] = "RS256", ["typ"] = "JWT" };
    var issuedAt = (clock ?? TimeProvider.System).GetUtcNow().ToUnixTimeSeconds();
    var effectiveOrigins = origins ?? DefaultOrigins;

    var innerPayload = new JsonObject
    {
      [keys.ClassKey] = new JsonArray(passClass.DeepClone()),
      [keys.ObjectKey] = new JsonArray(passObject.DeepClone())
    };
    var payload = new JsonObject
    {
      ["iss"] = serviceAccount.ClientEmail,
      ["aud"] = DefaultAudience,
      ["typ"] = DefaultType,
      ["iat"] = issuedAt,
      ["origins"] = new JsonArray(effectiveOrigins.Select(o => JsonValue.Create(o)).ToArray<JsonNode?>()),
      ["payload"] = innerPayload
    };

    var signingInput = $"{Base64UrlJson(header)}.{Base64UrlJson(payload)}";
    string sigB64;
    try
    {
      using var rsa = RSA.Create();
      rsa.ImportFromPem(serviceAccount.PrivateKey);
      var sig = rsa.SignData(Encoding.UTF8.GetBytes(signingInput), HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
      sigB64 = Base64UrlEncode(sig);
    }
    catch (Exception ex)
    {
      throw new InvalidOperationException("Failed to sign Google Wallet JWT — invalid service-account private key.", ex);
    }
    return $"{signingInput}.{sigB64}";
  }

  private static string Base64UrlJson(JsonObject obj) =>
    Base64UrlEncode(Encoding.UTF8.GetBytes(obj.ToJsonString(CompactJson)));

  private static string Base64UrlEncode(byte[] bytes) =>
    Convert.ToBase64String(bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_');

  private static string? DecodeId(string? raw)
  {
    if (string.IsNullOrEmpty(raw)) return null;
    try { return Uri.UnescapeDataString(raw); }
    catch { return raw; }
  }

  public static Func<WalletPassRequest, IWalletPassResponse, Task> CreateApplePassHandler(
    Func<string, Task<ResolvedApplePass?>> resolve,
    Func<string, string>? fileName = null)
  {
    var nameFn = fileName ?? (id => $"{id}.pkpass");
    return async (req, res) =>
    {
      var passId = DecodeId(req.PassId);
      if (string.IsNullOrEmpty(passId))
      {
        res.SetStatus(400);
        res.SendJson(new JsonObject { ["error"] = "Missing path parameter `:passId`." });
        return;
      }

      var resolved = await resolve(passId);
      if (resolved is null)
      {
        res.SetStatus(404);
        res.SendJson(new JsonObject { ["error"] = "Pass not found." });
        return;
      }

      var buffer = await CreateApplePass(resolved.PassData, resolved.Certificates, resolved.Assets);
      var attachmentName = ForbiddenDispositionCharsRegex().Replace(nameFn(passId), "_");
      res.SetHeader("Content-Type", PkpassContentType);
      res.SetHeader("Content-Length", buffer.Length.ToString(System.Globalization.CultureInfo.InvariantCulture));
      res.SetHeader("Content-Disposition", $"attachment; filename=\"{attachmentName}\"");
      res.SetStatus(200);
      res.SendBuffer(buffer);
    };
  }

  public static Func<WalletPassRequest, IWalletPassResponse, Task> CreateGoogleWalletPassHandler(
    Func<string, Task<ResolvedGoogleWalletPass?>> resolve,
    string saveUrlPrefix = "https://pay.google.com/gp/v/save/",
    TimeProvider? clock = null)
  {
    return async (req, res) =>
    {
      var passId = DecodeId(req.PassId);
      if (string.IsNullOrEmpty(passId))
      {
        res.SetStatus(400);
        res.SendJson(new JsonObject { ["error"] = "Missing path parameter `:passId`." });
        return;
      }

      var resolved = await resolve(passId);
      if (resolved is null)
      {
        res.SetStatus(404);
        res.SendJson(new JsonObject { ["error"] = "Pass not found." });
        return;
      }

      var jwt = CreateGoogleWalletJwt(
        resolved.PassClass,
        resolved.PassObject,
        resolved.ServiceAccount,
        resolved.Origins,
        resolved.PassType,
        clock);
      res.Redirect($"{saveUrlPrefix}{jwt}");
    };
  }
}
