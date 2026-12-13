using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Extensions.Configuration;
using System.Formats.Asn1;
using System.Globalization;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Core;

internal static class PaymentVendorSupport
{
  internal static readonly JsonSerializerOptions CompactJson = new() { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };
  private const long MaxJsDateMs = 8_640_000_000_000_000L;

  private static readonly Lazy<IReadOnlyDictionary<string, SecretDefinition[]>> BondSecretCatalog = new(() =>
  {
    using var stream = typeof(Secrets).Assembly.GetManifestResourceStream("Molecule.BondSecretDefinitions.json");
    if (stream == null) return new Dictionary<string, SecretDefinition[]>();
    return JsonSerializer.Deserialize<Dictionary<string, SecretDefinition[]>>(stream, JsonSerializerOptions.Web)
      ?? new Dictionary<string, SecretDefinition[]>();
  });

  internal static PaymentException ConfigNotConfigured(string package, string key, string capability, Secrets? secrets = null)
  {
    SecretDefinition? def = secrets?.GetSecretDefinition(key);
    if (def == null && BondSecretCatalog.Value.TryGetValue(package, out var items))
      def = items.FirstOrDefault(d => d.Key == key);
    var text = $"{key} is not set" + (string.IsNullOrEmpty(capability) ? "" : $" — {capability} is disabled") + ".";
    if (def?.Description is { Length: > 0 } desc) text += " " + desc;
    if (def?.HelpUrl is { Length: > 0 } helpUrl) text += $" Get it at {helpUrl} and add it to api/.env.";
    return new("config.notConfigured", text, 503);
  }

  internal static string? ToIsoExpires(long ms) =>
    Math.Abs(ms) <= MaxJsDateMs
      ? DateTimeOffset.FromUnixTimeMilliseconds(ms).UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture)
      : null;

  internal static bool TryParseIsoMs(string? value, out long ms)
  {
    ms = 0;
    if (string.IsNullOrEmpty(value)) return false;
    if (DateTimeOffset.TryParse(value, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out var dto))
    {
      ms = dto.ToUnixTimeMilliseconds();
      return Math.Abs(ms) <= MaxJsDateMs;
    }
    return false;
  }

  internal static bool ConstantTimeEquals(string a, string b)
  {
    var key = "molecule-compare"u8;
    var digestA = HMACSHA256.HashData(key, Encoding.UTF8.GetBytes(a));
    var digestB = HMACSHA256.HashData(key, Encoding.UTF8.GetBytes(b));
    return CryptographicOperations.FixedTimeEquals(digestA, digestB);
  }

  internal static string? ReadHeader(IReadOnlyDictionary<string, string>? headers, string lowerName)
  {
    if (headers == null) return null;
    foreach (var pair in headers)
      if (string.Equals(pair.Key, lowerName, StringComparison.OrdinalIgnoreCase)) return pair.Value;
    return null;
  }

  internal static async Task<(string RawBody, Dictionary<string, string> Headers)> ReadRequestAsync(HttpRequest request)
  {
    string rawBody;
    if (BodyParser.RawBody(request.HttpContext) is { } cached)
    {
      rawBody = cached;
    }
    else
    {
      using var reader = new StreamReader(request.Body, Encoding.UTF8, false, 4096, true);
      rawBody = await reader.ReadToEndAsync(request.HttpContext.RequestAborted);
    }
    var headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
    foreach (var pair in request.Headers)
      if (pair.Value.FirstOrDefault() is { } val) headers[pair.Key] = val;
    return (rawBody, headers);
  }

  internal static JsonElement ToElement(JsonObject obj) => JsonSerializer.SerializeToElement(obj);

  internal static string? GetString(JsonObject? obj, string key) =>
    obj is not null && obj[key] is { } node && node.GetValueKind() == JsonValueKind.String ? node.GetValue<string>() : null;

  internal static bool TryGetLong(JsonNode? node, out long value)
  {
    if (node is JsonValue v && v.GetValueKind() == JsonValueKind.Number)
    {
      if (v.TryGetValue<long>(out value)) return true;
      if (v.TryGetValue<int>(out var i)) { value = i; return true; }
      if (v.TryGetValue<double>(out var d) && double.IsFinite(d)) { value = (long)d; return true; }
    }
    value = 0;
    return false;
  }

  internal static bool IsTruthy(JsonNode? node) => node?.GetValueKind() switch
  {
    null or JsonValueKind.Null or JsonValueKind.False => false,
    JsonValueKind.String => node.GetValue<string>().Length > 0,
    JsonValueKind.Number => node.Deserialize<double>() != 0,
    _ => true,
  };

  internal static async Task<JsonObject?> LookupPaymentDataAsync(
    string userId,
    string platform,
    IPaymentRecords? records,
    Bonds? bonds,
    Func<string, string, Task<JsonObject?>>? recordLookup)
  {
    if (recordLookup != null) return await recordLookup(userId, platform);
    var store = records ?? bonds?.Get<IPaymentRecords>("paymentRecords");
    if (store == null || !Guid.TryParse(userId, out var guid)) return null;
    var found = await store.FindByUserId(guid, platform);
    if (found == null) return null;
    var obj = found.Data.ValueKind == JsonValueKind.Object
      ? (JsonNode.Parse(found.Data.GetRawText()) as JsonObject ?? new JsonObject())
      : new JsonObject();
    if (!string.IsNullOrEmpty(found.CustomerId) && !obj.ContainsKey("customerId"))
      obj["customerId"] = found.CustomerId;
    return obj;
  }
}

public sealed class ApplePayments : IReceiptPayments, IPaymentNotifications
{
  public const string DefaultProductionUrl = "https://buy.itunes.apple.com/verifyReceipt";
  public const string DefaultSandboxUrl = "https://sandbox.itunes.apple.com/verifyReceipt";

  private const string AppleRootCaG3Base64 =
    "MIICQzCCAcmgAwIBAgIILcX8iNLFS5UwCgYIKoZIzj0EAwMwZzEbMBkGA1UEAwwS" +
    "QXBwbGUgUm9vdCBDQSAtIEczMSYwJAYDVQQLDB1BcHBsZSBDZXJ0aWZpY2F0aW9u" +
    "IEF1dGhvcml0eTETMBEGA1UECgwKQXBwbGUgSW5jLjELMAkGA1UEBhMCVVMwHhcN" +
    "MTQwNDMwMTgxOTA2WhcNMzkwNDMwMTgxOTA2WjBnMRswGQYDVQQDDBJBcHBsZSBS" +
    "b290IENBIC0gRzMxJjAkBgNVBAsMHUFwcGxlIENlcnRpZmljYXRpb24gQXV0aG9y" +
    "aXR5MRMwEQYDVQQKDApBcHBsZSBJbmMuMQswCQYDVQQGEwJVUzB2MBAGByqGSM49" +
    "AgEGBSuBBAAiA2IABJjpLz1AcqTtkyJygRMc3RCV8cWjTnHcFBbZDuWmBSp3ZHtf" +
    "TjjTuxxEtX/1H7YyYl3J6YRbTzBPEVoA/VhYDKX1DyxNB0cTddqXl5dvMVztK517" +
    "IDvYuVTZXpmkOlEKMaNCMEAwHQYDVR0OBBYEFLuw3qFYM4iapIqZ3r6966/ayySr" +
    "MA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0PAQH/BAQDAgEGMAoGCCqGSM49BAMDA2gA" +
    "MGUCMQCD6cHEFl4aXTQY2e3v9GwOAEZLuN+yRhHFD/3meoyhpmvOwgPUnPWTxnS4" +
    "at+qIxUCMG1mihDK1A3UT82NQz60imOlM27jbdoXt2QfyFMm+YhidDkLF1vLUagM" +
    "6BgD56KyKA==";

  public static readonly byte[] AppleRootCaG3Der = Convert.FromBase64String(AppleRootCaG3Base64);

  private const string AppleLeafPurposeHex = "2a864886f76364060b01";
  private const string AppleIssuerPurposeHex = "2a864886f76364060201";
  private const string KeyUsageOidHex = "551d0f";
  private static readonly Regex TimestampDigits = new(@"^\d{1,16}$", RegexOptions.CultureInvariant);

  private static readonly Dictionary<string, string> EventTypes = new(StringComparer.Ordinal)
  {
    ["SUBSCRIBED"] = "renewed",
    ["DID_RENEW"] = "renewed",
    ["DID_CHANGE_RENEWAL_STATUS"] = "renewed",
    ["DID_CHANGE_RENEWAL_PREF"] = "renewed",
    ["OFFER_REDEEMED"] = "renewed",
    ["PRICE_INCREASE"] = "renewed",
    ["RENEWAL_EXTENDED"] = "renewed",
    ["REFUND_REVERSED"] = "renewed",
    ["INITIAL_BUY"] = "renewed",
    ["INTERACTIVE_RENEWAL"] = "renewed",
    ["DID_RECOVER"] = "renewed",
    ["PRICE_INCREASE_CONSENT"] = "renewed",
    ["DID_FAIL_TO_RENEW"] = "expired",
    ["EXPIRED"] = "expired",
    ["GRACE_PERIOD_EXPIRED"] = "expired",
    ["CANCEL"] = "canceled",
    ["REFUND"] = "refund",
    ["REVOKE"] = "canceled",
  };

  private readonly HttpClient http;
  private readonly IConfiguration? config;
  private readonly string? sharedSecretOverride;
  private readonly string? bundleIdOverride;
  private readonly bool? allowSandboxOverride;
  private readonly string productionUrl;
  private readonly string sandboxUrl;
  private readonly TimeProvider clock;
  private readonly Secrets? secrets;
  private readonly ILogSink? logger;

  public ApplePayments(
    HttpClient http,
    IConfiguration? config = null,
    string? sharedSecret = null,
    string? bundleId = null,
    bool? allowSandbox = null,
    string? productionUrl = null,
    string? sandboxUrl = null,
    TimeProvider? clock = null,
    Secrets? secrets = null,
    ILogSink? logger = null)
  {
    this.http = http;
    this.config = config;
    sharedSecretOverride = sharedSecret;
    bundleIdOverride = bundleId;
    allowSandboxOverride = allowSandbox;
    this.productionUrl = productionUrl ?? DefaultProductionUrl;
    this.sandboxUrl = sandboxUrl ?? DefaultSandboxUrl;
    this.clock = clock ?? TimeProvider.System;
    this.secrets = secrets;
    this.logger = logger;
  }

  public string ProviderName => "apple";
  public string VerifyFlow => "receipt";
  public string NotificationFlow => "server-notification";

  private string? SharedSecret => sharedSecretOverride ?? config?["APPLE_SHARED_SECRET"];
  private string BundleId => bundleIdOverride ?? config?["APPLE_IAP_BUNDLE_ID"] ?? "";
  private bool AllowSandbox => allowSandboxOverride ?? string.Equals(config?["APPLE_ALLOW_SANDBOX_RECEIPTS"], "true", StringComparison.Ordinal);

  public static string MapSubscriptionEvent(string eventName) =>
    EventTypes.TryGetValue(eventName, out var mapped) ? mapped : eventName.ToLowerInvariant();

  public static string DescribeAppleStatus(int status) => status switch
  {
    21000 => "The request to Apple was not a valid JSON POST (malformed request).",
    21002 => "The receipt data was malformed or missing.",
    21003 => "The receipt could not be authenticated — not a genuine App Store receipt.",
    21004 => "The shared secret does not match Apple’s records — APPLE_SHARED_SECRET is missing or wrong (App Store Connect → App Information → App-Specific Shared Secret).",
    21005 => "Apple’s receipt server is temporarily unavailable — retry later.",
    21006 => "The receipt is valid but the subscription has expired.",
    21007 => "This is a SANDBOX receipt sent to the production endpoint (rejected unless APPLE_ALLOW_SANDBOX_RECEIPTS=true, for local/CI testing only).",
    21008 => "This is a PRODUCTION receipt sent to the sandbox endpoint.",
    21009 => "Internal Apple data access error — retry later.",
    21010 => "The user account cannot be found or has been deleted.",
    _ => "Unrecognized Apple verifyReceipt status.",
  };

  private static bool TryParseAppleTimestamp(string? value, out long ms)
  {
    if (!string.IsNullOrEmpty(value) && TimestampDigits.IsMatch(value) && long.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out ms))
      return true;
    ms = 0;
    return false;
  }

  public static JsonObject? GetLatestSubscription(JsonObject response)
  {
    var list = response["latest_receipt_info"] as JsonArray
      ?? (response["receipt"] as JsonObject)?["in_app"] as JsonArray;
    if (list == null) return null;
    JsonObject? latest = null;
    long latestExpires = long.MinValue;
    foreach (var item in list)
    {
      if (item is not JsonObject current) continue;
      if (!TryParseAppleTimestamp(PaymentVendorSupport.GetString(current, "expires_date_ms"), out var currentExpires)) continue;
      if (latest == null || currentExpires > latestExpires)
      {
        latest = current;
        latestExpires = currentExpires;
      }
    }
    return latest;
  }

  public static bool IsSubscriptionActive(JsonObject? subscription, TimeProvider? clock = null)
  {
    if (subscription == null) return false;
    var expiresStr = PaymentVendorSupport.GetString(subscription, "expires_date_ms");
    if (string.IsNullOrEmpty(expiresStr)) return false;
    if (PaymentVendorSupport.IsTruthy(subscription["cancellation_date"]) || PaymentVendorSupport.IsTruthy(subscription["cancellation_date_ms"]))
      return false;
    if (!TryParseAppleTimestamp(expiresStr, out var expiresAt)) return false;
    return expiresAt > (clock ?? TimeProvider.System).GetUtcNow().ToUnixTimeMilliseconds();
  }

  public static bool? GetAutoRenewStatus(JsonObject response, string originalTransactionId)
  {
    if (response["pending_renewal_info"] is not JsonArray renewals) return null;
    foreach (var item in renewals)
    {
      if (item is not JsonObject renewal) continue;
      if (PaymentVendorSupport.GetString(renewal, "original_transaction_id") != originalTransactionId) continue;
      var status = PaymentVendorSupport.GetString(renewal, "auto_renew_status");
      if (status == "1") return true;
      if (status == "0") return false;
      return null;
    }
    return null;
  }

  public static JsonObject NormalizeSubscription(JsonObject subscription, JsonObject? renewalResponse = null, TimeProvider? clock = null)
  {
    var hasExpires = TryParseAppleTimestamp(PaymentVendorSupport.GetString(subscription, "expires_date_ms"), out var expiresAt);
    var hasPurchased = TryParseAppleTimestamp(PaymentVendorSupport.GetString(subscription, "purchase_date_ms"), out var purchasedAt);
    var hasCanceled = TryParseAppleTimestamp(PaymentVendorSupport.GetString(subscription, "cancellation_date_ms"), out var canceledAt);
    var isActive = IsSubscriptionActive(subscription, clock);
    var canceled = PaymentVendorSupport.IsTruthy(subscription["cancellation_date"]) || PaymentVendorSupport.IsTruthy(subscription["cancellation_date_ms"]);
    var isTrial = PaymentVendorSupport.GetString(subscription, "is_trial_period") == "true";
    var originalTxId = PaymentVendorSupport.GetString(subscription, "original_transaction_id") ?? "";
    var willRenew = (renewalResponse != null ? GetAutoRenewStatus(renewalResponse, originalTxId) : null) ?? isActive;

    var normalized = new JsonObject
    {
      ["provider"] = "apple",
      ["subscriptionId"] = originalTxId,
      ["productId"] = PaymentVendorSupport.GetString(subscription, "product_id") ?? "",
      ["status"] = canceled ? "canceled" : isActive ? (isTrial ? "trialing" : "active") : "expired",
      ["isActive"] = isActive,
      ["currentPeriodEnd"] = hasExpires ? expiresAt : 0L,
      ["willRenew"] = willRenew,
      ["rawData"] = subscription.DeepClone(),
    };
    if (hasPurchased) normalized["currentPeriodStart"] = purchasedAt;
    if (hasCanceled) normalized["canceledAt"] = canceledAt;
    return normalized;
  }

  private readonly record struct DerElement(byte Tag, ReadOnlyMemory<byte> Bytes);

  private static List<DerElement> ReadDerFields(ReadOnlyMemory<byte> data)
  {
    var result = new List<DerElement>();
    var span = data.Span;
    var offset = 0;
    while (offset < span.Length)
    {
      if (span.Length - offset < 2) throw new InvalidOperationException("Incomplete App Store certificate extension.");
      var tag = span[offset++];
      int size = span[offset++];
      if (size >= 0x80)
      {
        var width = size & 0x7f;
        if (width < 1 || width > 4 || offset + width > span.Length)
          throw new InvalidOperationException("Invalid App Store certificate extension length.");
        size = 0;
        for (var i = 0; i < width; i++) size = (size << 8) | span[offset++];
      }
      if (offset + size > span.Length) throw new InvalidOperationException("Incomplete App Store certificate extension.");
      result.Add(new(tag, data.Slice(offset, size)));
      offset += size;
    }
    return result;
  }

  private static void RequireSigningUsage(X509Certificate2 certificate, bool authority, string? purposeHex = null)
  {
    var envelope = ReadDerFields(certificate.RawData);
    var signed = envelope.Count > 0 && envelope[0].Tag == 0x30 ? ReadDerFields(envelope[0].Bytes) : new List<DerElement>();
    var tbs = signed.Count > 0 && signed[0].Tag == 0x30 ? ReadDerFields(signed[0].Bytes) : new List<DerElement>();
    var hasExtensions = false;
    ReadOnlyMemory<byte> extBytes = default;
    foreach (var field in tbs)
    {
      if (field.Tag == 0xa3) { hasExtensions = true; extBytes = field.Bytes; break; }
    }
    var seqWrapper = hasExtensions ? ReadDerFields(extBytes) : new List<DerElement>();
    var extList = seqWrapper.Count > 0 && seqWrapper[0].Tag == 0x30 ? ReadDerFields(seqWrapper[0].Bytes) : new List<DerElement>();

    byte[]? usage = null;
    var hasPurpose = purposeHex == null;
    foreach (var extension in extList)
    {
      if (extension.Tag != 0x30) continue;
      var parts = ReadDerFields(extension.Bytes);
      if (parts.Count < 2) continue;
      var oid = parts[0];
      var val = parts[^1];
      if (oid.Tag != 0x06 || val.Tag != 0x04) continue;
      var identifier = Convert.ToHexStringLower(oid.Bytes.Span);
      if (purposeHex != null && identifier == purposeHex) hasPurpose = true;
      if (identifier == KeyUsageOidHex)
      {
        var usageFields = ReadDerFields(val.Bytes);
        if (usageFields.Count > 0 && usageFields[0].Tag == 0x03 && usageFields[0].Bytes.Length > 1)
          usage = usageFields[0].Bytes.ToArray();
      }
    }

    var isCa = certificate.Extensions.OfType<X509BasicConstraintsExtension>().FirstOrDefault()?.CertificateAuthority == true;
    var mask = authority ? (byte)0x04 : (byte)0x80;
    if (isCa != authority || !hasPurpose || usage == null || (usage[1] & mask) == 0)
      throw new InvalidOperationException("The App Store signing certificate lacks the required trust purpose.");
  }

  private static bool VerifyIssuedBy(X509Certificate2 child, X509Certificate2 issuer)
  {
    if (!child.IssuerName.RawData.SequenceEqual(issuer.SubjectName.RawData)) return false;
    try
    {
      var reader = new AsnReader(child.RawData, AsnEncodingRules.DER);
      var certSeq = reader.ReadSequence();
      var tbsBytes = certSeq.ReadEncodedValue().ToArray();
      var algSeq = certSeq.ReadSequence();
      var algOid = algSeq.ReadObjectIdentifier();
      var sigBytes = certSeq.ReadBitString(out _);

      switch (algOid)
      {
        case "1.2.840.10045.4.3.2": // ecdsa-with-SHA256
        case "1.2.840.10045.4.3.3": // ecdsa-with-SHA384
        case "1.2.840.10045.4.3.4": // ecdsa-with-SHA512
          {
            using var ec = issuer.GetECDsaPublicKey();
            if (ec == null) return false;
            var hash = algOid[^1] switch { '2' => HashAlgorithmName.SHA256, '3' => HashAlgorithmName.SHA384, _ => HashAlgorithmName.SHA512 };
            return ec.VerifyData(tbsBytes, sigBytes, hash, DSASignatureFormat.Rfc3279DerSequence);
          }
        case "1.2.840.113549.1.1.11": // sha256WithRSAEncryption
        case "1.2.840.113549.1.1.12": // sha384WithRSAEncryption
        case "1.2.840.113549.1.1.13": // sha512WithRSAEncryption
          {
            using var rsa = issuer.GetRSAPublicKey();
            if (rsa == null) return false;
            var hash = algOid[^2..] switch { "11" => HashAlgorithmName.SHA256, "12" => HashAlgorithmName.SHA384, _ => HashAlgorithmName.SHA512 };
            return rsa.VerifyData(tbsBytes, sigBytes, hash, RSASignaturePadding.Pkcs1);
          }
        default:
          return false;
      }
    }
    catch (Exception)
    {
      return false;
    }
  }

  public static JsonObject DecodeAndVerifyJws(string compactJws, byte[]? trustedRootDer = null, TimeProvider? clock = null)
  {
    var parts = compactJws.Split('.');
    if (parts.Length != 3)
      throw new InvalidOperationException($"Malformed JWS: expected 3 dot-separated parts, got {parts.Length}.");
    var headerB64 = parts[0];
    var payloadB64 = parts[1];
    var signatureB64 = parts[2];

    var header = JsonNode.Parse(Encoding.UTF8.GetString(WebEncoders.Base64UrlDecode(headerB64))) as JsonObject
      ?? throw new InvalidOperationException("Malformed JWS header.");
    var alg = header["alg"]?.GetValueKind() == JsonValueKind.String ? header["alg"]!.GetValue<string>() : header["alg"]?.ToString() ?? "undefined";
    if (alg != "ES256")
      throw new InvalidOperationException($"Unsupported JWS alg \"{alg}\" — only ES256 is trusted.");

    if (header["x5c"] is not JsonArray x5c || (x5c.Count != 2 && x5c.Count != 3))
      throw new InvalidOperationException("JWS header is missing an x5c certificate chain.");

    var chain = new List<X509Certificate2>(x5c.Count);
    X509Certificate2? trustedRoot = null;
    try
    {
      for (var i = 0; i < x5c.Count; i++)
      {
        try
        {
          if (x5c[i]?.GetValueKind() != JsonValueKind.String)
            throw new InvalidOperationException("Invalid certificate representation.");
          var certB64 = x5c[i]!.GetValue<string>();
          if (certB64.Length > 16_384)
            throw new InvalidOperationException("Invalid certificate representation.");
          chain.Add(X509CertificateLoader.LoadCertificate(Convert.FromBase64String(certB64)));
        }
        catch (Exception ex)
        {
          throw new InvalidOperationException($"JWS x5c[{i}] is not a valid X.509 certificate.", ex);
        }
      }

      trustedRoot = X509CertificateLoader.LoadCertificate(trustedRootDer ?? AppleRootCaG3Der);
      var now = (clock ?? TimeProvider.System).GetUtcNow().UtcDateTime;
      var leaf = chain[0];
      var intermediate = chain[1];
      var suppliedRoot = chain.Count > 2 ? chain[2] : null;
      X509Certificate2[] certificates = [leaf, intermediate, trustedRoot];
      for (var i = 0; i < certificates.Length; i++)
      {
        var cert = certificates[i];
        if (now < cert.NotBefore.ToUniversalTime() || now > cert.NotAfter.ToUniversalTime())
          throw new InvalidOperationException($"JWS x5c[{i}] ({cert.Subject}) is expired or not yet valid.");
      }

      if (!VerifyIssuedBy(leaf, intermediate))
        throw new InvalidOperationException("JWS certificate chain is broken between x5c[0] and x5c[1].");

      if ((suppliedRoot != null && !suppliedRoot.RawData.SequenceEqual(trustedRoot.RawData)) ||
          !VerifyIssuedBy(intermediate, trustedRoot))
      {
        throw new InvalidOperationException(
          "JWS certificate chain does not terminate at the trusted root CA — refusing to trust the payload.");
      }

      RequireSigningUsage(leaf, false, AppleLeafPurposeHex);
      RequireSigningUsage(intermediate, true, AppleIssuerPurposeHex);
      RequireSigningUsage(trustedRoot, true);

      using var leafEc = leaf.GetECDsaPublicKey();
      var curveOid = leafEc?.ExportParameters(false).Curve.Oid;
      var isP256 = leafEc != null && leafEc.KeySize == 256 &&
        (curveOid?.Value == "1.2.840.10045.3.1.7" || curveOid?.FriendlyName is "nistP256" or "ECDSA_P256" or "prime256v1");
      if (!isP256)
        throw new InvalidOperationException("The App Store signing certificate must use the P-256 curve.");

      var signingInput = Encoding.UTF8.GetBytes($"{headerB64}.{payloadB64}");
      var signature = WebEncoders.Base64UrlDecode(signatureB64);
      if (!leafEc!.VerifyData(signingInput, signature, HashAlgorithmName.SHA256, DSASignatureFormat.IeeeP1363FixedFieldConcatenation))
        throw new InvalidOperationException("JWS signature does not verify against the leaf certificate public key.");

      return JsonNode.Parse(Encoding.UTF8.GetString(WebEncoders.Base64UrlDecode(payloadB64)))?.AsObject()
        ?? throw new InvalidOperationException("JWS payload is not a JSON object.");
    }
    finally
    {
      foreach (var c in chain) c.Dispose();
      trustedRoot?.Dispose();
    }
  }

  public async Task<JsonObject> VerifyReceiptRawAsync(string receiptData, bool useSandbox = false, CancellationToken cancel = default)
  {
    var secret = SharedSecret;
    if (string.IsNullOrEmpty(secret))
      throw PaymentVendorSupport.ConfigNotConfigured("@molecule/api-payments-apple", "APPLE_SHARED_SECRET", "payments", secrets);

    var allowSandbox = AllowSandbox;
    if (useSandbox && !allowSandbox) throw new InvalidOperationException("Sandbox receipts are not accepted.");
    var endpoint = useSandbox ? sandboxUrl : productionUrl;

    try
    {
      var payload = new JsonObject
      {
        ["receipt-data"] = receiptData,
        ["password"] = secret,
        ["exclude-old-transactions"] = true,
      };
      using var request = new HttpRequestMessage(HttpMethod.Post, endpoint)
      {
        Content = new StringContent(payload.ToJsonString(PaymentVendorSupport.CompactJson), Encoding.UTF8, "application/json"),
      };
      using var response = await http.SendAsync(request, cancel);
      var text = await response.Content.ReadAsStringAsync(cancel);
      if (!response.IsSuccessStatusCode)
        throw new HttpRequestException($"Apple verifyReceipt returned HTTP {(int)response.StatusCode}");
      var data = JsonNode.Parse(text)?.AsObject() ?? throw new InvalidDataException("Apple verifyReceipt returned non-object JSON.");

      var status = PaymentVendorSupport.TryGetLong(data["status"], out var st) ? (int)st : -1;
      if (status == 21007 && !useSandbox)
      {
        if (!allowSandbox)
        {
          logger?.Write(Severity.Warn, "Rejecting Apple sandbox receipt (APPLE_ALLOW_SANDBOX_RECEIPTS is not enabled)");
          throw new InvalidOperationException("Sandbox receipts are not accepted.");
        }
        return await VerifyReceiptRawAsync(receiptData, true, cancel);
      }
      if (PaymentVendorSupport.GetString(data, "environment") == "Sandbox" && !allowSandbox)
        throw new InvalidOperationException("Sandbox receipts are not accepted.");
      var bundleId = BundleId;
      if (status == 0 && !string.IsNullOrEmpty(bundleId) &&
          PaymentVendorSupport.GetString(data["receipt"] as JsonObject, "bundle_id") != bundleId)
      {
        throw new InvalidOperationException("Receipt belongs to another App Store bundle.");
      }
      return data;
    }
    catch (Exception)
    {
      logger?.Write(Severity.Error, "Apple receipt verification request failed");
      throw;
    }
  }

  public async Task<VerifiedSubscription?> VerifyReceipt(string receipt, string productId)
  {
    try
    {
      var response = await VerifyReceiptRawAsync(receipt);
      var status = PaymentVendorSupport.TryGetLong(response["status"], out var st) ? (int)st : -1;
      if (status != 0)
      {
        logger?.Write(Severity.Warn, $"Apple receipt verification returned status {status}: {DescribeAppleStatus(status)}");
        return null;
      }
      var subscription = GetLatestSubscription(response);
      if (subscription == null) return null;
      var subProductId = PaymentVendorSupport.GetString(subscription, "product_id");
      if (subProductId != productId) return null;
      if (!IsSubscriptionActive(subscription, clock)) return null;

      var originalTxId = PaymentVendorSupport.GetString(subscription, "original_transaction_id");
      var autoRenews = (originalTxId != null ? GetAutoRenewStatus(response, originalTxId) : null) ?? IsSubscriptionActive(subscription, clock);
      var expiresMsStr = PaymentVendorSupport.GetString(subscription, "expires_date_ms");
      string? expiresAt = long.TryParse(expiresMsStr, NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsedMs)
        ? PaymentVendorSupport.ToIsoExpires(parsedMs)
        : null;

      return new VerifiedSubscription(
        subProductId ?? "",
        null,
        originalTxId,
        expiresAt,
        autoRenews,
        subscription.DeepClone());
    }
    catch (PaymentException ex) when (Payments.IsConfigNotConfiguredError(ex))
    {
      throw;
    }
    catch (Exception)
    {
      logger?.Write(Severity.Error, "Apple subscription verification failed");
      return null;
    }
  }

  public PaymentWebhook? ParseV2Notification(string signedPayload, byte[]? trustedRootDer = null)
  {
    JsonObject payload;
    try { payload = DecodeAndVerifyJws(signedPayload, trustedRootDer, clock); }
    catch (Exception)
    {
      logger?.Write(Severity.Warn, "Apple parseNotification (v2): signedPayload failed authentication — rejecting");
      return null;
    }

    var notificationType = PaymentVendorSupport.GetString(payload, "notificationType");
    if (string.IsNullOrEmpty(notificationType)) return null;
    if (notificationType is "TEST" or "CONSUMPTION_REQUEST") return null;

    var data = payload["data"] as JsonObject;
    var signedTransactionInfo = PaymentVendorSupport.GetString(data, "signedTransactionInfo");
    if (string.IsNullOrEmpty(signedTransactionInfo)) return null;

    var bundle = BundleId;
    var environment = PaymentVendorSupport.GetString(data, "environment");
    if (string.IsNullOrEmpty(bundle) || PaymentVendorSupport.GetString(data, "bundleId") != bundle) return null;
    if (environment != "Production" && (environment != "Sandbox" || !AllowSandbox)) return null;

    JsonObject transactionInfo;
    try { transactionInfo = DecodeAndVerifyJws(signedTransactionInfo, trustedRootDer, clock); }
    catch (Exception)
    {
      logger?.Write(Severity.Warn, "Apple parseNotification (v2): signedTransactionInfo failed authentication — rejecting");
      return null;
    }

    if (PaymentVendorSupport.GetString(transactionInfo, "bundleId") != bundle ||
        PaymentVendorSupport.GetString(transactionInfo, "environment") != environment)
      return null;

    var transactionId = PaymentVendorSupport.GetString(transactionInfo, "originalTransactionId")
      ?? PaymentVendorSupport.GetString(transactionInfo, "transactionId");
    var productId = PaymentVendorSupport.GetString(transactionInfo, "productId");
    if (string.IsNullOrEmpty(transactionId) || string.IsNullOrEmpty(productId)) return null;

    var type = MapSubscriptionEvent(notificationType);
    var hasExpiry = PaymentVendorSupport.TryGetLong(transactionInfo["expiresDate"], out var expires) && Math.Abs(expires) <= 8_640_000_000_000_000L;
    var now = clock.GetUtcNow().ToUnixTimeMilliseconds();
    if ((type == "renewed" && (!hasExpiry || expires <= now || PaymentVendorSupport.IsTruthy(transactionInfo["revocationDate"]))) ||
        (type == "expired" && hasExpiry && expires > now))
      return null;

    bool? autoRenews = null;
    var signedRenewalInfo = PaymentVendorSupport.GetString(data, "signedRenewalInfo");
    if (!string.IsNullOrEmpty(signedRenewalInfo))
    {
      try
      {
        var renewalInfo = DecodeAndVerifyJws(signedRenewalInfo, trustedRootDer, clock);
        var renewalTx = PaymentVendorSupport.GetString(renewalInfo, "originalTransactionId");
        var renewalEnv = PaymentVendorSupport.GetString(renewalInfo, "environment");
        if ((renewalTx == null || renewalTx == transactionId) &&
            (renewalEnv == null || renewalEnv == environment) &&
            PaymentVendorSupport.TryGetLong(renewalInfo["autoRenewStatus"], out var ars) &&
            ars is 0 or 1)
        {
          autoRenews = ars == 1;
        }
      }
      catch (Exception)
      {
        logger?.Write(Severity.Warn, "Apple parseNotification (v2): signedRenewalInfo failed authentication — ignoring");
      }
    }

    var sub = new JsonObject
    {
      ["transactionId"] = transactionId,
      ["productId"] = productId,
    };
    if (hasExpiry && PaymentVendorSupport.ToIsoExpires(expires) is { } expIso) sub["expiresAt"] = expIso;
    if (autoRenews.HasValue) sub["autoRenews"] = autoRenews.Value;
    return new PaymentWebhook(type, PaymentVendorSupport.ToElement(sub));
  }

  public async Task<PaymentWebhook?> ParseNotification(JsonElement body)
  {
    try
    {
      if (body.ValueKind != JsonValueKind.Object) return null;
      var notification = JsonNode.Parse(body.GetRawText()) as JsonObject;
      if (notification == null) return null;

      if (PaymentVendorSupport.GetString(notification, "signedPayload") is { } signedPayload)
        return ParseV2Notification(signedPayload);

      var notificationType = PaymentVendorSupport.GetString(notification, "notification_type");
      if (string.IsNullOrEmpty(notificationType)) return null;
      if (notificationType is "TEST" or "CONSUMPTION_REQUEST") return null;

      var type = MapSubscriptionEvent(notificationType);
      var latestReceipt = PaymentVendorSupport.GetString(notification["unified_receipt"] as JsonObject, "latest_receipt")
        ?? PaymentVendorSupport.GetString(notification, "latest_receipt");
      if (string.IsNullOrEmpty(latestReceipt)) return null;

      var verified = await VerifyReceiptRawAsync(latestReceipt);
      if (!PaymentVendorSupport.TryGetLong(verified["status"], out var st) || st != 0) return null;

      var subscription = GetLatestSubscription(verified);
      if (subscription == null) return null;

      var active = IsSubscriptionActive(subscription, clock);
      var canceled = PaymentVendorSupport.IsTruthy(subscription["cancellation_date"]) || PaymentVendorSupport.IsTruthy(subscription["cancellation_date_ms"]);
      var originalTxId = PaymentVendorSupport.GetString(subscription, "original_transaction_id");
      var productId = PaymentVendorSupport.GetString(subscription, "product_id");
      if (string.IsNullOrEmpty(originalTxId) || string.IsNullOrEmpty(productId) ||
          (type == "renewed" && !active) ||
          (type == "expired" && active) ||
          (type is "canceled" or "refund" && !canceled))
        return null;

      var sub = new JsonObject
      {
        ["transactionId"] = originalTxId,
        ["productId"] = productId,
      };
      var expiresStr = PaymentVendorSupport.GetString(subscription, "expires_date_ms");
      if (long.TryParse(expiresStr, NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsedMs) &&
          PaymentVendorSupport.ToIsoExpires(parsedMs) is { } expIso)
        sub["expiresAt"] = expIso;
      if (GetAutoRenewStatus(verified, originalTxId) is { } ar) sub["autoRenews"] = ar;
      return new PaymentWebhook(type, PaymentVendorSupport.ToElement(sub));
    }
    catch (Exception)
    {
      logger?.Write(Severity.Error, "Apple notification verification failed");
      return null;
    }
  }
}

public sealed class GooglePayments : IReceiptPayments, IPaymentNotifications
{
  public const string DefaultApiBaseUrl = "https://androidpublisher.googleapis.com";
  public const string DefaultTokenUrl = "https://oauth2.googleapis.com/token";
  private const string Scope = "https://www.googleapis.com/auth/androidpublisher";
  private static readonly Regex TzSuffix = new(@"(?:Z|[+-]\d{2}:\d{2})$", RegexOptions.CultureInvariant);

  private static readonly HashSet<string> EntitledStates = new(StringComparer.Ordinal)
  {
    "SUBSCRIPTION_STATE_ACTIVE",
    "SUBSCRIPTION_STATE_IN_GRACE_PERIOD",
    "SUBSCRIPTION_STATE_CANCELED",
  };

  private static readonly Dictionary<int, string> NotificationTypeMap = new()
  {
    [1] = "renewed",
    [2] = "renewed",
    [3] = "unsubscribed",
    [4] = "renewed",
    [5] = "on_hold",
    [6] = "grace_period",
    [7] = "renewed",
    [8] = "price_change",
    [9] = "deferred",
    [10] = "paused",
    [11] = "paused",
    [12] = "revoked",
    [13] = "expired",
  };

  private static readonly Dictionary<int, string> OneTimeProductTypeMap = new()
  {
    [1] = "purchased",
    [2] = "canceled",
  };

  private readonly HttpClient http;
  private readonly IConfiguration? config;
  private readonly string? serviceKeyOverride;
  private readonly string? packageNameOverride;
  private readonly string apiBaseUrl;
  private readonly string? tokenUrlOverride;
  private readonly TimeProvider clock;
  private readonly Secrets? secrets;
  private readonly ILogSink? logger;
  private readonly Lock tokenGate = new();
  private (string Key, string Token, long ExpiresAtMs)? cachedToken;

  public GooglePayments(
    HttpClient http,
    IConfiguration? config = null,
    string? serviceKeyJson = null,
    string? packageName = null,
    string? apiBaseUrl = null,
    string? tokenUrl = null,
    TimeProvider? clock = null,
    Secrets? secrets = null,
    ILogSink? logger = null)
  {
    this.http = http;
    this.config = config;
    serviceKeyOverride = serviceKeyJson;
    packageNameOverride = packageName;
    this.apiBaseUrl = (apiBaseUrl ?? DefaultApiBaseUrl).TrimEnd('/');
    tokenUrlOverride = tokenUrl;
    this.clock = clock ?? TimeProvider.System;
    this.secrets = secrets;
    this.logger = logger;
  }

  public string ProviderName => "google";
  public string VerifyFlow => "receipt";
  public string NotificationFlow => "server-notification";

  private string? ConfiguredPackageName => packageNameOverride ?? config?["GOOGLE_PLAY_PACKAGE_NAME"];

  private string RequirePackageName()
  {
    var name = ConfiguredPackageName;
    if (string.IsNullOrEmpty(name))
      throw PaymentVendorSupport.ConfigNotConfigured("@molecule/api-payments-google", "GOOGLE_PLAY_PACKAGE_NAME", "payments", secrets);
    return name;
  }

  private JsonObject GetServiceKeyObject()
  {
    var raw = serviceKeyOverride ?? config?["GOOGLE_API_SERVICE_KEY_OBJECT"];
    if (string.IsNullOrEmpty(raw))
      throw PaymentVendorSupport.ConfigNotConfigured("@molecule/api-payments-google", "GOOGLE_API_SERVICE_KEY_OBJECT", "payments", secrets);
    try
    {
      return JsonNode.Parse(raw)?.AsObject()
        ?? throw new InvalidOperationException("Error parsing Google API service key object: GOOGLE_API_SERVICE_KEY_OBJECT is set but is not valid JSON.");
    }
    catch (JsonException)
    {
      throw new InvalidOperationException("Error parsing Google API service key object: GOOGLE_API_SERVICE_KEY_OBJECT is set but is not valid JSON.");
    }
  }

  private async Task<string> GetAccessTokenAsync(CancellationToken cancel = default)
  {
    var keyObj = GetServiceKeyObject();
    var clientEmail = PaymentVendorSupport.GetString(keyObj, "client_email") ?? "";
    var privateKey = PaymentVendorSupport.GetString(keyObj, "private_key") ?? "";
    var tokenUri = tokenUrlOverride ?? PaymentVendorSupport.GetString(keyObj, "token_uri") ?? DefaultTokenUrl;
    var cacheKey = $"{tokenUri}:{clientEmail}";
    var nowMs = clock.GetUtcNow().ToUnixTimeMilliseconds();

    lock (tokenGate)
    {
      if (cachedToken is { } c && c.Key == cacheKey && nowMs < c.ExpiresAtMs - 60_000)
        return c.Token;
    }

    var nowSec = nowMs / 1000;
    var header = WebEncoders.Base64UrlEncode(Encoding.UTF8.GetBytes("{\"alg\":\"RS256\",\"typ\":\"JWT\"}"));
    var claimObj = new JsonObject
    {
      ["iss"] = clientEmail,
      ["scope"] = Scope,
      ["aud"] = tokenUri,
      ["iat"] = nowSec,
      ["exp"] = nowSec + 3600,
    };
    var claims = WebEncoders.Base64UrlEncode(Encoding.UTF8.GetBytes(claimObj.ToJsonString(PaymentVendorSupport.CompactJson)));
    var signingInput = $"{header}.{claims}";
    var normalizedPem = privateKey.Contains("\\n", StringComparison.Ordinal)
      ? privateKey.Replace("\\n", "\n", StringComparison.Ordinal)
      : privateKey;
    using var rsa = RSA.Create();
    rsa.ImportFromPem(normalizedPem);
    var sig = rsa.SignData(Encoding.UTF8.GetBytes(signingInput), HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
    var assertion = $"{signingInput}.{WebEncoders.Base64UrlEncode(sig)}";

    using var req = new HttpRequestMessage(HttpMethod.Post, tokenUri)
    {
      Content = new FormUrlEncodedContent(new Dictionary<string, string>
      {
        ["grant_type"] = "urn:ietf:params:oauth:grant-type:jwt-bearer",
        ["assertion"] = assertion,
      }),
    };
    using var res = await http.SendAsync(req, cancel);
    var body = await res.Content.ReadAsStringAsync(cancel);
    if (!res.IsSuccessStatusCode)
      throw new HttpRequestException($"Google OAuth token exchange failed ({(int)res.StatusCode})");
    var parsed = JsonNode.Parse(body)?.AsObject() ?? throw new InvalidDataException("Google OAuth token response was not a JSON object.");
    var accessToken = PaymentVendorSupport.GetString(parsed, "access_token")
      ?? throw new InvalidDataException("Google OAuth token response missing access_token.");
    var expiresIn = PaymentVendorSupport.TryGetLong(parsed["expires_in"], out var exp) ? exp : 3600L;
    lock (tokenGate)
      cachedToken = (cacheKey, accessToken, nowMs + expiresIn * 1000);
    return accessToken;
  }

  public async Task<JsonObject?> VerifySubscriptionAsync(string productId, string purchaseToken, CancellationToken cancel = default)
  {
    _ = productId;
    _ = GetServiceKeyObject();
    var pkg = RequirePackageName();
    var token = await GetAccessTokenAsync(cancel);
    var url = $"{apiBaseUrl}/androidpublisher/v3/applications/{Uri.EscapeDataString(pkg)}/purchases/subscriptionsv2/tokens/{Uri.EscapeDataString(purchaseToken)}";
    using var req = new HttpRequestMessage(HttpMethod.Get, url);
    req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
    using var res = await http.SendAsync(req, cancel);
    var text = await res.Content.ReadAsStringAsync(cancel);
    if (!res.IsSuccessStatusCode)
      throw new HttpRequestException($"Google Play subscriptionsv2.get failed ({(int)res.StatusCode})");
    return JsonNode.Parse(text)?.AsObject();
  }

  public async Task<JsonObject?> VerifyProductAsync(string productId, string purchaseToken, CancellationToken cancel = default)
  {
    _ = GetServiceKeyObject();
    var pkg = RequirePackageName();
    var token = await GetAccessTokenAsync(cancel);
    var url = $"{apiBaseUrl}/androidpublisher/v3/applications/{Uri.EscapeDataString(pkg)}/purchases/products/{Uri.EscapeDataString(productId)}/tokens/{Uri.EscapeDataString(purchaseToken)}";
    using var req = new HttpRequestMessage(HttpMethod.Get, url);
    req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
    using var res = await http.SendAsync(req, cancel);
    var text = await res.Content.ReadAsStringAsync(cancel);
    if (!res.IsSuccessStatusCode)
      throw new HttpRequestException($"Google Play products.get failed ({(int)res.StatusCode})");
    return JsonNode.Parse(text)?.AsObject();
  }

  public async Task AcknowledgeSubscriptionAsync(string productId, string purchaseToken, CancellationToken cancel = default)
  {
    _ = GetServiceKeyObject();
    var pkg = RequirePackageName();
    var token = await GetAccessTokenAsync(cancel);
    var url = $"{apiBaseUrl}/androidpublisher/v3/applications/{Uri.EscapeDataString(pkg)}/purchases/subscriptions/{Uri.EscapeDataString(productId)}/tokens/{Uri.EscapeDataString(purchaseToken)}:acknowledge";
    using var req = new HttpRequestMessage(HttpMethod.Post, url) { Content = new StringContent("{}", Encoding.UTF8, "application/json") };
    req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
    using var res = await http.SendAsync(req, cancel);
    if (!res.IsSuccessStatusCode)
      throw new HttpRequestException($"Google Play subscriptions.acknowledge failed ({(int)res.StatusCode})");
  }

  public async Task AcknowledgeProductAsync(string productId, string purchaseToken, CancellationToken cancel = default)
  {
    _ = GetServiceKeyObject();
    var pkg = RequirePackageName();
    var token = await GetAccessTokenAsync(cancel);
    var url = $"{apiBaseUrl}/androidpublisher/v3/applications/{Uri.EscapeDataString(pkg)}/purchases/products/{Uri.EscapeDataString(productId)}/tokens/{Uri.EscapeDataString(purchaseToken)}:acknowledge";
    using var req = new HttpRequestMessage(HttpMethod.Post, url) { Content = new StringContent("{}", Encoding.UTF8, "application/json") };
    req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
    using var res = await http.SendAsync(req, cancel);
    if (!res.IsSuccessStatusCode)
      throw new HttpRequestException($"Google Play products.acknowledge failed ({(int)res.StatusCode})");
  }

  public static bool IsSubscriptionActive(JsonObject? subscription)
  {
    var state = PaymentVendorSupport.GetString(subscription, "subscriptionState");
    return state is "SUBSCRIPTION_STATE_ACTIVE" or "SUBSCRIPTION_STATE_IN_GRACE_PERIOD";
  }

  public static JsonObject NormalizeSubscription(JsonObject subscription, string productId)
  {
    var state = PaymentVendorSupport.GetString(subscription, "subscriptionState") ?? "";
    var normalizedStatus = state switch
    {
      "SUBSCRIPTION_STATE_PENDING" => "pending",
      "SUBSCRIPTION_STATE_ACTIVE" => "active",
      "SUBSCRIPTION_STATE_PAUSED" => "paused",
      "SUBSCRIPTION_STATE_IN_GRACE_PERIOD" => "active",
      "SUBSCRIPTION_STATE_ON_HOLD" => "past_due",
      "SUBSCRIPTION_STATE_CANCELED" => "canceled",
      "SUBSCRIPTION_STATE_EXPIRED" => "expired",
      _ => "unknown",
    };

    var lineItem = (subscription["lineItems"] as JsonArray)?
      .OfType<JsonObject>()
      .FirstOrDefault(item => PaymentVendorSupport.GetString(item, "productId") == productId);

    var result = new JsonObject
    {
      ["provider"] = "google",
      ["subscriptionId"] = PaymentVendorSupport.GetString(lineItem, "latestSuccessfulOrderId") ?? "",
      ["productId"] = productId,
      ["status"] = normalizedStatus,
      ["isActive"] = IsSubscriptionActive(subscription),
      ["willRenew"] = (lineItem?["autoRenewingPlan"] as JsonObject)?["autoRenewEnabled"]?.GetValueKind() == JsonValueKind.True,
      ["rawData"] = subscription.DeepClone(),
    };
    if (PaymentVendorSupport.TryParseIsoMs(PaymentVendorSupport.GetString(subscription, "startTime"), out var startMs))
      result["currentPeriodStart"] = startMs;
    if (PaymentVendorSupport.TryParseIsoMs(PaymentVendorSupport.GetString(lineItem, "expiryTime"), out var endMs))
      result["currentPeriodEnd"] = endMs;
    var cancelTime = PaymentVendorSupport.GetString(
      (subscription["canceledStateContext"] as JsonObject)?["userInitiatedCancellation"] as JsonObject,
      "cancelTime");
    if (PaymentVendorSupport.TryParseIsoMs(cancelTime, out var cancelMs))
      result["canceledAt"] = cancelMs;
    return result;
  }

  private static bool TryParseGoogleExpiry(string? value, out long ms)
  {
    if (!string.IsNullOrEmpty(value) && TzSuffix.IsMatch(value) && PaymentVendorSupport.TryParseIsoMs(value, out ms))
      return true;
    ms = 0;
    return false;
  }

  private static string? SubscriptionOrderId(JsonObject subscription, string? latestOrder)
  {
    if (!string.IsNullOrEmpty(latestOrder)) return latestOrder;
    var legacy = PaymentVendorSupport.GetString(subscription, "latestOrderId");
    return string.IsNullOrEmpty(legacy) ? null : legacy;
  }

  private static string HashToken(string token) =>
    Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(token)));

  public Task<VerifiedSubscription?> VerifyReceipt(string receipt, string productId) => VerifyPurchase(receipt, productId);

  public async Task<VerifiedSubscription?> VerifyPurchase(string receipt, string productId)
  {
    try
    {
      var subscription = await VerifySubscriptionAsync(productId, receipt);
      if (subscription == null) return null;

      var lineItem = (subscription["lineItems"] as JsonArray)?
        .OfType<JsonObject>()
        .FirstOrDefault(item => PaymentVendorSupport.GetString(item, "productId") == productId);
      var state = PaymentVendorSupport.GetString(subscription, "subscriptionState");
      var transactionId = SubscriptionOrderId(subscription, PaymentVendorSupport.GetString(lineItem, "latestSuccessfulOrderId"));
      var hasExpiry = TryParseGoogleExpiry(PaymentVendorSupport.GetString(lineItem, "expiryTime"), out var expiresAt);

      if (lineItem == null || string.IsNullOrEmpty(state) || !EntitledStates.Contains(state) ||
          string.IsNullOrEmpty(transactionId) || !hasExpiry ||
          expiresAt <= clock.GetUtcNow().ToUnixTimeMilliseconds())
        return null;

      var autoRenews = (lineItem["autoRenewingPlan"] as JsonObject)?["autoRenewEnabled"]?.GetValueKind() == JsonValueKind.True;
      var verified = new VerifiedSubscription(
        productId,
        null,
        transactionId,
        PaymentVendorSupport.ToIsoExpires(expiresAt),
        autoRenews,
        new JsonObject
        {
          ["customerId"] = HashToken(receipt),
          ["subscriptionState"] = state,
        });

      if (PaymentVendorSupport.GetString(subscription, "acknowledgementState") != "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED")
      {
        try { await AcknowledgeSubscriptionAsync(productId, receipt); }
        catch (Exception) { logger?.Write(Severity.Error, "Google Play: failed to acknowledge subscription."); }
      }

      return verified;
    }
    catch (PaymentException ex) when (Payments.IsConfigNotConfiguredError(ex))
    {
      throw;
    }
    catch (Exception)
    {
      logger?.Write(Severity.Error, "Google Play: purchase verification failed.");
      return null;
    }
  }

  private static bool MatchesFieldKinds(JsonObject parent, string? subKey, params (string Key, bool IsNumber)[] fields)
  {
    JsonObject obj;
    if (subKey == null)
    {
      obj = parent;
    }
    else
    {
      if (!parent.TryGetPropertyValue(subKey, out var node)) return true;
      if (node is not JsonObject subObj) return false;
      obj = subObj;
    }
    foreach (var (key, isNumber) in fields)
    {
      if (!obj.TryGetPropertyValue(key, out var val)) continue;
      if (val == null) return false;
      if (isNumber && val.GetValueKind() != JsonValueKind.Number) return false;
      if (!isNumber && val.GetValueKind() != JsonValueKind.String) return false;
    }
    return true;
  }

  private static bool IsValidRtdnData(JsonObject data) =>
    MatchesFieldKinds(data, "subscriptionNotification", ("notificationType", true), ("purchaseToken", false), ("subscriptionId", false)) &&
    MatchesFieldKinds(data, "oneTimeProductNotification", ("version", false), ("notificationType", true), ("purchaseToken", false), ("sku", false)) &&
    MatchesFieldKinds(data, "voidedPurchaseNotification", ("purchaseToken", false), ("orderId", false), ("productType", true), ("refundType", true)) &&
    MatchesFieldKinds(data, "testNotification", ("version", false)) &&
    MatchesFieldKinds(data, null, ("packageName", false), ("eventTimeMillis", false));

  public async Task<PaymentWebhook?> ParseNotification(JsonElement body)
  {
    try
    {
      if (body.ValueKind != JsonValueKind.Object) return null;
      var root = JsonNode.Parse(body.GetRawText()) as JsonObject;
      var message = root?["message"] as JsonObject;
      var rawData = message?["data"];
      if (rawData == null) return null;

      JsonObject? data;
      if (rawData.GetValueKind() == JsonValueKind.String)
      {
        var decoded = Encoding.UTF8.GetString(Convert.FromBase64String(rawData.GetValue<string>()));
        data = JsonNode.Parse(decoded) as JsonObject;
      }
      else
      {
        data = rawData as JsonObject;
      }

      if (data == null || !IsValidRtdnData(data)) return null;
      if (data["testNotification"] is JsonObject) return null;

      if (data.ContainsKey("packageName") && PaymentVendorSupport.GetString(data, "packageName") != ConfiguredPackageName)
        return null;

      if (data["voidedPurchaseNotification"] is JsonObject voided)
      {
        var orderId = PaymentVendorSupport.GetString(voided, "orderId");
        var pToken = PaymentVendorSupport.GetString(voided, "purchaseToken");
        if (string.IsNullOrEmpty(orderId) || string.IsNullOrEmpty(pToken)) return null;
        return new PaymentWebhook("refund", PaymentVendorSupport.ToElement(new JsonObject { ["transactionId"] = orderId }));
      }

      if (data["oneTimeProductNotification"] is JsonObject otp)
      {
        var notifType = PaymentVendorSupport.TryGetLong(otp["notificationType"], out var nt) ? (int)nt : -1;
        var pToken = PaymentVendorSupport.GetString(otp, "purchaseToken");
        var sku = PaymentVendorSupport.GetString(otp, "sku");
        if (!OneTimeProductTypeMap.TryGetValue(notifType, out var otpType) || string.IsNullOrEmpty(pToken) || string.IsNullOrEmpty(sku))
          return null;

        JsonObject? purchase;
        try { purchase = await VerifyProductAsync(sku, pToken); }
        catch (Exception) { return null; }

        var orderId = PaymentVendorSupport.GetString(purchase, "orderId");
        var expectedState = otpType == "purchased" ? 0L : 1L;
        if (string.IsNullOrEmpty(orderId) || !PaymentVendorSupport.TryGetLong(purchase?["purchaseState"], out var ps) || ps != expectedState)
          return null;

        if (otpType == "purchased" && (!PaymentVendorSupport.TryGetLong(purchase?["acknowledgementState"], out var ack) || ack != 1L))
        {
          try { await AcknowledgeProductAsync(sku, pToken); }
          catch (Exception) { logger?.Write(Severity.Error, "Google Play: failed to acknowledge one-time product."); }
        }

        return new PaymentWebhook(otpType, PaymentVendorSupport.ToElement(new JsonObject
        {
          ["transactionId"] = orderId,
          ["productId"] = sku,
        }));
      }

      if (data["subscriptionNotification"] is not JsonObject subNotif) return null;
      var subNotifType = PaymentVendorSupport.TryGetLong(subNotif["notificationType"], out var snt) ? (int)snt : -1;
      var purchaseToken = PaymentVendorSupport.GetString(subNotif, "purchaseToken");
      var subscriptionId = PaymentVendorSupport.GetString(subNotif, "subscriptionId");
      if (!NotificationTypeMap.TryGetValue(subNotifType, out var type) ||
          string.IsNullOrEmpty(purchaseToken) || string.IsNullOrEmpty(subscriptionId))
        return null;

      JsonObject? subscription;
      try { subscription = await VerifySubscriptionAsync(subscriptionId, purchaseToken); }
      catch (Exception) { return null; }
      if (subscription == null) return null;

      var lineItem = (subscription["lineItems"] as JsonArray)?
        .OfType<JsonObject>()
        .FirstOrDefault(item => PaymentVendorSupport.GetString(item, "productId") == subscriptionId);
      var transactionId = SubscriptionOrderId(subscription, PaymentVendorSupport.GetString(lineItem, "latestSuccessfulOrderId"));
      if (lineItem == null || string.IsNullOrEmpty(transactionId)) return null;

      var hasExpiry = TryParseGoogleExpiry(PaymentVendorSupport.GetString(lineItem, "expiryTime"), out var expiresAt);
      var state = PaymentVendorSupport.GetString(subscription, "subscriptionState") ?? "";
      var entitled = EntitledStates.Contains(state) && hasExpiry && expiresAt > clock.GetUtcNow().ToUnixTimeMilliseconds();
      var terminal = type is "revoked" or "expired";
      if (terminal == entitled) return null;

      var parsed = new JsonObject
      {
        ["transactionId"] = transactionId,
        ["productId"] = subscriptionId,
        ["customerId"] = HashToken(purchaseToken),
        ["autoRenews"] = (lineItem["autoRenewingPlan"] as JsonObject)?["autoRenewEnabled"]?.GetValueKind() == JsonValueKind.True,
      };
      if (hasExpiry && PaymentVendorSupport.ToIsoExpires(expiresAt) is { } expIso) parsed["expiresAt"] = expIso;
      return new PaymentWebhook(type, PaymentVendorSupport.ToElement(parsed));
    }
    catch (Exception)
    {
      logger?.Write(Severity.Error, "Google Play: parseNotification error.");
      return null;
    }
  }
}

public sealed class PayPalApiException(int status, string message, string? paypalName = null, string? debugId = null) : Exception(message)
{
  public int Status => status;
  public string? PayPalName => paypalName;
  public string? DebugId => debugId;
}

public sealed class PayPalPayments : ISubscriptionPayments, IWebhookPayments
{
  public const string DefaultBaseUrl = "https://api-m.sandbox.paypal.com";

  private readonly HttpClient http;
  private readonly IConfiguration? config;
  private readonly Payments payments;
  private readonly IPaymentRecords? records;
  private readonly Bonds? bonds;
  private readonly string? clientIdOverride;
  private readonly string? clientSecretOverride;
  private readonly string? baseUrlOverride;
  private readonly string? webhookIdOverride;
  private readonly TimeProvider clock;
  private readonly Secrets? secrets;
  private readonly ILogSink? logger;
  private readonly Func<string, string, Task<JsonObject?>>? recordLookup;
  private readonly Lock tokenGate = new();
  private (string Key, string Token, long ExpiresAtMs)? cachedToken;

  public PayPalPayments(
    HttpClient http,
    IConfiguration? config = null,
    Payments? payments = null,
    IPaymentRecords? records = null,
    Bonds? bonds = null,
    string? clientId = null,
    string? clientSecret = null,
    string? baseUrl = null,
    string? webhookId = null,
    TimeProvider? clock = null,
    Secrets? secrets = null,
    ILogSink? logger = null,
    Func<string, string, Task<JsonObject?>>? recordLookup = null)
  {
    this.http = http;
    this.config = config;
    this.payments = payments ?? new Payments(config ?? new ConfigurationBuilder().Build());
    this.records = records;
    this.bonds = bonds;
    clientIdOverride = clientId;
    clientSecretOverride = clientSecret;
    baseUrlOverride = baseUrl;
    webhookIdOverride = webhookId;
    this.clock = clock ?? TimeProvider.System;
    this.secrets = secrets;
    this.logger = logger;
    this.recordLookup = recordLookup;
  }

  public string ProviderName => "paypal";
  public string VerifyFlow => "subscription";
  public string NotificationFlow => "webhook";

  public string GetBaseUrl() =>
    (baseUrlOverride ?? (string.IsNullOrEmpty(config?["PAYPAL_BASE_URL"]) ? DefaultBaseUrl : config!["PAYPAL_BASE_URL"]!)).TrimEnd('/');

  public async Task<string> GetAccessTokenAsync(CancellationToken cancel = default)
  {
    var clientId = clientIdOverride ?? config?["PAYPAL_CLIENT_ID"];
    if (string.IsNullOrEmpty(clientId))
      throw PaymentVendorSupport.ConfigNotConfigured("@molecule/api-payments-paypal", "PAYPAL_CLIENT_ID", "payments", secrets);
    var clientSecret = clientSecretOverride ?? config?["PAYPAL_CLIENT_SECRET"];
    if (string.IsNullOrEmpty(clientSecret))
      throw PaymentVendorSupport.ConfigNotConfigured("@molecule/api-payments-paypal", "PAYPAL_CLIENT_SECRET", "payments", secrets);

    var baseUrl = GetBaseUrl();
    var cacheKey = $"{baseUrl}:{clientId}";
    var nowMs = clock.GetUtcNow().ToUnixTimeMilliseconds();
    lock (tokenGate)
    {
      if (cachedToken is { } c && c.Key == cacheKey && nowMs < c.ExpiresAtMs - 60_000)
        return c.Token;
    }

    using var req = new HttpRequestMessage(HttpMethod.Post, $"{baseUrl}/v1/oauth2/token")
    {
      Content = new StringContent("grant_type=client_credentials", Encoding.UTF8, "application/x-www-form-urlencoded"),
    };
    req.Headers.Authorization = new AuthenticationHeaderValue(
      "Basic",
      Convert.ToBase64String(Encoding.UTF8.GetBytes($"{clientId}:{clientSecret}")));

    using var res = await http.SendAsync(req, cancel);
    var text = await res.Content.ReadAsStringAsync(cancel);
    JsonObject? parsed = null;
    try { parsed = JsonNode.Parse(text) as JsonObject; }
    catch (JsonException) { }
    if (!res.IsSuccessStatusCode)
    {
      var errDesc = PaymentVendorSupport.GetString(parsed, "error_description")
        ?? PaymentVendorSupport.GetString(parsed, "error")
        ?? res.ReasonPhrase ?? "";
      throw new PayPalApiException((int)res.StatusCode, $"PayPal OAuth token request failed ({(int)res.StatusCode}): {errDesc}", PaymentVendorSupport.GetString(parsed, "error"));
    }
    var accessToken = PaymentVendorSupport.GetString(parsed, "access_token");
    if (string.IsNullOrEmpty(accessToken))
      throw new PayPalApiException((int)res.StatusCode, "PayPal OAuth token response missing access_token");
    var expiresIn = PaymentVendorSupport.TryGetLong(parsed?["expires_in"], out var exp) ? exp : 300L;
    lock (tokenGate)
      cachedToken = (cacheKey, accessToken, nowMs + expiresIn * 1000);
    return accessToken;
  }

  private async Task<JsonObject?> ApiRequestAsync(HttpMethod method, string path, JsonObject? body = null, IReadOnlyDictionary<string, string>? headers = null, CancellationToken cancel = default)
  {
    var token = await GetAccessTokenAsync(cancel);
    using var req = new HttpRequestMessage(method, $"{GetBaseUrl()}{path}");
    req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
    if (headers != null)
      foreach (var pair in headers) req.Headers.TryAddWithoutValidation(pair.Key, pair.Value);
    if (body != null)
      req.Content = new StringContent(body.ToJsonString(PaymentVendorSupport.CompactJson), Encoding.UTF8, "application/json");

    using var res = await http.SendAsync(req, cancel);
    if ((int)res.StatusCode == 204) return null;
    var text = await res.Content.ReadAsStringAsync(cancel);
    JsonObject? parsed = null;
    try { parsed = JsonNode.Parse(text) as JsonObject; }
    catch (JsonException) { }

    if (!res.IsSuccessStatusCode)
    {
      var detail = PaymentVendorSupport.GetString(parsed, "message")
        ?? PaymentVendorSupport.GetString(parsed, "error_description")
        ?? res.ReasonPhrase ?? "";
      throw new PayPalApiException(
        (int)res.StatusCode,
        $"PayPal {method.Method} {path} failed ({(int)res.StatusCode}): {detail}",
        PaymentVendorSupport.GetString(parsed, "name") ?? PaymentVendorSupport.GetString(parsed, "error"),
        PaymentVendorSupport.GetString(parsed, "debug_id"));
    }
    return parsed;
  }

  private static string? ApproveUrlFromLinks(JsonNode? linksNode) =>
    (linksNode as JsonArray)?
      .OfType<JsonObject>()
      .FirstOrDefault(l => PaymentVendorSupport.GetString(l, "rel") == "approve")?["href"]?.GetValue<string>();

  public async Task<string> CreateProductAsync(string name, string? description = null, string type = "SERVICE", CancellationToken cancel = default)
  {
    var body = new JsonObject { ["name"] = name, ["type"] = type, ["category"] = "SOFTWARE" };
    if (description != null) body["description"] = description;
    var res = await ApiRequestAsync(HttpMethod.Post, "/v1/catalogs/products", body, cancel: cancel);
    return PaymentVendorSupport.GetString(res, "id") ?? "";
  }

  public async Task<string> CreatePlanAsync(string productId, string name, string interval, string price, string currency = "USD", int intervalCount = 1, CancellationToken cancel = default)
  {
    var body = new JsonObject
    {
      ["product_id"] = productId,
      ["name"] = name,
      ["billing_cycles"] = new JsonArray(new JsonObject
      {
        ["frequency"] = new JsonObject { ["interval_unit"] = interval, ["interval_count"] = intervalCount },
        ["tenure_type"] = "REGULAR",
        ["sequence"] = 1,
        ["total_cycles"] = 0,
        ["pricing_scheme"] = new JsonObject
        {
          ["fixed_price"] = new JsonObject { ["value"] = price, ["currency_code"] = currency },
        },
      }),
      ["payment_preferences"] = new JsonObject
      {
        ["auto_bill_outstanding"] = true,
        ["payment_failure_threshold"] = 3,
      },
    };
    var res = await ApiRequestAsync(HttpMethod.Post, "/v1/billing/plans", body, cancel: cancel);
    return PaymentVendorSupport.GetString(res, "id") ?? "";
  }

  public async Task<JsonObject> GetPlanAsync(string planId, CancellationToken cancel = default) =>
    await ApiRequestAsync(HttpMethod.Get, $"/v1/billing/plans/{Uri.EscapeDataString(planId)}", cancel: cancel) ?? new JsonObject();

  public async Task<(string Id, string? Url)> CreateSubscriptionAsync(string planId, string returnUrl, string cancelUrl, string? customId = null, int? quantity = null, string? idempotencyKey = null, CancellationToken cancel = default)
  {
    var body = new JsonObject
    {
      ["plan_id"] = planId,
      ["application_context"] = new JsonObject
      {
        ["return_url"] = returnUrl,
        ["cancel_url"] = cancelUrl,
        ["user_action"] = "SUBSCRIBE_NOW",
      },
    };
    if (!string.IsNullOrEmpty(customId)) body["custom_id"] = customId;
    if (quantity is > 1) body["quantity"] = quantity.Value.ToString(CultureInfo.InvariantCulture);
    var hdrs = !string.IsNullOrEmpty(idempotencyKey) ? new Dictionary<string, string> { ["PayPal-Request-Id"] = idempotencyKey } : null;
    var sub = await ApiRequestAsync(HttpMethod.Post, "/v1/billing/subscriptions", body, hdrs, cancel);
    return (PaymentVendorSupport.GetString(sub, "id") ?? "", ApproveUrlFromLinks(sub?["links"]));
  }

  public async Task<JsonObject> GetSubscriptionAsync(string subscriptionId, CancellationToken cancel = default) =>
    await ApiRequestAsync(HttpMethod.Get, $"/v1/billing/subscriptions/{Uri.EscapeDataString(subscriptionId)}", cancel: cancel) ?? new JsonObject();

  public async Task<bool> CancelSubscriptionByIdAsync(string subscriptionId, string? reason = null, CancellationToken cancel = default)
  {
    await ApiRequestAsync(
      HttpMethod.Post,
      $"/v1/billing/subscriptions/{Uri.EscapeDataString(subscriptionId)}/cancel",
      new JsonObject { ["reason"] = reason ?? "Canceled by the subscriber" },
      cancel: cancel);
    return true;
  }

  public async Task<(JsonObject Subscription, string? ApproveUrl)> ReviseSubscriptionAsync(string subscriptionId, string planId, CancellationToken cancel = default)
  {
    var sub = await ApiRequestAsync(
      HttpMethod.Post,
      $"/v1/billing/subscriptions/{Uri.EscapeDataString(subscriptionId)}/revise",
      new JsonObject { ["plan_id"] = planId },
      cancel: cancel) ?? new JsonObject();
    return (sub, ApproveUrlFromLinks(sub["links"]));
  }

  public async Task<(string Id, string? Url)> CreateOrderAsync(string amount, string returnUrl, string cancelUrl, string currency = "USD", string? referenceId = null, string? customId = null, string? idempotencyKey = null, CancellationToken cancel = default)
  {
    var unit = new JsonObject
    {
      ["amount"] = new JsonObject { ["currency_code"] = currency, ["value"] = amount },
    };
    if (!string.IsNullOrEmpty(referenceId)) unit["reference_id"] = referenceId;
    if (!string.IsNullOrEmpty(customId)) unit["custom_id"] = customId;
    var body = new JsonObject
    {
      ["intent"] = "CAPTURE",
      ["purchase_units"] = new JsonArray(unit),
      ["application_context"] = new JsonObject
      {
        ["return_url"] = returnUrl,
        ["cancel_url"] = cancelUrl,
        ["user_action"] = "PAY_NOW",
      },
    };
    var hdrs = !string.IsNullOrEmpty(idempotencyKey) ? new Dictionary<string, string> { ["PayPal-Request-Id"] = idempotencyKey } : null;
    var order = await ApiRequestAsync(HttpMethod.Post, "/v2/checkout/orders", body, hdrs, cancel);
    return (PaymentVendorSupport.GetString(order, "id") ?? "", ApproveUrlFromLinks(order?["links"]));
  }

  public async Task<JsonObject> GetOrderAsync(string orderId, CancellationToken cancel = default) =>
    await ApiRequestAsync(HttpMethod.Get, $"/v2/checkout/orders/{Uri.EscapeDataString(orderId)}", cancel: cancel) ?? new JsonObject();

  public async Task<JsonObject> CaptureOrderAsync(string orderId, CancellationToken cancel = default) =>
    await ApiRequestAsync(HttpMethod.Post, $"/v2/checkout/orders/{Uri.EscapeDataString(orderId)}/capture", cancel: cancel) ?? new JsonObject();

  public async Task<JsonObject?> VerifyWebhookSignatureAsync(
    string authAlgo,
    string certUrl,
    string transmissionId,
    string transmissionSig,
    string transmissionTime,
    JsonObject webhookEvent,
    CancellationToken cancel = default)
  {
    var webhookId = webhookIdOverride ?? config?["PAYPAL_WEBHOOK_ID"];
    if (string.IsNullOrEmpty(webhookId))
      throw PaymentVendorSupport.ConfigNotConfigured("@molecule/api-payments-paypal", "PAYPAL_WEBHOOK_ID", "payment webhook verification", secrets);

    var result = await ApiRequestAsync(
      HttpMethod.Post,
      "/v1/notifications/verify-webhook-signature",
      new JsonObject
      {
        ["auth_algo"] = authAlgo,
        ["cert_url"] = certUrl,
        ["transmission_id"] = transmissionId,
        ["transmission_sig"] = transmissionSig,
        ["transmission_time"] = transmissionTime,
        ["webhook_id"] = webhookId,
        ["webhook_event"] = webhookEvent.DeepClone(),
      },
      cancel: cancel);
    if (PaymentVendorSupport.GetString(result, "verification_status") != "SUCCESS") return null;

    var outObj = new JsonObject
    {
      ["type"] = PaymentVendorSupport.GetString(webhookEvent, "event_type") ?? "",
      ["resource"] = (webhookEvent["resource"] as JsonObject)?.DeepClone() ?? new JsonObject(),
    };
    if (PaymentVendorSupport.GetString(webhookEvent, "id") is { } id) outObj["id"] = id;
    return outObj;
  }

  public static string NormalizeSubscriptionStatus(string? rawStatus) => rawStatus switch
  {
    "APPROVAL_PENDING" or "APPROVED" => "pending",
    "ACTIVE" => "active",
    "SUSPENDED" => "past_due",
    "CANCELLED" => "canceled",
    "EXPIRED" => "expired",
    _ => "unknown",
  };

  public static JsonObject NormalizeSubscription(JsonObject subscription, JsonObject? plan = null)
  {
    var status = PaymentVendorSupport.GetString(subscription, "status");
    var periodStart = PaymentVendorSupport.GetString(subscription, "status_update_time")
      ?? PaymentVendorSupport.GetString(subscription, "create_time");
    var periodEnd = PaymentVendorSupport.GetString(subscription["billing_info"] as JsonObject, "next_billing_time");
    var result = new JsonObject
    {
      ["provider"] = "paypal",
      ["subscriptionId"] = PaymentVendorSupport.GetString(subscription, "id") ?? "",
      ["productId"] = PaymentVendorSupport.GetString(plan, "product_id") ?? PaymentVendorSupport.GetString(subscription, "plan_id") ?? "",
      ["status"] = NormalizeSubscriptionStatus(status),
      ["isActive"] = status == "ACTIVE",
      ["willRenew"] = status == "ACTIVE",
      ["rawData"] = subscription.DeepClone(),
    };
    if (PaymentVendorSupport.TryParseIsoMs(periodStart, out var startMs)) result["currentPeriodStart"] = startMs;
    if (PaymentVendorSupport.TryParseIsoMs(periodEnd, out var endMs)) result["currentPeriodEnd"] = endMs;
    if (status == "CANCELLED" && PaymentVendorSupport.TryParseIsoMs(PaymentVendorSupport.GetString(subscription, "status_update_time"), out var canceledMs))
      result["canceledAt"] = canceledMs;
    return result;
  }

  public static string MapPayPalEventType(string eventType) => eventType switch
  {
    "BILLING.SUBSCRIPTION.CREATED" or "BILLING.SUBSCRIPTION.ACTIVATED" => "created",
    "BILLING.SUBSCRIPTION.UPDATED" or "BILLING.SUBSCRIPTION.RE-ACTIVATED" or "PAYMENT.SALE.COMPLETED" => "renewed",
    "BILLING.SUBSCRIPTION.CANCELLED" => "canceled",
    "BILLING.SUBSCRIPTION.SUSPENDED" => "paused",
    "BILLING.SUBSCRIPTION.EXPIRED" => "expired",
    "PAYMENT.SALE.REFUNDED" or "PAYMENT.SALE.REVERSED" => "refund",
    _ => eventType,
  };

  private async Task<JsonObject?> TryGetPlanAsync(string planId)
  {
    try { return await GetPlanAsync(planId); }
    catch (Exception) { return null; }
  }

  private async Task<JsonObject> SubscriptionFieldsFromResourceAsync(JsonObject subscription)
  {
    var planId = PaymentVendorSupport.GetString(subscription, "plan_id");
    var plan = !string.IsNullOrEmpty(planId) ? await TryGetPlanAsync(planId) : null;
    var nextBillingStr = PaymentVendorSupport.GetString(subscription["billing_info"] as JsonObject, "next_billing_time");
    var payerId = PaymentVendorSupport.GetString(subscription["subscriber"] as JsonObject, "payer_id");
    var rawStatus = PaymentVendorSupport.GetString(subscription, "status");

    var fields = new JsonObject
    {
      ["autoRenews"] = rawStatus == "ACTIVE",
      ["status"] = NormalizeSubscriptionStatus(rawStatus),
      ["isActive"] = rawStatus == "ACTIVE",
    };
    if (!string.IsNullOrEmpty(payerId)) fields["customerId"] = payerId;
    if (PaymentVendorSupport.GetString(subscription, "id") is { Length: > 0 } txId) fields["transactionId"] = txId;
    if (PaymentVendorSupport.GetString(plan, "product_id") is { Length: > 0 } prodId) fields["productId"] = prodId;
    if (!string.IsNullOrEmpty(planId)) fields["priceId"] = planId;
    if (PaymentVendorSupport.TryParseIsoMs(nextBillingStr, out var nextMs) && PaymentVendorSupport.ToIsoExpires(nextMs) is { } expIso)
      fields["expiresAt"] = expIso;
    return fields;
  }

  public async Task<VerifiedSubscription?> VerifySubscription(string subscriptionId)
  {
    try
    {
      if (subscriptionId.StartsWith("I-", StringComparison.Ordinal))
      {
        var subscription = await GetSubscriptionAsync(subscriptionId);
        var planId = PaymentVendorSupport.GetString(subscription, "plan_id");
        var plan = !string.IsNullOrEmpty(planId) ? await TryGetPlanAsync(planId) : null;
        var normalized = NormalizeSubscription(subscription, plan);

        if (normalized["isActive"]?.GetValue<bool>() != true) return null;
        if (PaymentVendorSupport.TryGetLong(normalized["currentPeriodEnd"], out var periodEndMs) &&
            periodEndMs > 0 && periodEndMs <= clock.GetUtcNow().ToUnixTimeMilliseconds())
          return null;

        var data = new JsonObject
        {
          ["planId"] = planId,
          ["subscriptionId"] = normalized["subscriptionId"]!.GetValue<string>(),
          ["viaCheckoutSession"] = true,
        };
        if (PaymentVendorSupport.GetString(subscription["subscriber"] as JsonObject, "payer_id") is { } payerId)
          data["customerId"] = payerId;
        if (PaymentVendorSupport.GetString(subscription, "custom_id") is { Length: > 0 } customId)
          data["userId"] = customId;

        return new VerifiedSubscription(
          PaymentVendorSupport.GetString(plan, "product_id") ?? normalized["productId"]!.GetValue<string>(),
          planId,
          normalized["subscriptionId"]!.GetValue<string>(),
          periodEndMs > 0 ? PaymentVendorSupport.ToIsoExpires(periodEndMs) : null,
          normalized["willRenew"]!.GetValue<bool>(),
          data);
      }

      var order = await GetOrderAsync(subscriptionId);
      if (PaymentVendorSupport.GetString(order, "status") == "APPROVED")
        order = await CaptureOrderAsync(subscriptionId);
      if (PaymentVendorSupport.GetString(order, "status") != "COMPLETED") return null;

      var unit = (order["purchase_units"] as JsonArray)?.FirstOrDefault() as JsonObject;
      var productId = PaymentVendorSupport.GetString(unit, "reference_id")
        ?? PaymentVendorSupport.GetString(unit, "custom_id")
        ?? "";
      var capture = ((unit?["payments"] as JsonObject)?["captures"] as JsonArray)?.FirstOrDefault() as JsonObject;
      var orderData = new JsonObject
      {
        ["orderId"] = PaymentVendorSupport.GetString(order, "id"),
        ["viaCheckoutSession"] = true,
      };
      if (PaymentVendorSupport.GetString(order["payer"] as JsonObject, "payer_id") is { } orderPayerId)
        orderData["customerId"] = orderPayerId;
      if (PaymentVendorSupport.GetString(unit, "custom_id") is { Length: > 0 } unitCustomId)
        orderData["userId"] = unitCustomId;

      return new VerifiedSubscription(
        productId,
        null,
        PaymentVendorSupport.GetString(capture, "id") ?? PaymentVendorSupport.GetString(order, "id"),
        null,
        false,
        orderData);
    }
    catch (PaymentException ex) when (Payments.IsConfigNotConfiguredError(ex))
    {
      throw;
    }
    catch (Exception)
    {
      logger?.Write(Severity.Error, "PayPal verifySubscription error");
      return null;
    }
  }

  public async Task<PaymentWebhook?> HandleWebhookEvent(HttpRequest request)
  {
    var (rawBody, headers) = await PaymentVendorSupport.ReadRequestAsync(request);
    return await HandleWebhookEvent(rawBody, headers);
  }

  public async Task<PaymentWebhook?> HandleWebhookEvent(string? rawBody, IReadOnlyDictionary<string, string>? headers)
  {
    try
    {
      var transmissionId = PaymentVendorSupport.ReadHeader(headers, "paypal-transmission-id");
      var transmissionTime = PaymentVendorSupport.ReadHeader(headers, "paypal-transmission-time");
      var transmissionSig = PaymentVendorSupport.ReadHeader(headers, "paypal-transmission-sig");
      var certUrl = PaymentVendorSupport.ReadHeader(headers, "paypal-cert-url");
      var authAlgo = PaymentVendorSupport.ReadHeader(headers, "paypal-auth-algo");

      if (string.IsNullOrEmpty(rawBody) || string.IsNullOrEmpty(transmissionId) ||
          string.IsNullOrEmpty(transmissionTime) || string.IsNullOrEmpty(transmissionSig) ||
          string.IsNullOrEmpty(certUrl))
        return null;

      JsonObject? webhookEvent;
      try { webhookEvent = JsonNode.Parse(rawBody) as JsonObject; }
      catch (JsonException) { return null; }
      if (webhookEvent == null) return null;

      var ev = await VerifyWebhookSignatureAsync(authAlgo ?? "", certUrl, transmissionId, transmissionSig, transmissionTime, webhookEvent);
      var evType = PaymentVendorSupport.GetString(ev, "type");
      if (ev == null || string.IsNullOrEmpty(evType)) return null;

      var resource = ev["resource"] as JsonObject ?? new JsonObject();
      if (evType.StartsWith("BILLING.SUBSCRIPTION.", StringComparison.Ordinal))
      {
        var fields = await SubscriptionFieldsFromResourceAsync(resource);
        return new PaymentWebhook(MapPayPalEventType(evType), PaymentVendorSupport.ToElement(fields));
      }

      if (evType.StartsWith("PAYMENT.SALE.", StringComparison.Ordinal))
      {
        var mapped = MapPayPalEventType(evType);
        var agreementId = PaymentVendorSupport.GetString(resource, "billing_agreement_id");
        if (string.IsNullOrEmpty(agreementId)) return new PaymentWebhook(mapped);
        try
        {
          var sub = await GetSubscriptionAsync(agreementId);
          var fields = await SubscriptionFieldsFromResourceAsync(sub);
          return new PaymentWebhook(mapped, PaymentVendorSupport.ToElement(fields));
        }
        catch (Exception)
        {
          return new PaymentWebhook(mapped);
        }
      }

      return new PaymentWebhook(evType);
    }
    catch (Exception)
    {
      logger?.Write(Severity.Error, "PayPal handleWebhookEvent error");
      return null;
    }
  }

  public async Task<SubscriptionUpdateResult> UpdateSubscription(string userId, string newProductId, string? previousProductId = null, int quantity = 1)
  {
    _ = previousProductId;
    try
    {
      var existing = await PaymentVendorSupport.LookupPaymentDataAsync(userId, "paypal", records, bonds, recordLookup);
      var subscriptionId = PaymentVendorSupport.GetString(existing, "subscriptionId");
      if (!string.IsNullOrEmpty(subscriptionId))
      {
        var (subscription, approveUrl) = await ReviseSubscriptionAsync(subscriptionId, newProductId);
        if (!string.IsNullOrEmpty(approveUrl))
          return new SubscriptionUpdateResult(false, approveUrl);

        var nextBillingStr = PaymentVendorSupport.GetString(subscription["billing_info"] as JsonObject, "next_billing_time");
        string? expiresAt = PaymentVendorSupport.TryParseIsoMs(nextBillingStr, out var nextMs)
          ? PaymentVendorSupport.ToIsoExpires(nextMs)
          : null;
        return new SubscriptionUpdateResult(
          true,
          Subscription: new SubscriptionState(expiresAt, PaymentVendorSupport.GetString(subscription, "status") == "ACTIVE"));
      }

      var redirects = payments.ResolveCheckoutRedirectUrls("paypal");
      var timeWindow = clock.GetUtcNow().ToUnixTimeMilliseconds() / (5 * 60 * 1000);
      var idempotencyKey = Convert.ToHexStringLower(SHA256.HashData(
        Encoding.UTF8.GetBytes($"checkout:{userId}:{newProductId}:{quantity}:{timeWindow}")))[..36];

      var (id, url) = await CreateSubscriptionAsync(newProductId, redirects.SuccessUrl, redirects.CancelUrl, userId, quantity, idempotencyKey);
      if (!string.IsNullOrEmpty(id) && !string.IsNullOrEmpty(url))
        return new SubscriptionUpdateResult(false, url);
      return new SubscriptionUpdateResult(false);
    }
    catch (PaymentException ex) when (Payments.IsConfigNotConfiguredError(ex))
    {
      throw;
    }
    catch (Exception)
    {
      logger?.Write(Severity.Error, "PayPal updateSubscription error");
      return new SubscriptionUpdateResult(false);
    }
  }

  public async Task<bool> CancelSubscription(string userId)
  {
    try
    {
      var existing = await PaymentVendorSupport.LookupPaymentDataAsync(userId, "paypal", records, bonds, recordLookup);
      var subscriptionId = PaymentVendorSupport.GetString(existing, "subscriptionId");
      if (string.IsNullOrEmpty(subscriptionId)) return false;
      return await CancelSubscriptionByIdAsync(subscriptionId);
    }
    catch (PaymentException ex) when (Payments.IsConfigNotConfiguredError(ex))
    {
      throw;
    }
    catch (Exception)
    {
      logger?.Write(Severity.Error, "PayPal cancelSubscription error");
      return false;
    }
  }
}

public sealed class RevenueCatApiException(string message, int status, string? code = null) : Exception(message)
{
  public int Status => status;
  public string? Code => code;
}

public sealed record RevenueCatSubscriptionMatch(string ProductId, string? EntitlementId, JsonObject Subscription);

public sealed class RevenueCatPayments : IReceiptPayments, IWebhookPayments
{
  public const string DefaultBaseUrl = "https://api.revenuecat.com/v1";
  public const string SignatureHeader = "x-revenuecat-webhook-signature";
  public const int DefaultSignatureToleranceSeconds = 300;

  private static readonly Dictionary<string, string> EventTypeMap = new(StringComparer.Ordinal)
  {
    ["INITIAL_PURCHASE"] = "created",
    ["NON_RENEWING_PURCHASE"] = "created",
    ["RENEWAL"] = "renewed",
    ["UNCANCELLATION"] = "renewed",
    ["PRODUCT_CHANGE"] = "renewed",
    ["SUBSCRIPTION_EXTENDED"] = "renewed",
    ["REFUND_REVERSED"] = "renewed",
    ["TEMPORARY_ENTITLEMENT_GRANT"] = "renewed",
    ["EXPIRATION"] = "expired",
    ["SUBSCRIPTION_PAUSED"] = "paused",
    ["BILLING_ISSUE"] = "billing_issue",
  };

  private static readonly HashSet<string> NonEntitlementEventTypes = new(StringComparer.Ordinal)
  {
    "TRANSFER",
    "INVOICE_ISSUANCE",
    "SUBSCRIBER_ALIAS",
    "EXPERIMENT_ENROLLMENT",
    "VIRTUAL_CURRENCY_TRANSACTION",
  };

  private static readonly HashSet<string> NonRenewingEventTypes = new(StringComparer.Ordinal)
  {
    "NON_RENEWING_PURCHASE",
    "CANCELLATION",
    "EXPIRATION",
    "SUBSCRIPTION_PAUSED",
    "BILLING_ISSUE",
    "TEMPORARY_ENTITLEMENT_GRANT",
  };

  private readonly HttpClient http;
  private readonly IConfiguration? config;
  private readonly string? secretApiKeyOverride;
  private readonly string? baseUrlOverride;
  private readonly bool? allowSandboxOverride;
  private readonly string? webhookAuthOverride;
  private readonly string? webhookSigningSecretOverride;
  private readonly int? webhookToleranceOverride;
  private readonly TimeProvider clock;
  private readonly Secrets? secrets;
  private readonly ILogSink? logger;

  public RevenueCatPayments(
    HttpClient http,
    IConfiguration? config = null,
    string? secretApiKey = null,
    string? baseUrl = null,
    bool? allowSandbox = null,
    string? webhookAuthorization = null,
    string? webhookSigningSecret = null,
    int? webhookToleranceSeconds = null,
    TimeProvider? clock = null,
    Secrets? secrets = null,
    ILogSink? logger = null)
  {
    this.http = http;
    this.config = config;
    secretApiKeyOverride = secretApiKey;
    baseUrlOverride = baseUrl;
    allowSandboxOverride = allowSandbox;
    webhookAuthOverride = webhookAuthorization;
    webhookSigningSecretOverride = webhookSigningSecret;
    webhookToleranceOverride = webhookToleranceSeconds;
    this.clock = clock ?? TimeProvider.System;
    this.secrets = secrets;
    this.logger = logger;
  }

  public string ProviderName => "revenuecat";
  public string VerifyFlow => "receipt";
  public string NotificationFlow => "webhook";

  public string GetBaseUrl() =>
    (baseUrlOverride ?? (string.IsNullOrEmpty(config?["REVENUECAT_BASE_URL"]) ? DefaultBaseUrl : config!["REVENUECAT_BASE_URL"]!)).TrimEnd('/');

  public bool SandboxPurchasesAllowed() =>
    allowSandboxOverride ?? string.Equals(config?["REVENUECAT_ALLOW_SANDBOX"], "true", StringComparison.Ordinal);

  public void AssertPurchaseEnvironmentAllowed(bool? isSandbox)
  {
    if (isSandbox != true) return;
    if (SandboxPurchasesAllowed()) return;
    logger?.Write(Severity.Warn, "Rejecting RevenueCat sandbox purchase (REVENUECAT_ALLOW_SANDBOX is not enabled)");
    throw new InvalidOperationException("Sandbox purchases are not accepted.");
  }

  public async Task<JsonObject> GetSubscriberAsync(string appUserId, CancellationToken cancel = default)
  {
    var apiKey = secretApiKeyOverride ?? config?["REVENUECAT_SECRET_API_KEY"];
    if (string.IsNullOrEmpty(apiKey))
      throw PaymentVendorSupport.ConfigNotConfigured("@molecule/api-payments-revenuecat", "REVENUECAT_SECRET_API_KEY", "payments", secrets);

    var url = $"{GetBaseUrl()}/subscribers/{Uri.EscapeDataString(appUserId)}";
    using var req = new HttpRequestMessage(HttpMethod.Get, url);
    req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", apiKey);
    req.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));

    using var res = await http.SendAsync(req, cancel);
    var text = await res.Content.ReadAsStringAsync(cancel);
    JsonObject? body = null;
    try { body = JsonNode.Parse(text) as JsonObject; }
    catch (JsonException) { }

    if (!res.IsSuccessStatusCode)
    {
      var msg = PaymentVendorSupport.GetString(body, "message") ?? $"RevenueCat responded with {(int)res.StatusCode}.";
      var codeNode = body?["code"];
      var code = codeNode == null ? null : codeNode.ToString();
      throw new RevenueCatApiException(msg, (int)res.StatusCode, code);
    }

    if (body?["subscriber"] is not JsonObject)
      throw new RevenueCatApiException("RevenueCat response contained no subscriber object.", (int)res.StatusCode);

    return body;
  }

  public static long? GetEffectiveExpiry(JsonObject subscription)
  {
    var hasExp = PaymentVendorSupport.TryParseIsoMs(PaymentVendorSupport.GetString(subscription, "expires_date"), out var expires);
    var hasGrace = PaymentVendorSupport.TryParseIsoMs(PaymentVendorSupport.GetString(subscription, "grace_period_expires_date"), out var grace);
    if (!hasExp && !hasGrace) return null;
    if (!hasExp) return grace;
    if (!hasGrace) return expires;
    return Math.Max(expires, grace);
  }

  public static string? GetStoreTransactionId(JsonObject subscription)
  {
    var node = subscription["store_transaction_id"];
    if (node == null || node.GetValueKind() == JsonValueKind.Null) return null;
    var s = node.GetValueKind() == JsonValueKind.String ? node.GetValue<string>() : node.ToString();
    return string.IsNullOrEmpty(s) ? null : s;
  }

  public static RevenueCatSubscriptionMatch? FindSubscription(JsonObject subscriber, string identifier)
  {
    var entitlements = subscriber["entitlements"] as JsonObject;
    var subscriptions = subscriber["subscriptions"] as JsonObject;

    if (entitlements?[identifier] is JsonObject entitlement)
    {
      var prodId = PaymentVendorSupport.GetString(entitlement, "product_identifier");
      if (!string.IsNullOrEmpty(prodId) && subscriptions?[prodId] is JsonObject entSub)
        return new RevenueCatSubscriptionMatch(prodId, identifier, entSub);
      return null;
    }

    if (subscriptions?[identifier] is not JsonObject directSub) return null;
    string? matchedEnt = null;
    if (entitlements != null)
    {
      foreach (var pair in entitlements)
      {
        if (pair.Value is JsonObject e && PaymentVendorSupport.GetString(e, "product_identifier") == identifier)
        {
          matchedEnt = pair.Key;
          break;
        }
      }
    }
    return new RevenueCatSubscriptionMatch(identifier, matchedEnt, directSub);
  }

  public static RevenueCatSubscriptionMatch? GetLatestSubscription(JsonObject subscriber)
  {
    if (subscriber["subscriptions"] is not JsonObject subscriptions) return null;
    RevenueCatSubscriptionMatch? latest = null;
    long latestExpiry = long.MinValue;
    foreach (var pair in subscriptions)
    {
      if (pair.Value is not JsonObject sub) continue;
      var expiry = GetEffectiveExpiry(sub);
      if (!expiry.HasValue) continue;
      if (latest == null || expiry.Value > latestExpiry)
      {
        latest = FindSubscription(subscriber, pair.Key) ?? new RevenueCatSubscriptionMatch(pair.Key, null, sub);
        latestExpiry = expiry.Value;
      }
    }
    return latest;
  }

  public static bool IsSubscriptionActive(JsonObject? subscription, TimeProvider? clock = null)
  {
    if (subscription == null) return false;
    if (PaymentVendorSupport.IsTruthy(subscription["refunded_at"])) return false;
    var expiry = GetEffectiveExpiry(subscription);
    if (!expiry.HasValue) return false;
    return expiry.Value > (clock ?? TimeProvider.System).GetUtcNow().ToUnixTimeMilliseconds();
  }

  public static bool WillSubscriptionRenew(JsonObject subscription) =>
    !PaymentVendorSupport.IsTruthy(subscription["unsubscribe_detected_at"]) &&
    !PaymentVendorSupport.IsTruthy(subscription["refunded_at"]);

  public static string NormalizeSubscriptionStatus(JsonObject subscription, TimeProvider? clock = null)
  {
    if (PaymentVendorSupport.IsTruthy(subscription["refunded_at"])) return "canceled";
    if (!IsSubscriptionActive(subscription, clock)) return "expired";
    if (PaymentVendorSupport.IsTruthy(subscription["auto_resume_date"])) return "paused";
    if (PaymentVendorSupport.IsTruthy(subscription["billing_issues_detected_at"])) return "past_due";
    if (string.Equals(PaymentVendorSupport.GetString(subscription, "period_type"), "trial", StringComparison.OrdinalIgnoreCase))
      return "trialing";
    return "active";
  }

  public static JsonObject NormalizeSubscription(string productId, JsonObject subscription, TimeProvider? clock = null)
  {
    var status = NormalizeSubscriptionStatus(subscription, clock);
    var result = new JsonObject
    {
      ["provider"] = "revenuecat",
      ["subscriptionId"] = GetStoreTransactionId(subscription) ?? productId,
      ["productId"] = productId,
      ["status"] = status,
      ["isActive"] = status is "active" or "trialing",
      ["willRenew"] = WillSubscriptionRenew(subscription),
      ["rawData"] = subscription.DeepClone(),
    };
    if (PaymentVendorSupport.TryParseIsoMs(PaymentVendorSupport.GetString(subscription, "purchase_date"), out var startMs))
      result["currentPeriodStart"] = startMs;
    if (GetEffectiveExpiry(subscription) is { } endMs)
      result["currentPeriodEnd"] = endMs;
    if (PaymentVendorSupport.TryParseIsoMs(PaymentVendorSupport.GetString(subscription, "refunded_at"), out var refMs))
      result["canceledAt"] = refMs;
    else if (PaymentVendorSupport.TryParseIsoMs(PaymentVendorSupport.GetString(subscription, "unsubscribe_detected_at"), out var unsubMs))
      result["canceledAt"] = unsubMs;
    return result;
  }

  public static (string Timestamp, string Signature)? ParseSignatureHeader(string header)
  {
    string? ts = null;
    string? sig = null;
    foreach (var segment in header.Split(','))
    {
      var idx = segment.IndexOf('=');
      if (idx <= 0) continue;
      var k = segment[..idx].Trim();
      var v = segment[(idx + 1)..].Trim();
      if (k == "t") ts = v;
      else if (k == "v1") sig = v;
    }
    return !string.IsNullOrEmpty(ts) && !string.IsNullOrEmpty(sig) ? (ts, sig) : null;
  }

  public static bool VerifyWebhookSignature(string rawBody, string header, string secret, int toleranceSeconds = DefaultSignatureToleranceSeconds, long? nowMs = null)
  {
    var parsed = ParseSignatureHeader(header);
    if (parsed == null) return false;
    if (!double.TryParse(parsed.Value.Timestamp, NumberStyles.Float, CultureInfo.InvariantCulture, out var tsSec) || !double.IsFinite(tsSec))
      return false;

    var expected = Convert.ToHexStringLower(HMACSHA256.HashData(
      Encoding.UTF8.GetBytes(secret),
      Encoding.UTF8.GetBytes($"{parsed.Value.Timestamp}.{rawBody}")));
    if (!PaymentVendorSupport.ConstantTimeEquals(expected, parsed.Value.Signature)) return false;

    var now = nowMs ?? DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
    return Math.Abs(now / 1000.0 - tsSec) <= toleranceSeconds;
  }

  public static bool VerifyWebhookAuthorization(string? header, string expected) =>
    !string.IsNullOrEmpty(header) && PaymentVendorSupport.ConstantTimeEquals(header, expected);

  public static string MapEventType(JsonObject ev)
  {
    var type = PaymentVendorSupport.GetString(ev, "type") ?? "";
    if (type == "CANCELLATION")
      return PaymentVendorSupport.GetString(ev, "cancel_reason") == "CUSTOMER_SUPPORT" ? "refund" : "unsubscribed";
    return EventTypeMap.TryGetValue(type, out var mapped) ? mapped : type.ToLowerInvariant();
  }

  public static string MapEventStatus(JsonObject ev, long? nowMs = null)
  {
    var type = PaymentVendorSupport.GetString(ev, "type") ?? "";
    if (type == "CANCELLATION" && PaymentVendorSupport.GetString(ev, "cancel_reason") == "CUSTOMER_SUPPORT") return "canceled";
    if (type == "EXPIRATION") return "expired";
    if (type == "SUBSCRIPTION_PAUSED") return "paused";
    if (type == "BILLING_ISSUE") return "past_due";

    var now = nowMs ?? DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
    if (PaymentVendorSupport.TryGetLong(ev["expiration_at_ms"], out var expMs) && expMs <= now) return "expired";
    return string.Equals(PaymentVendorSupport.GetString(ev, "period_type"), "TRIAL", StringComparison.OrdinalIgnoreCase)
      ? "trialing"
      : "active";
  }

  public bool AuthenticateWebhook(string rawBody, IReadOnlyDictionary<string, string>? headers, long? nowMs = null)
  {
    var expectedAuth = webhookAuthOverride ?? config?["REVENUECAT_WEBHOOK_AUTHORIZATION"];
    var signingSecret = webhookSigningSecretOverride ?? config?["REVENUECAT_WEBHOOK_SIGNING_SECRET"];

    if (string.IsNullOrEmpty(expectedAuth) && string.IsNullOrEmpty(signingSecret))
      throw PaymentVendorSupport.ConfigNotConfigured("@molecule/api-payments-revenuecat", "REVENUECAT_WEBHOOK_SIGNING_SECRET", "RevenueCat webhook authentication", secrets);

    if (!string.IsNullOrEmpty(expectedAuth))
    {
      var header = PaymentVendorSupport.ReadHeader(headers, "authorization");
      if (!VerifyWebhookAuthorization(header, expectedAuth)) return false;
    }

    if (!string.IsNullOrEmpty(signingSecret))
    {
      var header = PaymentVendorSupport.ReadHeader(headers, SignatureHeader);
      if (string.IsNullOrEmpty(header)) return false;
      var tolerance = webhookToleranceOverride ?? (
        int.TryParse(config?["REVENUECAT_WEBHOOK_TOLERANCE_SECONDS"]?.Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsed) && parsed > 0
          ? parsed
          : DefaultSignatureToleranceSeconds);
      if (!VerifyWebhookSignature(rawBody, header, signingSecret, tolerance, nowMs ?? clock.GetUtcNow().ToUnixTimeMilliseconds()))
        return false;
    }

    return true;
  }

  public PaymentWebhook? ParseWebhookEvent(JsonObject? body, long? nowMs = null)
  {
    if (body?["event"] is not JsonObject ev) return null;
    var rawType = PaymentVendorSupport.GetString(ev, "type");
    if (string.IsNullOrEmpty(rawType)) return null;
    if (rawType == "TEST") return new PaymentWebhook("test");

    try
    {
      AssertPurchaseEnvironmentAllowed(string.Equals(PaymentVendorSupport.GetString(ev, "environment"), "SANDBOX", StringComparison.OrdinalIgnoreCase));
    }
    catch (Exception)
    {
      return null;
    }

    var type = MapEventType(ev);
    if (NonEntitlementEventTypes.Contains(rawType)) return new PaymentWebhook(type);

    var now = nowMs ?? clock.GetUtcNow().ToUnixTimeMilliseconds();
    var status = MapEventStatus(ev, now);
    var sub = new JsonObject
    {
      ["autoRenews"] = !NonRenewingEventTypes.Contains(rawType),
      ["status"] = status,
      ["isActive"] = status is "active" or "trialing",
    };
    var customerId = PaymentVendorSupport.GetString(ev, "original_app_user_id")
      ?? PaymentVendorSupport.GetString(ev, "app_user_id");
    if (!string.IsNullOrEmpty(customerId)) sub["customerId"] = customerId;
    if (PaymentVendorSupport.GetString(ev, "product_id") is { Length: > 0 } productId) sub["productId"] = productId;
    if ((ev["entitlement_ids"] as JsonArray)?.FirstOrDefault()?.GetValueKind() == JsonValueKind.String)
      sub["priceId"] = ev["entitlement_ids"]![0]!.GetValue<string>();
    if (PaymentVendorSupport.TryGetLong(ev["expiration_at_ms"], out var expMs) && PaymentVendorSupport.ToIsoExpires(expMs) is { } expIso)
      sub["expiresAt"] = expIso;

    return new PaymentWebhook(type, PaymentVendorSupport.ToElement(sub));
  }

  public async Task<VerifiedSubscription?> VerifyReceipt(string receipt, string productId)
  {
    try
    {
      var response = await GetSubscriberAsync(receipt);
      var subscriber = response["subscriber"]!.AsObject();
      var match = FindSubscription(subscriber, productId);
      if (match == null) return null;

      var isSandbox = match.Subscription["is_sandbox"]?.GetValueKind() == JsonValueKind.True;
      AssertPurchaseEnvironmentAllowed(isSandbox);
      if (!IsSubscriptionActive(match.Subscription, clock)) return null;

      var expiry = GetEffectiveExpiry(match.Subscription);
      var data = new JsonObject
      {
        ["customerId"] = PaymentVendorSupport.GetString(subscriber, "original_app_user_id") ?? receipt,
        ["appUserId"] = receipt,
        ["subscription"] = match.Subscription.DeepClone(),
      };
      if (match.EntitlementId != null) data["entitlementId"] = match.EntitlementId;

      return new VerifiedSubscription(
        match.ProductId,
        match.EntitlementId,
        GetStoreTransactionId(match.Subscription),
        expiry.HasValue ? PaymentVendorSupport.ToIsoExpires(expiry.Value) : null,
        WillSubscriptionRenew(match.Subscription),
        data);
    }
    catch (PaymentException ex) when (Payments.IsConfigNotConfiguredError(ex))
    {
      throw;
    }
    catch (Exception)
    {
      logger?.Write(Severity.Error, "RevenueCat verifyReceipt error");
      return null;
    }
  }

  public async Task<PaymentWebhook?> HandleWebhookEvent(HttpRequest request)
  {
    var (rawBody, headers) = await PaymentVendorSupport.ReadRequestAsync(request);
    return HandleWebhookEvent(rawBody, headers);
  }

  public PaymentWebhook? HandleWebhookEvent(string? rawBody, IReadOnlyDictionary<string, string>? headers, long? nowMs = null)
  {
    try
    {
      if (rawBody == null) return null;
      if (!AuthenticateWebhook(rawBody, headers, nowMs)) return null;
      var body = JsonNode.Parse(rawBody) as JsonObject;
      return ParseWebhookEvent(body, nowMs);
    }
    catch (Exception)
    {
      logger?.Write(Severity.Error, "RevenueCat handleWebhookEvent error");
      return null;
    }
  }
}

public sealed class StripeApiException(int status, string message, string? type = null, string? code = null, string? declineCode = null, JsonObject? paymentIntent = null)
  : Exception(message)
{
  public int Status => status;
  public string? ErrorType => type;
  public string? Code => code;
  public string? DeclineCode => declineCode;
  public JsonObject? PaymentIntent => paymentIntent;
}

public sealed class StripePayments : ISubscriptionPayments, IBillingPortal, IPaymentMethods, IWebhookPayments
{
  public const string DefaultApiBaseUrl = "https://api.stripe.com";

  private readonly HttpClient http;
  private readonly IConfiguration? config;
  private readonly Payments payments;
  private readonly IPaymentRecords? records;
  private readonly Bonds? bonds;
  private readonly string? secretKeyOverride;
  private readonly string? webhookSecretOverride;
  private readonly string? connectWebhookSecretOverride;
  private readonly string apiBaseUrl;
  private readonly TimeProvider clock;
  private readonly Secrets? secrets;
  private readonly ILogSink? logger;
  private readonly Func<string, string, Task<JsonObject?>>? recordLookup;

  public StripePayments(
    HttpClient http,
    IConfiguration? config = null,
    Payments? payments = null,
    IPaymentRecords? records = null,
    Bonds? bonds = null,
    string? secretKey = null,
    string? webhookSecret = null,
    string? connectWebhookSecret = null,
    string? apiBaseUrl = null,
    TimeProvider? clock = null,
    Secrets? secrets = null,
    ILogSink? logger = null,
    Func<string, string, Task<JsonObject?>>? recordLookup = null)
  {
    this.http = http;
    this.config = config;
    this.payments = payments ?? new Payments(config ?? new ConfigurationBuilder().Build());
    this.records = records;
    this.bonds = bonds;
    secretKeyOverride = secretKey;
    webhookSecretOverride = webhookSecret;
    connectWebhookSecretOverride = connectWebhookSecret;
    this.apiBaseUrl = (apiBaseUrl ?? DefaultApiBaseUrl).TrimEnd('/');
    this.clock = clock ?? TimeProvider.System;
    this.secrets = secrets;
    this.logger = logger;
    this.recordLookup = recordLookup;
  }

  public string ProviderName => "stripe";
  public string VerifyFlow => "subscription";
  public string NotificationFlow => "webhook";

  private string RequireSecretKey()
  {
    var key = secretKeyOverride ?? config?["STRIPE_SECRET_KEY"];
    if (string.IsNullOrEmpty(key))
      throw PaymentVendorSupport.ConfigNotConfigured("@molecule/api-payments-stripe", "STRIPE_SECRET_KEY", "payments", secrets);
    return key;
  }

  private async Task<JsonObject> StripeRequestAsync(
    HttpMethod method,
    string path,
    List<KeyValuePair<string, string>>? form = null,
    string? idempotencyKey = null,
    string? stripeAccount = null,
    CancellationToken cancel = default)
  {
    var key = RequireSecretKey();
    using var req = new HttpRequestMessage(method, $"{apiBaseUrl}{path}");
    req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", key);
    if (!string.IsNullOrEmpty(idempotencyKey)) req.Headers.TryAddWithoutValidation("Idempotency-Key", idempotencyKey);
    if (!string.IsNullOrEmpty(stripeAccount)) req.Headers.TryAddWithoutValidation("Stripe-Account", stripeAccount);
    if (form != null) req.Content = new FormUrlEncodedContent(form);

    using var res = await http.SendAsync(req, cancel);
    var text = await res.Content.ReadAsStringAsync(cancel);
    JsonObject? parsed = null;
    try { parsed = JsonNode.Parse(text) as JsonObject; }
    catch (JsonException) { }

    if (!res.IsSuccessStatusCode)
    {
      var err = parsed?["error"] as JsonObject;
      var message = PaymentVendorSupport.GetString(err, "message") ?? $"Stripe request failed ({(int)res.StatusCode})";
      throw new StripeApiException(
        (int)res.StatusCode,
        message,
        PaymentVendorSupport.GetString(err, "type"),
        PaymentVendorSupport.GetString(err, "code"),
        PaymentVendorSupport.GetString(err, "decline_code"),
        err?["payment_intent"] as JsonObject);
    }

    return parsed ?? new JsonObject();
  }

  private static void AddMetadata(List<KeyValuePair<string, string>> form, string prefix, IReadOnlyDictionary<string, string>? metadata)
  {
    if (metadata == null) return;
    foreach (var pair in metadata)
      form.Add(new($"{prefix}[{pair.Key}]", pair.Value));
  }

  private static JsonObject ToSubscriptionResult(JsonObject sub)
  {
    var rawItems = (sub["items"] as JsonObject)?["data"] as JsonArray ?? new JsonArray();
    var first = rawItems.FirstOrDefault() as JsonObject;
    var itemsOut = new JsonArray();
    foreach (var node in rawItems)
    {
      if (node is not JsonObject item) continue;
      var itemObj = new JsonObject { ["id"] = PaymentVendorSupport.GetString(item, "id") ?? "" };
      if (PaymentVendorSupport.TryGetLong(item["quantity"], out var qty)) itemObj["quantity"] = qty;
      if (item["price"] is JsonObject price)
      {
        var priceObj = new JsonObject();
        if (PaymentVendorSupport.GetString(price, "id") is { } pid) priceObj["id"] = pid;
        if (PaymentVendorSupport.GetString(price, "product") is { } prod) priceObj["product"] = prod;
        itemObj["price"] = priceObj;
      }
      itemsOut.Add(itemObj);
    }

    var customer = sub["customer"]?.GetValueKind() == JsonValueKind.String
      ? sub["customer"]!.GetValue<string>()
      : PaymentVendorSupport.GetString(sub["customer"] as JsonObject, "id");

    var result = new JsonObject
    {
      ["id"] = PaymentVendorSupport.GetString(sub, "id") ?? "",
      ["status"] = PaymentVendorSupport.GetString(sub, "status") ?? "",
      ["items"] = new JsonObject { ["data"] = itemsOut },
      ["current_period_start"] = PaymentVendorSupport.TryGetLong(first?["current_period_start"], out var ps) ? ps : 0L,
      ["current_period_end"] = PaymentVendorSupport.TryGetLong(first?["current_period_end"], out var pe) ? pe : 0L,
      ["cancel_at_period_end"] = sub["cancel_at_period_end"]?.GetValueKind() == JsonValueKind.True,
      ["canceled_at"] = PaymentVendorSupport.TryGetLong(sub["canceled_at"], out var ca) ? ca : (JsonNode?)null,
    };
    if (!string.IsNullOrEmpty(customer)) result["customer"] = customer;
    return result;
  }

  public static string NormalizeSubscriptionStatus(string? rawStatus) => CaptureWebhook.NormalizeCaptureStatus(rawStatus);

  public static string MapStripeEventType(string eventType) => CaptureWebhook.MapCaptureEventType(eventType);

  public static JsonObject NormalizeSubscription(JsonObject subscription)
  {
    var status = PaymentVendorSupport.GetString(subscription, "status");
    var firstItem = ((subscription["items"] as JsonObject)?["data"] as JsonArray)?.FirstOrDefault() as JsonObject;
    var productId = PaymentVendorSupport.GetString(firstItem?["price"] as JsonObject, "product") ?? "";
    var start = PaymentVendorSupport.TryGetLong(subscription["current_period_start"], out var s) ? s : 0L;
    var end = PaymentVendorSupport.TryGetLong(subscription["current_period_end"], out var e) ? e : 0L;
    var result = new JsonObject
    {
      ["provider"] = "stripe",
      ["subscriptionId"] = PaymentVendorSupport.GetString(subscription, "id") ?? "",
      ["productId"] = productId,
      ["status"] = NormalizeSubscriptionStatus(status),
      ["isActive"] = status is "active" or "trialing",
      ["currentPeriodStart"] = start * 1000L,
      ["currentPeriodEnd"] = end * 1000L,
      ["willRenew"] = subscription["cancel_at_period_end"]?.GetValueKind() != JsonValueKind.True,
      ["rawData"] = subscription.DeepClone(),
    };
    if (PaymentVendorSupport.TryGetLong(subscription["canceled_at"], out var canceledAt) && canceledAt != 0)
      result["canceledAt"] = canceledAt * 1000L;
    return result;
  }

  public async Task<(string Id, string? Url)> CreateCheckoutSessionAsync(
    string priceId,
    string successUrl,
    string cancelUrl,
    int quantity = 1,
    string? customerId = null,
    string? clientReferenceId = null,
    IReadOnlyDictionary<string, string>? metadata = null,
    string? idempotencyKey = null,
    CancellationToken cancel = default)
  {
    var form = new List<KeyValuePair<string, string>>
    {
      new("mode", "subscription"),
      new("payment_method_types[0]", "card"),
      new("line_items[0][price]", priceId),
      new("line_items[0][quantity]", Math.Max(1, quantity).ToString(CultureInfo.InvariantCulture)),
      new("success_url", successUrl),
      new("cancel_url", cancelUrl),
    };
    if (!string.IsNullOrEmpty(customerId)) form.Add(new("customer", customerId));
    if (!string.IsNullOrEmpty(clientReferenceId)) form.Add(new("client_reference_id", clientReferenceId));
    AddMetadata(form, "metadata", metadata);
    AddMetadata(form, "subscription_data[metadata]", metadata);

    var session = await StripeRequestAsync(HttpMethod.Post, "/v1/checkout/sessions", form, idempotencyKey, cancel: cancel);
    return (PaymentVendorSupport.GetString(session, "id") ?? "", PaymentVendorSupport.GetString(session, "url"));
  }

  public async Task<PortalSession?> CreateBillingPortalSessionAsync(string customerId, string? returnUrl = null, CancellationToken cancel = default)
  {
    try
    {
      var resolvedReturn = returnUrl ?? config?["APP_ORIGIN"] ?? config?["ORIGIN"];
      var form = new List<KeyValuePair<string, string>> { new("customer", customerId) };
      if (!string.IsNullOrEmpty(resolvedReturn)) form.Add(new("return_url", resolvedReturn));
      var session = await StripeRequestAsync(HttpMethod.Post, "/v1/billing_portal/sessions", form, cancel: cancel);
      return new PortalSession(
        PaymentVendorSupport.GetString(session, "id") ?? "",
        PaymentVendorSupport.GetString(session, "url") ?? "");
    }
    catch (PaymentException ex) when (Payments.IsConfigNotConfiguredError(ex))
    {
      throw;
    }
    catch (Exception)
    {
      logger?.Write(Severity.Error, "Error creating Stripe billing portal session");
      return null;
    }
  }

  public async Task<(string Id, string? Url, string? SubscriptionId)> GetCheckoutSessionAsync(string sessionId, CancellationToken cancel = default)
  {
    var session = await StripeRequestAsync(HttpMethod.Get, $"/v1/checkout/sessions/{Uri.EscapeDataString(sessionId)}", cancel: cancel);
    var sub = session["subscription"]?.GetValueKind() == JsonValueKind.String
      ? session["subscription"]!.GetValue<string>()
      : PaymentVendorSupport.GetString(session["subscription"] as JsonObject, "id");
    return (PaymentVendorSupport.GetString(session, "id") ?? "", PaymentVendorSupport.GetString(session, "url"), sub);
  }

  public async Task<JsonObject> GetSubscriptionAsync(string subscriptionId, CancellationToken cancel = default)
  {
    var sub = await StripeRequestAsync(HttpMethod.Get, $"/v1/subscriptions/{Uri.EscapeDataString(subscriptionId)}?expand[]=items.data", cancel: cancel);
    return ToSubscriptionResult(sub);
  }

  public async Task<JsonObject> CancelSubscriptionByIdAsync(string subscriptionId, CancellationToken cancel = default)
  {
    var sub = await StripeRequestAsync(HttpMethod.Delete, $"/v1/subscriptions/{Uri.EscapeDataString(subscriptionId)}", cancel: cancel);
    return ToSubscriptionResult(sub);
  }

  public async Task<JsonObject> UpdateSubscriptionByIdAsync(
    string subscriptionId,
    string? itemId = null,
    string? priceId = null,
    int? quantity = null,
    bool? cancelAtPeriodEnd = null,
    string? prorationBehavior = null,
    string? paymentBehavior = null,
    CancellationToken cancel = default)
  {
    var form = new List<KeyValuePair<string, string>>();
    if (!string.IsNullOrEmpty(itemId) && !string.IsNullOrEmpty(priceId))
    {
      form.Add(new("items[0][id]", itemId));
      form.Add(new("items[0][price]", priceId));
      if (quantity.HasValue) form.Add(new("items[0][quantity]", Math.Max(1, quantity.Value).ToString(CultureInfo.InvariantCulture)));
    }
    if (cancelAtPeriodEnd.HasValue) form.Add(new("cancel_at_period_end", cancelAtPeriodEnd.Value ? "true" : "false"));
    if (!string.IsNullOrEmpty(prorationBehavior)) form.Add(new("proration_behavior", prorationBehavior));
    if (!string.IsNullOrEmpty(paymentBehavior)) form.Add(new("payment_behavior", paymentBehavior));

    var sub = await StripeRequestAsync(HttpMethod.Post, $"/v1/subscriptions/{Uri.EscapeDataString(subscriptionId)}", form, cancel: cancel);
    return ToSubscriptionResult(sub);
  }

  public (string Type, JsonObject DataObject) VerifyWebhookSignature(string payload, string signature, string? secretOverride = null, int toleranceSeconds = CaptureWebhook.DefaultToleranceSeconds)
  {
    var secret = !string.IsNullOrEmpty(secretOverride) ? secretOverride : (webhookSecretOverride ?? config?["STRIPE_WEBHOOK_SECRET"]);
    if (string.IsNullOrEmpty(secret))
      throw PaymentVendorSupport.ConfigNotConfigured("@molecule/api-payments-stripe", "STRIPE_WEBHOOK_SECRET", "payment webhook verification", secrets);
    if (!CaptureWebhook.Verify(payload, signature, secret, clock.GetUtcNow().ToUnixTimeSeconds(), toleranceSeconds))
      throw new InvalidOperationException("No signatures found matching the expected signature for payload");
    var ev = JsonNode.Parse(payload)?.AsObject() ?? throw new InvalidOperationException("Invalid Stripe webhook JSON payload.");
    var evType = PaymentVendorSupport.GetString(ev, "type") ?? "";
    var dataObj = (ev["data"] as JsonObject)?["object"] as JsonObject ?? new JsonObject();
    return (evType, dataObj);
  }

  public async Task<SetupIntentResult> CreateSetupIntent(string? customerId = null, IReadOnlyDictionary<string, string>? metadata = null, string? idempotencyKey = null)
  {
    var resolvedCustomer = customerId;
    if (string.IsNullOrEmpty(resolvedCustomer))
    {
      var custForm = new List<KeyValuePair<string, string>>();
      AddMetadata(custForm, "metadata", metadata);
      var cust = await StripeRequestAsync(HttpMethod.Post, "/v1/customers", custForm, !string.IsNullOrEmpty(idempotencyKey) ? $"{idempotencyKey}:customer" : null);
      resolvedCustomer = PaymentVendorSupport.GetString(cust, "id") ?? "";
    }

    var form = new List<KeyValuePair<string, string>>
    {
      new("customer", resolvedCustomer),
      new("payment_method_types[0]", "card"),
      new("usage", "off_session"),
    };
    AddMetadata(form, "metadata", metadata);

    var intent = await StripeRequestAsync(HttpMethod.Post, "/v1/setup_intents", form, idempotencyKey);
    var clientSecret = PaymentVendorSupport.GetString(intent, "client_secret");
    if (string.IsNullOrEmpty(clientSecret))
      throw new InvalidOperationException("Stripe SetupIntent missing client_secret");
    return new SetupIntentResult(PaymentVendorSupport.GetString(intent, "id") ?? "", clientSecret, resolvedCustomer);
  }

  public async Task<PaymentMethod?> GetPaymentMethod(string providerPaymentMethodId)
  {
    try
    {
      var pm = await StripeRequestAsync(HttpMethod.Get, $"/v1/payment_methods/{Uri.EscapeDataString(providerPaymentMethodId)}");
      if (pm["card"] is not JsonObject card) return null;
      var customerId = pm["customer"]?.GetValueKind() == JsonValueKind.String
        ? pm["customer"]!.GetValue<string>()
        : PaymentVendorSupport.GetString(pm["customer"] as JsonObject, "id");
      return new PaymentMethod(
        PaymentVendorSupport.GetString(pm, "id") ?? "",
        PaymentVendorSupport.GetString(card, "brand") ?? "",
        PaymentVendorSupport.GetString(card, "last4") ?? "",
        PaymentVendorSupport.TryGetLong(card["exp_month"], out var m) ? (int)m : 0,
        PaymentVendorSupport.TryGetLong(card["exp_year"], out var y) ? (int)y : 0,
        customerId);
    }
    catch (Exception)
    {
      logger?.Write(Severity.Error, "Error retrieving Stripe payment method");
      return null;
    }
  }

  public async Task<bool> DetachPaymentMethod(string providerPaymentMethodId)
  {
    try
    {
      await StripeRequestAsync(HttpMethod.Post, $"/v1/payment_methods/{Uri.EscapeDataString(providerPaymentMethodId)}/detach");
      return true;
    }
    catch (Exception)
    {
      logger?.Write(Severity.Error, "Error detaching Stripe payment method");
      return false;
    }
  }

  public async Task<(string Id, long AmountCents)> ReportUsageOverageAsync(
    string customerId,
    double amountCents,
    string priceId,
    string idempotencyKey,
    string currency = "usd",
    string? subscriptionId = null,
    string? description = null,
    IReadOnlyDictionary<string, string>? metadata = null,
    CancellationToken cancel = default)
  {
    var form = new List<KeyValuePair<string, string>>
    {
      new("customer", customerId),
      new("amount", ((long)Math.Round(amountCents, MidpointRounding.AwayFromZero)).ToString(CultureInfo.InvariantCulture)),
      new("currency", currency),
    };
    if (!string.IsNullOrEmpty(description)) form.Add(new("description", description));
    if (!string.IsNullOrEmpty(subscriptionId)) form.Add(new("subscription", subscriptionId));
    var merged = metadata == null ? new Dictionary<string, string>() : new Dictionary<string, string>(metadata);
    merged["overagePriceId"] = priceId;
    AddMetadata(form, "metadata", merged);

    var item = await StripeRequestAsync(HttpMethod.Post, "/v1/invoiceitems", form, idempotencyKey, cancel: cancel);
    return (
      PaymentVendorSupport.GetString(item, "id") ?? "",
      PaymentVendorSupport.TryGetLong(item["amount"], out var amt) ? amt : 0L);
  }

  public async Task<JsonObject> ChargeOffSessionAsync(
    string customerId,
    double amountCents,
    string idempotencyKey,
    string currency = "usd",
    string? paymentMethodId = null,
    string? description = null,
    IReadOnlyDictionary<string, string>? metadata = null,
    CancellationToken cancel = default)
  {
    var rounded = Math.Round(amountCents, MidpointRounding.AwayFromZero);
    if (!double.IsFinite(rounded) || rounded <= 0)
      throw new ArgumentException("chargeOffSession requires a positive amountCents");
    var amount = (long)rounded;

    _ = RequireSecretKey();
    var pmId = paymentMethodId;
    if (string.IsNullOrEmpty(pmId))
    {
      try
      {
        var customer = await StripeRequestAsync(HttpMethod.Get, $"/v1/customers/{Uri.EscapeDataString(customerId)}", cancel: cancel);
        if (customer["deleted"]?.GetValueKind() != JsonValueKind.True)
        {
          var defPm = (customer["invoice_settings"] as JsonObject)?["default_payment_method"];
          pmId = defPm is not null && defPm.GetValueKind() == JsonValueKind.String
            ? defPm.GetValue<string>()
            : PaymentVendorSupport.GetString(defPm as JsonObject, "id");
        }
      }
      catch (Exception) { logger?.Write(Severity.Error, "Error resolving Stripe default payment method"); }
    }
    if (string.IsNullOrEmpty(pmId))
    {
      var list = await StripeRequestAsync(HttpMethod.Get, $"/v1/payment_methods?customer={Uri.EscapeDataString(customerId)}&type=card&limit=1", cancel: cancel);
      pmId = PaymentVendorSupport.GetString((list["data"] as JsonArray)?.FirstOrDefault() as JsonObject, "id");
    }
    if (string.IsNullOrEmpty(pmId))
    {
      return new JsonObject
      {
        ["id"] = null,
        ["status"] = "failed",
        ["amountCents"] = 0,
        ["failureMessage"] = "No saved card on file for this customer.",
      };
    }

    var form = new List<KeyValuePair<string, string>>
    {
      new("customer", customerId),
      new("amount", amount.ToString(CultureInfo.InvariantCulture)),
      new("currency", currency),
      new("payment_method", pmId),
      new("off_session", "true"),
      new("confirm", "true"),
      new("automatic_payment_methods[enabled]", "true"),
      new("automatic_payment_methods[allow_redirects]", "never"),
    };
    if (!string.IsNullOrEmpty(description)) form.Add(new("description", description));
    AddMetadata(form, "metadata", metadata);

    try
    {
      var intent = await StripeRequestAsync(HttpMethod.Post, "/v1/payment_intents", form, idempotencyKey, cancel: cancel);
      var status = PaymentVendorSupport.GetString(intent, "status");
      if (status == "succeeded")
      {
        var received = PaymentVendorSupport.TryGetLong(intent["amount_received"], out var ar) && ar > 0 ? ar : amount;
        return new JsonObject
        {
          ["id"] = PaymentVendorSupport.GetString(intent, "id"),
          ["status"] = "succeeded",
          ["amountCents"] = received,
        };
      }
      var lastErr = intent["last_payment_error"] as JsonObject;
      var outObj = new JsonObject
      {
        ["id"] = PaymentVendorSupport.GetString(intent, "id"),
        ["status"] = status == "requires_action" ? "requires_action" : "failed",
        ["amountCents"] = 0,
      };
      if (PaymentVendorSupport.GetString(lastErr, "message") is { } msg) outObj["failureMessage"] = msg;
      if (PaymentVendorSupport.GetString(lastErr, "decline_code") is { Length: > 0 } dc) outObj["declineCode"] = dc;
      return outObj;
    }
    catch (StripeApiException ex) when (ex.ErrorType == "card_error")
    {
      var pi = ex.PaymentIntent;
      var outObj = new JsonObject
      {
        ["id"] = PaymentVendorSupport.GetString(pi, "id"),
        ["status"] = PaymentVendorSupport.GetString(pi, "status") == "requires_action" ? "requires_action" : "failed",
        ["amountCents"] = 0,
        ["failureMessage"] = ex.Message,
      };
      if (!string.IsNullOrEmpty(ex.DeclineCode)) outObj["declineCode"] = ex.DeclineCode;
      return outObj;
    }
  }

  public async Task<JsonObject> CreateConnectedAccountAsync(
    string type,
    string country,
    string email,
    JsonObject? businessProfile = null,
    IReadOnlyDictionary<string, string>? metadata = null,
    string? idempotencyKey = null,
    CancellationToken cancel = default)
  {
    var form = new List<KeyValuePair<string, string>>
    {
      new("type", type),
      new("country", country),
      new("email", email),
    };
    if (businessProfile != null)
    {
      void AddBp(string srcKey, string destKey)
      {
        if (PaymentVendorSupport.GetString(businessProfile, srcKey) is { } val)
          form.Add(new($"business_profile[{destKey}]", val));
      }
      AddBp("name", "name");
      AddBp("url", "url");
      AddBp("productDescription", "product_description");
      AddBp("supportEmail", "support_email");
      AddBp("supportPhone", "support_phone");
      AddBp("mcc", "mcc");
    }
    AddMetadata(form, "metadata", metadata);

    var acct = await StripeRequestAsync(HttpMethod.Post, "/v1/accounts", form, idempotencyKey, cancel: cancel);
    return new JsonObject { ["id"] = PaymentVendorSupport.GetString(acct, "id") ?? "" };
  }

  public async Task<JsonObject> CreateAccountLinkAsync(
    string accountId,
    string returnUrl,
    string refreshUrl,
    string type,
    string? idempotencyKey = null,
    CancellationToken cancel = default)
  {
    var form = new List<KeyValuePair<string, string>>
    {
      new("account", accountId),
      new("return_url", returnUrl),
      new("refresh_url", refreshUrl),
      new("type", type),
    };
    var link = await StripeRequestAsync(HttpMethod.Post, "/v1/account_links", form, idempotencyKey, cancel: cancel);
    return new JsonObject
    {
      ["url"] = PaymentVendorSupport.GetString(link, "url") ?? "",
      ["expiresAt"] = PaymentVendorSupport.TryGetLong(link["expires_at"], out var exp) ? exp : 0L,
    };
  }

  public async Task<JsonObject> CreateTransferAsync(
    long amount,
    string currency,
    string destination,
    string? sourceTransaction = null,
    string? transferGroup = null,
    IReadOnlyDictionary<string, string>? metadata = null,
    string? idempotencyKey = null,
    CancellationToken cancel = default)
  {
    var form = new List<KeyValuePair<string, string>>
    {
      new("amount", amount.ToString(CultureInfo.InvariantCulture)),
      new("currency", currency),
      new("destination", destination),
    };
    if (!string.IsNullOrEmpty(sourceTransaction)) form.Add(new("source_transaction", sourceTransaction));
    if (!string.IsNullOrEmpty(transferGroup)) form.Add(new("transfer_group", transferGroup));
    AddMetadata(form, "metadata", metadata);

    var tr = await StripeRequestAsync(HttpMethod.Post, "/v1/transfers", form, idempotencyKey, cancel: cancel);
    var dest = tr["destination"]?.GetValueKind() == JsonValueKind.String
      ? tr["destination"]!.GetValue<string>()
      : PaymentVendorSupport.GetString(tr["destination"] as JsonObject, "id") ?? "";
    var outObj = new JsonObject
    {
      ["id"] = PaymentVendorSupport.GetString(tr, "id") ?? "",
      ["amount"] = PaymentVendorSupport.TryGetLong(tr["amount"], out var a) ? a : 0L,
      ["currency"] = PaymentVendorSupport.GetString(tr, "currency") ?? "",
      ["destination"] = dest,
    };
    if (PaymentVendorSupport.GetString(tr, "transfer_group") is { Length: > 0 } tg) outObj["transferGroup"] = tg;
    return outObj;
  }

  public async Task<JsonObject> CreatePayoutAsync(
    string accountId,
    long amount,
    string currency,
    string? method = null,
    IReadOnlyDictionary<string, string>? metadata = null,
    string? idempotencyKey = null,
    CancellationToken cancel = default)
  {
    var form = new List<KeyValuePair<string, string>>
    {
      new("amount", amount.ToString(CultureInfo.InvariantCulture)),
      new("currency", currency),
    };
    if (!string.IsNullOrEmpty(method)) form.Add(new("method", method));
    AddMetadata(form, "metadata", metadata);

    var po = await StripeRequestAsync(HttpMethod.Post, "/v1/payouts", form, idempotencyKey, stripeAccount: accountId, cancel: cancel);
    return new JsonObject
    {
      ["id"] = PaymentVendorSupport.GetString(po, "id") ?? "",
      ["amount"] = PaymentVendorSupport.TryGetLong(po["amount"], out var a) ? a : 0L,
      ["currency"] = PaymentVendorSupport.GetString(po, "currency") ?? "",
      ["status"] = PaymentVendorSupport.GetString(po, "status") ?? "",
      ["arrivalDate"] = PaymentVendorSupport.TryGetLong(po["arrival_date"], out var arr) ? arr : 0L,
    };
  }

  public async Task<JsonObject> GetAccountStatusAsync(string accountId, CancellationToken cancel = default)
  {
    var acct = await StripeRequestAsync(HttpMethod.Get, $"/v1/accounts/{Uri.EscapeDataString(accountId)}", cancel: cancel);
    var dueArr = new JsonArray();
    if ((acct["requirements"] as JsonObject)?["currently_due"] is JsonArray due)
      foreach (var item in due) dueArr.Add(item?.DeepClone());
    var outObj = new JsonObject
    {
      ["id"] = PaymentVendorSupport.GetString(acct, "id") ?? "",
      ["chargesEnabled"] = acct["charges_enabled"]?.GetValueKind() == JsonValueKind.True,
      ["payoutsEnabled"] = acct["payouts_enabled"]?.GetValueKind() == JsonValueKind.True,
      ["requirementsCurrent"] = dueArr.Count == 0,
      ["currentlyDue"] = dueArr,
    };
    if (PaymentVendorSupport.GetString(acct, "type") is { Length: > 0 } acctType) outObj["type"] = acctType;
    return outObj;
  }

  public JsonObject ProcessConnectWebhook(IReadOnlyDictionary<string, string>? headers, string rawBody)
  {
    var signature = PaymentVendorSupport.ReadHeader(headers, "stripe-signature");
    if (string.IsNullOrEmpty(signature))
      throw new InvalidOperationException("Missing stripe-signature header");
    var secretOverride = connectWebhookSecretOverride ?? config?["STRIPE_CONNECT_WEBHOOK_SECRET"];
    var (rawType, data) = VerifyWebhookSignature(rawBody, signature, string.IsNullOrEmpty(secretOverride) ? null : secretOverride);
    var mappedType = rawType switch
    {
      "account.updated" or "payout.created" or "transfer.created" or "application_fee.refunded" => rawType,
      _ => "unknown",
    };
    var accountId = PaymentVendorSupport.ReadHeader(headers, "stripe-account")
      ?? PaymentVendorSupport.GetString(data, "account");
    var resourceId = PaymentVendorSupport.GetString(data, "id");
    var outObj = new JsonObject
    {
      ["type"] = mappedType,
      ["rawType"] = rawType,
      ["data"] = data.DeepClone(),
    };
    if (!string.IsNullOrEmpty(resourceId)) outObj["resourceId"] = resourceId;
    if (!string.IsNullOrEmpty(accountId)) outObj["accountId"] = accountId;
    return outObj;
  }

  public async Task<VerifiedSubscription?> VerifySubscription(string subscriptionId)
  {
    try
    {
      var viaCheckoutSession = subscriptionId.StartsWith("cs_", StringComparison.Ordinal);
      var resolvedId = subscriptionId;
      if (viaCheckoutSession)
      {
        var (_, _, subId) = await GetCheckoutSessionAsync(subscriptionId);
        if (string.IsNullOrEmpty(subId)) return null;
        resolvedId = subId;
      }

      var subscription = await GetSubscriptionAsync(resolvedId);
      var normalized = NormalizeSubscription(subscription);
      if (normalized["isActive"]?.GetValue<bool>() != true) return null;

      var periodEndMs = PaymentVendorSupport.TryGetLong(normalized["currentPeriodEnd"], out var pe) ? pe : 0L;
      if (periodEndMs > 0 && periodEndMs <= clock.GetUtcNow().ToUnixTimeMilliseconds()) return null;

      var firstItem = ((subscription["items"] as JsonObject)?["data"] as JsonArray)?.FirstOrDefault() as JsonObject;
      var priceId = PaymentVendorSupport.GetString(firstItem?["price"] as JsonObject, "id");
      var customerId = PaymentVendorSupport.GetString(subscription, "customer");
      var data = new JsonObject { ["viaCheckoutSession"] = viaCheckoutSession };
      if (!string.IsNullOrEmpty(customerId)) data["customerId"] = customerId;

      return new VerifiedSubscription(
        normalized["productId"]!.GetValue<string>(),
        priceId,
        normalized["subscriptionId"]!.GetValue<string>(),
        periodEndMs > 0 ? PaymentVendorSupport.ToIsoExpires(periodEndMs) : null,
        normalized["willRenew"]!.GetValue<bool>(),
        data);
    }
    catch (PaymentException ex) when (Payments.IsConfigNotConfiguredError(ex))
    {
      throw;
    }
    catch (Exception)
    {
      logger?.Write(Severity.Error, "Stripe verifySubscription error");
      return null;
    }
  }

  public async Task<PaymentWebhook?> HandleWebhookEvent(HttpRequest request)
  {
    var (rawBody, headers) = await PaymentVendorSupport.ReadRequestAsync(request);
    return HandleWebhookEvent(rawBody, headers);
  }

  public PaymentWebhook? HandleWebhookEvent(string? rawBody, IReadOnlyDictionary<string, string>? headers)
  {
    try
    {
      var signature = PaymentVendorSupport.ReadHeader(headers, "stripe-signature");
      if (string.IsNullOrEmpty(rawBody) || string.IsNullOrEmpty(signature)) return null;
      var (evType, data) = VerifyWebhookSignature(rawBody, signature);
      return CaptureWebhook.Parse(evType, data);
    }
    catch (Exception)
    {
      logger?.Write(Severity.Error, "Stripe handleWebhookEvent error");
      return null;
    }
  }

  public async Task<SubscriptionUpdateResult> UpdateSubscription(string userId, string newProductId, string? previousProductId = null, int quantity = 1)
  {
    _ = previousProductId;
    try
    {
      var existing = await PaymentVendorSupport.LookupPaymentDataAsync(userId, "stripe", records, bonds, recordLookup);
      var subscriptionId = PaymentVendorSupport.GetString(existing, "subscriptionId");
      if (!string.IsNullOrEmpty(subscriptionId))
      {
        var subscription = await GetSubscriptionAsync(subscriptionId);
        var status = PaymentVendorSupport.GetString(subscription, "status");
        if (!string.IsNullOrEmpty(status) && status is not ("active" or "trialing" or "canceled" or "incomplete_expired"))
          return new SubscriptionUpdateResult(false);

        var firstItemId = PaymentVendorSupport.GetString(((subscription["items"] as JsonObject)?["data"] as JsonArray)?.FirstOrDefault() as JsonObject, "id");
        if (!string.IsNullOrEmpty(firstItemId) && status is "active" or "trialing" or null or "")
        {
          var updated = await UpdateSubscriptionByIdAsync(
            subscriptionId,
            itemId: firstItemId,
            priceId: newProductId,
            quantity: Math.Max(1, quantity),
            prorationBehavior: "always_invoice",
            paymentBehavior: "error_if_incomplete");
          var periodEnd = PaymentVendorSupport.TryGetLong(updated["current_period_end"], out var pe) ? pe : 0L;
          return new SubscriptionUpdateResult(
            true,
            Subscription: new SubscriptionState(
              periodEnd > 0 ? PaymentVendorSupport.ToIsoExpires(periodEnd * 1000L) : null,
              updated["cancel_at_period_end"]?.GetValueKind() != JsonValueKind.True));
        }
      }

      var redirects = payments.ResolveCheckoutRedirectUrls("stripe", "{CHECKOUT_SESSION_ID}");
      var timeWindow = clock.GetUtcNow().ToUnixTimeMilliseconds() / (5 * 60 * 1000);
      var idempotencyKey = Convert.ToHexStringLower(SHA256.HashData(
        Encoding.UTF8.GetBytes($"checkout:{userId}:{newProductId}:{quantity}:{timeWindow}")));

      var (id, url) = await CreateCheckoutSessionAsync(
        newProductId,
        redirects.SuccessUrl,
        redirects.CancelUrl,
        quantity,
        clientReferenceId: userId,
        metadata: new Dictionary<string, string> { ["userId"] = userId },
        idempotencyKey: idempotencyKey);

      if (!string.IsNullOrEmpty(id) && !string.IsNullOrEmpty(url))
        return new SubscriptionUpdateResult(false, url);
      return new SubscriptionUpdateResult(false);
    }
    catch (PaymentException ex) when (Payments.IsConfigNotConfiguredError(ex))
    {
      throw;
    }
    catch (Exception)
    {
      logger?.Write(Severity.Error, "Stripe updateSubscription error");
      return new SubscriptionUpdateResult(false);
    }
  }

  public async Task<bool> CancelSubscription(string userId)
  {
    try
    {
      var existing = await PaymentVendorSupport.LookupPaymentDataAsync(userId, "stripe", records, bonds, recordLookup);
      var subscriptionId = PaymentVendorSupport.GetString(existing, "subscriptionId");
      if (string.IsNullOrEmpty(subscriptionId)) return false;

      var sub = await GetSubscriptionAsync(subscriptionId);
      if (string.IsNullOrEmpty(PaymentVendorSupport.GetString(sub, "id"))) return false;
      var updated = await UpdateSubscriptionByIdAsync(subscriptionId, cancelAtPeriodEnd: true);
      return !string.IsNullOrEmpty(PaymentVendorSupport.GetString(updated, "id"));
    }
    catch (PaymentException ex) when (Payments.IsConfigNotConfiguredError(ex))
    {
      throw;
    }
    catch (Exception)
    {
      logger?.Write(Severity.Error, "Stripe cancelSubscription error");
      return false;
    }
  }

  public async Task<PortalSession?> CreatePortalSession(string userId, string? returnUrl = null)
  {
    try
    {
      var existing = await PaymentVendorSupport.LookupPaymentDataAsync(userId, "stripe", records, bonds, recordLookup);
      var customerId = PaymentVendorSupport.GetString(existing, "customerId");
      if (string.IsNullOrEmpty(customerId)) return null;
      return await CreateBillingPortalSessionAsync(customerId, returnUrl);
    }
    catch (PaymentException ex) when (Payments.IsConfigNotConfiguredError(ex))
    {
      throw;
    }
    catch (Exception)
    {
      logger?.Write(Severity.Error, "Stripe createPortalSession error");
      return null;
    }
  }
}
