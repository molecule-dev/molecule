<?php

declare(strict_types=1);

namespace Molecule\Utilities;

use Closure;
use RuntimeException;

/**
 * Apple Wallet (.pkpass) and Google Wallet (RS256 JWT) pass generators, PKZIP STORE builder, and HTTP handlers.
 *
 * @phpstan-type ZipFileEntry array{name:string,data:string}
 * @phpstan-type ApplePassCertificates array{signerCertPem:string,signerKeyPem:string,wwdrCertPem:string,password?:string}
 * @phpstan-type GoogleWalletServiceAccount array{clientEmail:string,privateKey:string}
 */
final class WalletPass
{
    public const string PKPASS_CONTENT_TYPE = 'application/vnd.apple.pkpass';

    private const int SIG_LOCAL_FILE = 0x04034B50;

    private const int SIG_CENTRAL_DIR = 0x02014B50;

    private const int SIG_END_OF_CENTRAL_DIR = 0x06054B50;

    private const int COMPRESSION_STORE = 0;

    private const int VERSION_NEEDED = 20;

    private const int VERSION_MADE_BY = 0x031E;

    /** @var array<string,bool> */
    private const array RESERVED_FILES = [
        'pass.json' => true,
        'manifest.json' => true,
        'signature' => true,
    ];

    /** @var array<string,array{classKey:string,objectKey:string}> */
    private const array PASS_TYPE_PAYLOAD_KEYS = [
        'eventTicket' => ['classKey' => 'eventTicketClasses', 'objectKey' => 'eventTicketObjects'],
        'offer' => ['classKey' => 'offerClasses', 'objectKey' => 'offerObjects'],
        'coupon' => ['classKey' => 'offerClasses', 'objectKey' => 'offerObjects'],
        'loyalty' => ['classKey' => 'loyaltyClasses', 'objectKey' => 'loyaltyObjects'],
        'giftCard' => ['classKey' => 'giftCardClasses', 'objectKey' => 'giftCardObjects'],
        'flight' => ['classKey' => 'flightClasses', 'objectKey' => 'flightObjects'],
        'transit' => ['classKey' => 'transitClasses', 'objectKey' => 'transitObjects'],
        'generic' => ['classKey' => 'genericClasses', 'objectKey' => 'genericObjects'],
    ];

    /** @param list<ZipFileEntry> $entries */
    public static function buildZipBuffer(array $entries): string
    {
        $localData = '';
        $centralDir = '';
        $offset = 0;

        foreach ($entries as $entry) {
            $name = $entry['name'];
            $data = $entry['data'];
            $nameLen = strlen($name);
            // Match JS: UTF-8 flag (0x0800) when UTF-8 byte length differs from UTF-16 code unit count (non-ASCII).
            $utf16Len = intdiv(strlen(mb_convert_encoding($name, 'UTF-16LE', 'UTF-8')), 2);
            $flags = $nameLen === $utf16Len ? 0 : 0x0800;
            $crc = self::crc32($data);
            $size = strlen($data);

            $localHeader = pack(
                'VvvvvvVVVvv',
                self::SIG_LOCAL_FILE,
                self::VERSION_NEEDED,
                $flags,
                self::COMPRESSION_STORE,
                0,
                0,
                $crc,
                $size,
                $size,
                $nameLen,
                0
            );
            $localData .= $localHeader.$name.$data;

            $centralHeader = pack(
                'VvvvvvvVVVvvvvvVV',
                self::SIG_CENTRAL_DIR,
                self::VERSION_MADE_BY,
                self::VERSION_NEEDED,
                $flags,
                self::COMPRESSION_STORE,
                0,
                0,
                $crc,
                $size,
                $size,
                $nameLen,
                0,
                0,
                0,
                0,
                0,
                $offset
            );
            $centralDir .= $centralHeader.$name;

            $offset += 30 + $nameLen + $size;
        }

        $count = count($entries);
        $eocd = pack(
            'VvvvvVVv',
            self::SIG_END_OF_CENTRAL_DIR,
            0,
            0,
            $count,
            $count,
            strlen($centralDir),
            strlen($localData),
            0
        );

        return $localData.$centralDir.$eocd;
    }

    public static function crc32(string $data): int
    {
        return crc32($data) & 0xFFFFFFFF;
    }

    public static function sha1Hex(string $data): string
    {
        return sha1($data);
    }

    /**
     * @param  array<string,mixed>  $passData
     * @param  ApplePassCertificates  $certificates
     * @param  array<string,string>  $assets
     */
    public static function createApplePass(array $passData, array $certificates, array $assets = []): string
    {
        $passJson = json_encode($passData, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR);
        /** @var list<ZipFileEntry> $fileEntries */
        $fileEntries = [['name' => 'pass.json', 'data' => $passJson]];

        foreach ($assets as $name => $data) {
            if (self::isInvalidAssetFilename($name)) {
                throw new RuntimeException('Invalid Apple Wallet asset filename.');
            }
            $fileEntries[] = ['name' => $name, 'data' => $data];
        }

        $manifest = [];
        foreach ($fileEntries as $entry) {
            $manifest[$entry['name']] = self::sha1Hex($entry['data']);
        }
        $manifestJson = json_encode($manifest, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR);

        $signature = self::signManifest($manifestJson, $certificates);

        $fileEntries[] = ['name' => 'manifest.json', 'data' => $manifestJson];
        $fileEntries[] = ['name' => 'signature', 'data' => $signature];

        return self::buildZipBuffer($fileEntries);
    }

    /**
     * @param  array<string,mixed>  $passClass
     * @param  array<string,mixed>  $passObject
     * @param  GoogleWalletServiceAccount  $serviceAccount
     * @param  list<string>|null  $origins
     */
    public static function createGoogleWalletJwt(
        array $passClass,
        array $passObject,
        array $serviceAccount,
        ?array $origins = null,
        string $passType = 'eventTicket',
        ?int $issuedAt = null,
    ): string {
        if (! isset(self::PASS_TYPE_PAYLOAD_KEYS[$passType])) {
            throw new RuntimeException("Unsupported Google Wallet passType: {$passType}");
        }
        $keys = self::PASS_TYPE_PAYLOAD_KEYS[$passType];
        $header = ['alg' => 'RS256', 'typ' => 'JWT'];
        $payload = [
            'iss' => $serviceAccount['clientEmail'],
            'aud' => 'google',
            'typ' => 'savetowallet',
            'iat' => $issuedAt ?? time(),
            'origins' => $origins ?? ['https://wallet.google'],
            'payload' => [
                $keys['classKey'] => [$passClass],
                $keys['objectKey'] => [$passObject],
            ],
        ];

        $signingInput = self::base64UrlJson($header).'.'.self::base64UrlJson($payload);

        $pkey = @openssl_pkey_get_private($serviceAccount['privateKey']);
        if ($pkey === false) {
            throw new RuntimeException('Failed to sign Google Wallet JWT — invalid service-account private key.');
        }
        $signature = '';
        $ok = @openssl_sign($signingInput, $signature, $pkey, OPENSSL_ALGO_SHA256);
        if (! $ok || ! is_string($signature)) {
            throw new RuntimeException('Failed to sign Google Wallet JWT — invalid service-account private key.');
        }

        return $signingInput.'.'.self::base64UrlEncode($signature);
    }

    /**
     * @param  array{
     *   resolve:callable(string):(array{passData:array<string,mixed>,certificates:ApplePassCertificates,assets?:array<string,string>}|null),
     *   fileName?:callable(string):string
     * }  $options
     * @return Closure(array{params?:array{passId?:string}},array{setHeader:callable(string,string):void,setStatus:callable(int):void,sendBuffer:callable(string):void,sendJson:callable(mixed):void,redirect:callable(string):void}):void
     */
    public static function createApplePassHandler(array $options): Closure
    {
        $resolve = $options['resolve'];
        $fileName = $options['fileName'] ?? static fn (string $id): string => "{$id}.pkpass";

        return static function (array $req, array $res) use ($resolve, $fileName): void {
            $passId = self::decodeId($req['params']['passId'] ?? null);
            if ($passId === null || $passId === '') {
                $res['setStatus'](400);
                $res['sendJson'](['error' => 'Missing path parameter `:passId`.']);

                return;
            }
            $resolved = $resolve($passId);
            if ($resolved === null) {
                $res['setStatus'](404);
                $res['sendJson'](['error' => 'Pass not found.']);

                return;
            }

            $buffer = self::createApplePass(
                $resolved['passData'],
                $resolved['certificates'],
                $resolved['assets'] ?? []
            );

            $res['setHeader']('Content-Type', self::PKPASS_CONTENT_TYPE);
            $res['setHeader']('Content-Length', (string) strlen($buffer));
            $attachmentName = (string) preg_replace('/["\\\\\x00-\x1f\x7f]/', '_', $fileName($passId));
            $res['setHeader']('Content-Disposition', "attachment; filename=\"{$attachmentName}\"");
            $res['setStatus'](200);
            $res['sendBuffer']($buffer);
        };
    }

    /**
     * @param  array{
     *   resolve:callable(string):(array{passClass:array<string,mixed>,passObject:array<string,mixed>,serviceAccount:GoogleWalletServiceAccount,origins?:list<string>,passType?:string}|null),
     *   saveUrlPrefix?:string
     * }  $options
     * @return Closure(array{params?:array{passId?:string}},array{setHeader:callable(string,string):void,setStatus:callable(int):void,sendBuffer:callable(string):void,sendJson:callable(mixed):void,redirect:callable(string):void}):void
     */
    public static function createGoogleWalletPassHandler(array $options): Closure
    {
        $resolve = $options['resolve'];
        $saveUrlPrefix = $options['saveUrlPrefix'] ?? 'https://pay.google.com/gp/v/save/';

        return static function (array $req, array $res) use ($resolve, $saveUrlPrefix): void {
            $passId = self::decodeId($req['params']['passId'] ?? null);
            if ($passId === null || $passId === '') {
                $res['setStatus'](400);
                $res['sendJson'](['error' => 'Missing path parameter `:passId`.']);

                return;
            }
            $resolved = $resolve($passId);
            if ($resolved === null) {
                $res['setStatus'](404);
                $res['sendJson'](['error' => 'Pass not found.']);

                return;
            }

            $jwt = self::createGoogleWalletJwt(
                $resolved['passClass'],
                $resolved['passObject'],
                $resolved['serviceAccount'],
                $resolved['origins'] ?? null,
                $resolved['passType'] ?? 'eventTicket'
            );

            $res['redirect']($saveUrlPrefix.$jwt);
        };
    }

    private static function isInvalidAssetFilename(string $name): bool
    {
        if (isset(self::RESERVED_FILES[$name])) {
            return true;
        }
        foreach (explode('/', $name) as $part) {
            if ($part === '' || $part === '.' || $part === '..') {
                return true;
            }
        }
        if (preg_match('/^[A-Za-z]:/', $name) === 1) {
            return true;
        }

        return preg_match('/[\\\\\x00-\x1f\x7f]/', $name) === 1;
    }

    /** @param ApplePassCertificates $certificates */
    private static function signManifest(string $manifest, array $certificates): string
    {
        $signerCert = @openssl_x509_read($certificates['signerCertPem']);
        if ($signerCert === false) {
            throw new RuntimeException('Invalid Apple Wallet signer certificate (signerCertPem).');
        }
        $wwdrCert = @openssl_x509_read($certificates['wwdrCertPem']);
        if ($wwdrCert === false) {
            throw new RuntimeException('Invalid Apple WWDR intermediate certificate (wwdrCertPem).');
        }
        $passphrase = $certificates['password'] ?? '';
        $signerKey = @openssl_pkey_get_private($certificates['signerKeyPem'], $passphrase);
        if ($signerKey === false) {
            throw new RuntimeException('Invalid Apple Wallet signer private key (signerKeyPem).');
        }

        $tmpDir = sys_get_temp_dir();
        $inFile = tempnam($tmpDir, 'mol-wp-in-');
        $outFile = tempnam($tmpDir, 'mol-wp-out-');
        $extraFile = tempnam($tmpDir, 'mol-wp-ca-');
        if ($inFile === false || $outFile === false || $extraFile === false) {
            if (is_string($inFile)) {
                @unlink($inFile);
            }
            if (is_string($outFile)) {
                @unlink($outFile);
            }
            if (is_string($extraFile)) {
                @unlink($extraFile);
            }
            throw new RuntimeException('Failed to create temporary signing files.');
        }

        try {
            file_put_contents($inFile, $manifest);
            file_put_contents($extraFile, $certificates['wwdrCertPem']);
            $signed = @openssl_cms_sign(
                $inFile,
                $outFile,
                $signerCert,
                $signerKey,
                [],
                OPENSSL_CMS_DETACHED | OPENSSL_CMS_BINARY,
                OPENSSL_ENCODING_DER,
                $extraFile
            );
            if (! $signed) {
                throw new RuntimeException('Invalid Apple Wallet signer private key (signerKeyPem).');
            }
            $der = file_get_contents($outFile);
            if (! is_string($der) || $der === '') {
                throw new RuntimeException('Failed to read Apple Wallet CMS signature.');
            }

            return $der;
        } finally {
            @unlink($inFile);
            @unlink($outFile);
            @unlink($extraFile);
        }
    }

    private static function decodeId(?string $raw): ?string
    {
        if ($raw === null || $raw === '') {
            return null;
        }
        if (preg_match('/%(?![0-9A-Fa-f]{2})/', $raw) === 1) {
            return $raw;
        }
        $decoded = rawurldecode($raw);
        if (! mb_check_encoding($decoded, 'UTF-8')) {
            return $raw;
        }

        return $decoded;
    }

    private static function base64UrlJson(mixed $value): string
    {
        return self::base64UrlEncode(json_encode($value, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR));
    }

    private static function base64UrlEncode(string $bytes): string
    {
        return rtrim(strtr(base64_encode($bytes), '+/', '-_'), '=');
    }
}
