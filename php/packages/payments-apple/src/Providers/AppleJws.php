<?php

declare(strict_types=1);

namespace Molecule\Providers;

use JsonException;
use OpenSSLCertificate;
use RuntimeException;

final class AppleJws
{
    public const string APPLE_ROOT_CA_G3_BASE64 =
        'MIICQzCCAcmgAwIBAgIILcX8iNLFS5UwCgYIKoZIzj0EAwMwZzEbMBkGA1UEAwwS'.
        'QXBwbGUgUm9vdCBDQSAtIEczMSYwJAYDVQQLDB1BcHBsZSBDZXJ0aWZpY2F0aW9u'.
        'IEF1dGhvcml0eTETMBEGA1UECgwKQXBwbGUgSW5jLjELMAkGA1UEBhMCVVMwHhcN'.
        'MTQwNDMwMTgxOTA2WhcNMzkwNDMwMTgxOTA2WjBnMRswGQYDVQQDDBJBcHBsZSBS'.
        'b290IENBIC0gRzMxJjAkBgNVBAsMHUFwcGxlIENlcnRpZmljYXRpb24gQXV0aG9y'.
        'aXR5MRMwEQYDVQQKDApBcHBsZSBJbmMuMQswCQYDVQQGEwJVUzB2MBAGByqGSM49'.
        'AgEGBSuBBAAiA2IABJjpLz1AcqTtkyJygRMc3RCV8cWjTnHcFBbZDuWmBSp3ZHtf'.
        'TjjTuxxEtX/1H7YyYl3J6YRbTzBPEVoA/VhYDKX1DyxNB0cTddqXl5dvMVztK517'.
        'IDvYuVTZXpmkOlEKMaNCMEAwHQYDVR0OBBYEFLuw3qFYM4iapIqZ3r6966/ayySr'.
        'MA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0PAQH/BAQDAgEGMAoGCCqGSM49BAMDA2gA'.
        'MGUCMQCD6cHEFl4aXTQY2e3v9GwOAEZLuN+yRhHFD/3meoyhpmvOwgPUnPWTxnS4'.
        'at+qIxUCMG1mihDK1A3UT82NQz60imOlM27jbdoXt2QfyFMm+YhidDkLF1vLUagM'.
        '6BgD56KyKA==';

    private const string APPLE_LEAF_PURPOSE = '2a864886f76364060b01';

    private const string APPLE_ISSUER_PURPOSE = '2a864886f76364060201';

    private const string KEY_USAGE_OID = '551d0f';

    private const string BASIC_CONSTRAINTS_OID = '551d13';

    public static function appleRootCaG3Der(): string
    {
        return (string) base64_decode(self::APPLE_ROOT_CA_G3_BASE64, true);
    }

    /** @return array<string,mixed> */
    public static function decodeAndVerify(string $compactJws, ?string $trustedRootDer = null, ?int $nowSeconds = null): array
    {
        $trustedRootDer ??= self::appleRootCaG3Der();
        $parts = explode('.', $compactJws);
        if (count($parts) !== 3) {
            throw new RuntimeException('Malformed JWS: expected 3 dot-separated parts, got '.count($parts).'.');
        }
        [$headerB64, $payloadB64, $signatureB64] = $parts;

        $header = self::decodeJsonBase64Url($headerB64);
        $alg = $header['alg'] ?? null;
        if ($alg !== 'ES256') {
            $algLabel = is_scalar($alg) ? (string) $alg : 'undefined';

            throw new RuntimeException("Unsupported JWS alg \"{$algLabel}\" — only ES256 is trusted.");
        }

        $x5c = $header['x5c'] ?? null;
        if (! is_array($x5c) || ! in_array(count($x5c), [2, 3], true)) {
            throw new RuntimeException('JWS header is missing an x5c certificate chain.');
        }

        /** @var list<array{der:string,cert:OpenSSLCertificate,parsed:array<string,mixed>}> $chain */
        $chain = [];
        foreach (array_values($x5c) as $i => $certB64) {
            if (! is_string($certB64) || strlen($certB64) > 16384) {
                throw new RuntimeException("JWS x5c[{$i}] is not a valid X.509 certificate.");
            }
            $der = base64_decode($certB64, true);
            if ($der === false || $der === '') {
                throw new RuntimeException("JWS x5c[{$i}] is not a valid X.509 certificate.");
            }
            $loaded = self::loadDerCert($der);
            if ($loaded === null) {
                throw new RuntimeException("JWS x5c[{$i}] is not a valid X.509 certificate.");
            }
            $chain[] = $loaded;
        }

        $trustedRoot = self::loadDerCert($trustedRootDer);
        if ($trustedRoot === null) {
            throw new RuntimeException('Trusted root certificate is invalid.');
        }

        $leaf = $chain[0];
        $intermediate = $chain[1];
        $suppliedRoot = $chain[2] ?? null;

        $now = $nowSeconds ?? time();
        foreach ([$leaf, $intermediate, $trustedRoot] as $i => $entry) {
            $validFrom = is_int($entry['parsed']['validFrom_time_t'] ?? null) ? $entry['parsed']['validFrom_time_t'] : 0;
            $validTo = is_int($entry['parsed']['validTo_time_t'] ?? null) ? $entry['parsed']['validTo_time_t'] : 0;
            if ($now < $validFrom || $now > $validTo) {
                $subject = is_string($entry['parsed']['name'] ?? null) ? $entry['parsed']['name'] : '';

                throw new RuntimeException("JWS x5c[{$i}] ({$subject}) is expired or not yet valid.");
            }
        }

        if (! self::issuedBy($leaf, $intermediate)) {
            throw new RuntimeException('JWS certificate chain is broken between x5c[0] and x5c[1].');
        }

        if (
            ($suppliedRoot !== null && ! hash_equals($suppliedRoot['der'], $trustedRoot['der'])) ||
            ! self::issuedBy($intermediate, $trustedRoot)
        ) {
            throw new RuntimeException('JWS certificate chain does not terminate at the trusted root CA — refusing to trust the payload.');
        }

        self::requireSigningUsage($leaf['der'], false, self::APPLE_LEAF_PURPOSE);
        self::requireSigningUsage($intermediate['der'], true, self::APPLE_ISSUER_PURPOSE);
        self::requireSigningUsage($trustedRoot['der'], true);

        $leafKey = openssl_pkey_get_public($leaf['cert']);
        if ($leafKey === false) {
            throw new RuntimeException('The App Store signing certificate must use the P-256 curve.');
        }
        $details = openssl_pkey_get_details($leafKey);
        if (
            ! is_array($details) ||
            ($details['type'] ?? null) !== OPENSSL_KEYTYPE_EC ||
            ! is_array($details['ec'] ?? null) ||
            ($details['ec']['curve_name'] ?? null) !== 'prime256v1'
        ) {
            throw new RuntimeException('The App Store signing certificate must use the P-256 curve.');
        }

        $rawSig = self::base64UrlDecode($signatureB64);
        $derSig = self::p1363ToDer($rawSig);
        if ($derSig === null || openssl_verify($headerB64.'.'.$payloadB64, $derSig, $leafKey, OPENSSL_ALGO_SHA256) !== 1) {
            throw new RuntimeException('JWS signature does not verify against the leaf certificate public key.');
        }

        return self::decodeJsonBase64Url($payloadB64);
    }

    /**
     * @param  array{der:string,cert:OpenSSLCertificate,parsed:array<string,mixed>}  $child
     * @param  array{der:string,cert:OpenSSLCertificate,parsed:array<string,mixed>}  $issuer
     */
    private static function issuedBy(array $child, array $issuer): bool
    {
        $childIssuerDer = self::extractTbsField($child['der'], 'issuer');
        $issuerSubjectDer = self::extractTbsField($issuer['der'], 'subject');
        if ($childIssuerDer === null || $issuerSubjectDer === null || ! hash_equals($childIssuerDer, $issuerSubjectDer)) {
            return false;
        }
        $pubKey = openssl_pkey_get_public($issuer['cert']);
        if ($pubKey === false) {
            return false;
        }

        return openssl_x509_verify($child['cert'], $pubKey) === 1;
    }

    private static function extractTbsField(string $der, string $field): ?string
    {
        $envelope = self::parseDerFields($der);
        if (! isset($envelope[0]) || $envelope[0]['tag'] !== 0x30) {
            return null;
        }
        $signed = self::parseDerFields($envelope[0]['bytes']);
        if (! isset($signed[0]) || $signed[0]['tag'] !== 0x30) {
            return null;
        }
        $tbs = self::parseDerFields($signed[0]['bytes']);
        $offset = (isset($tbs[0]) && $tbs[0]['tag'] === 0xA0) ? 1 : 0;
        // TBS fields after optional [0] version: 0=serial, 1=sigAlg, 2=issuer, 3=validity, 4=subject
        $idx = $field === 'issuer' ? $offset + 2 : $offset + 4;

        return isset($tbs[$idx]) && $tbs[$idx]['tag'] === 0x30 ? $tbs[$idx]['bytes'] : null;
    }

    private static function requireSigningUsage(string $der, bool $authority, ?string $purpose = null): void
    {
        $envelope = self::parseDerFields($der);
        $signed = (isset($envelope[0]) && $envelope[0]['tag'] === 0x30) ? self::parseDerFields($envelope[0]['bytes']) : [];
        $tbsFields = (isset($signed[0]) && $signed[0]['tag'] === 0x30) ? self::parseDerFields($signed[0]['bytes']) : [];

        $extensionsElem = null;
        foreach ($tbsFields as $elem) {
            if ($elem['tag'] === 0xA3) {
                $extensionsElem = $elem;
                break;
            }
        }
        $sequenceElems = $extensionsElem !== null ? self::parseDerFields($extensionsElem['bytes']) : [];
        $extensionList = (isset($sequenceElems[0]) && $sequenceElems[0]['tag'] === 0x30)
            ? self::parseDerFields($sequenceElems[0]['bytes'])
            : [];

        $usage = null;
        $isCa = false;
        $hasPurpose = $purpose === null;

        foreach ($extensionList as $extension) {
            if ($extension['tag'] !== 0x30) {
                continue;
            }
            $parts = self::parseDerFields($extension['bytes']);
            if (count($parts) < 2) {
                continue;
            }
            $oid = $parts[0];
            $value = $parts[count($parts) - 1];
            if ($oid['tag'] !== 0x06 || $value['tag'] !== 0x04) {
                continue;
            }
            $identifier = bin2hex($oid['bytes']);
            if ($identifier === $purpose) {
                $hasPurpose = true;
            }
            if ($identifier === self::KEY_USAGE_OID) {
                $usageFields = self::parseDerFields($value['bytes']);
                if (isset($usageFields[0]) && $usageFields[0]['tag'] === 0x03 && strlen($usageFields[0]['bytes']) > 1) {
                    $usage = $usageFields[0]['bytes'];
                }
            }
            if ($identifier === self::BASIC_CONSTRAINTS_OID) {
                $bcSeq = self::parseDerFields($value['bytes']);
                if (isset($bcSeq[0]) && $bcSeq[0]['tag'] === 0x30) {
                    $bcFields = self::parseDerFields($bcSeq[0]['bytes']);
                    if (isset($bcFields[0]) && $bcFields[0]['tag'] === 0x01 && strlen($bcFields[0]['bytes']) === 1) {
                        $isCa = ord($bcFields[0]['bytes'][0]) !== 0;
                    }
                }
            }
        }

        $mask = $authority ? 0x04 : 0x80;
        if ($isCa !== $authority || ! $hasPurpose || $usage === null || (ord($usage[1]) & $mask) === 0) {
            throw new RuntimeException('The App Store signing certificate lacks the required trust purpose.');
        }
    }

    /** @return list<array{tag:int,bytes:string}> */
    private static function parseDerFields(string $data): array
    {
        $result = [];
        $len = strlen($data);
        $offset = 0;
        while ($offset < $len) {
            if ($len - $offset < 2) {
                throw new RuntimeException('Incomplete App Store certificate extension.');
            }
            $tag = ord($data[$offset++]);
            $size = ord($data[$offset++]);
            if ($size >= 0x80) {
                $width = $size & 0x7F;
                if ($width < 1 || $width > 4 || $offset + $width > $len) {
                    throw new RuntimeException('Invalid App Store certificate extension length.');
                }
                $size = 0;
                for ($i = 0; $i < $width; $i++) {
                    $size = ($size << 8) | ord($data[$offset++]);
                }
            }
            if ($offset + $size > $len) {
                throw new RuntimeException('Incomplete App Store certificate extension.');
            }
            $result[] = ['tag' => $tag, 'bytes' => substr($data, $offset, $size)];
            $offset += $size;
        }

        return $result;
    }

    private static function p1363ToDer(string $raw): ?string
    {
        if (strlen($raw) !== 64) {
            return null;
        }
        $r = self::encodeDerInteger(substr($raw, 0, 32));
        $s = self::encodeDerInteger(substr($raw, 32, 32));
        $seq = $r.$s;

        return "\x30".chr(strlen($seq)).$seq;
    }

    private static function encodeDerInteger(string $bytes): string
    {
        $trimmed = ltrim($bytes, "\x00");
        if ($trimmed === '') {
            $trimmed = "\x00";
        }
        if ((ord($trimmed[0]) & 0x80) !== 0) {
            $trimmed = "\x00".$trimmed;
        }

        return "\x02".chr(strlen($trimmed)).$trimmed;
    }

    /** @return array{der:string,cert:OpenSSLCertificate,parsed:array<string,mixed>}|null */
    private static function loadDerCert(string $der): ?array
    {
        $pem = "-----BEGIN CERTIFICATE-----\n".chunk_split(base64_encode($der), 64, "\n")."-----END CERTIFICATE-----\n";
        $cert = @openssl_x509_read($pem);
        if (! $cert instanceof OpenSSLCertificate) {
            return null;
        }
        $parsed = @openssl_x509_parse($cert);
        if (! is_array($parsed)) {
            return null;
        }

        return ['der' => $der, 'cert' => $cert, 'parsed' => $parsed];
    }

    /** @return array<string,mixed> */
    private static function decodeJsonBase64Url(string $segment): array
    {
        $raw = self::base64UrlDecode($segment);
        try {
            $decoded = json_decode($raw, true, flags: JSON_THROW_ON_ERROR);
        } catch (JsonException $e) {
            throw new RuntimeException('Invalid JWS JSON segment.', 0, $e);
        }
        if (! is_array($decoded)) {
            throw new RuntimeException('Invalid JWS JSON object.');
        }

        /** @var array<string,mixed> $decoded */
        return $decoded;
    }

    private static function base64UrlDecode(string $input): string
    {
        $padded = strtr($input, '-_', '+/');
        $rem = strlen($padded) % 4;
        if ($rem > 0) {
            $padded .= str_repeat('=', 4 - $rem);
        }
        $decoded = base64_decode($padded, true);
        if ($decoded === false) {
            throw new RuntimeException('Invalid base64url segment.');
        }

        return $decoded;
    }
}
