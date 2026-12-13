<?php

declare(strict_types=1);

namespace Molecule\Core;

use RuntimeException;

final class JwtKeys
{
    /** @return array{privateKey:string,publicKey:string} */
    public static function generateKeyPairSync(): array
    {
        $pair = openssl_pkey_new(['private_key_type' => OPENSSL_KEYTYPE_RSA, 'private_key_bits' => 2048]);
        if (! $pair || ! openssl_pkey_export($pair, $privateKey) || ! ($details = openssl_pkey_get_details($pair))) {
            throw new RuntimeException('JWT key generation failed.');
        }

        return ['privateKey' => $privateKey, 'publicKey' => $details['key']];
    }

    private static function directory(): string
    {
        $env = env('NODE_ENV', 'development');
        if (! preg_match('/^[A-Za-z0-9_-]+$/D', $env)) {
            throw new RuntimeException('Invalid JWT key environment.');
        }

        return env('JWT_KEYS_DIR', getcwd().'/.keys').'/'.$env;
    }

    public static function writeKeys(?string $outputPath = null): void
    {
        $outputPath ??= self::directory();
        $keys = self::generateKeyPairSync();
        if (! is_dir($outputPath) && ! mkdir($outputPath, 0700, true) && ! is_dir($outputPath)) {
            throw new RuntimeException('Cannot create JWT key directory.');
        }
        $created = [];
        try {
            foreach (['private', 'public'] as $name) {
                $path = $outputPath.'/jwt_'.$name.'_key.pem';
                $file = @fopen($path, 'xb');
                if (! $file) {
                    throw new RuntimeException('Cannot create JWT key file without overwriting existing keys.');
                }
                $created[] = $path;
                try {
                    $bytes = $keys[$name.'Key'];
                    if (! chmod($path, 0600) || fwrite($file, $bytes) !== strlen($bytes) || ! fflush($file)) {
                        throw new RuntimeException('Cannot persist JWT key.');
                    }
                } finally {
                    fclose($file);
                }
            }
        } catch (\Throwable $e) {
            foreach ($created as $path) {
                unlink($path);
            }throw $e;
        }
    }

    public static function read(bool $sign): ?string
    {
        $path = self::directory().($sign ? '/jwt_private_key.pem' : '/jwt_public_key.pem');

        return is_file($path) ? file_get_contents($path) ?: null:null;
    }
}
