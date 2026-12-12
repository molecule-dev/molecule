<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Molecule\Bonds;
use Molecule\Core\Encryption;
use Molecule\Core\EncryptionStreamError;
use Molecule\Providers\Aes;
use Molecule\Providers\WebCrypto;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;
use Throwable;

final class EncryptionTest extends TestCase
{
    /** @return resource */
    private static function input(string $data)
    {
        $fp = fopen('php://temp', 'w+b');
        if (! $fp) {
            throw new \RuntimeException('Cannot open stream');
        }
        fwrite($fp, $data);
        rewind($fp);

        return $fp;
    }

    private static function failure(callable $fn): string
    {
        try {
            $fn();
        } catch (Throwable $e) {
            return $e->getMessage();
        }
        self::fail('Expected operation to fail');
    }

    public function test_interop(): void
    {
        $key = bin2hex(random_bytes(32));
        $prior = bin2hex(random_bytes(32));
        $next = bin2hex(random_bytes(32));
        $context = 'tenant/é';
        $old = [['version' => 4, 'key' => $prior]];
        $aes = new Aes($key, 2, $old, 4096);
        $web = new WebCrypto($key, 2, $old);
        $plain = ['λ 🍏', '', str_repeat('ab', 2300)];
        $fields = [$aes->encrypt($plain[0], $context), $web->encrypt($plain[1], $context), $web->encrypt($plain[2], $context)];
        $bodies = ['', random_bytes(4095), random_bytes(4096), random_bytes(9000)];
        $streams = [];
        foreach ($bodies as $body) {
            $streams[] = base64_encode(implode('', iterator_to_array($aes->encryptStream(self::input($body), $context))));
        }
        $node = new Process(['node', __DIR__.'/published/encryption.mjs']);
        $node->setInput(json_encode(compact('key', 'prior', 'next', 'fields', 'streams', 'context'), JSON_THROW_ON_ERROR))->mustRun();
        $expected = json_decode($node->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        $core = new Encryption(new Bonds);
        self::assertSame($expected['missing'], self::failure($core->getProvider(...)));
        foreach ($expected['streams'] as $i => [$raw,$sealed]) {
            self::assertSame($bodies[$i], base64_decode($raw));
            self::assertSame($bodies[$i], implode('', iterator_to_array($aes->decryptStream(self::input(base64_decode($sealed)), $context))));
        }
        foreach (['aes' => $aes, 'web' => $web] as $name => $provider) {
            $core->setProvider($provider);
            $hash = $core->hash($context);
            $probes = [$core->hasProvider(), $core->getProvider() === $provider, Encryption::hasStreamEncryption($provider), $hash, $core->verify($context, $hash), $core->verify('other', $hash), self::failure(fn () => $core->decrypt('invalid')), self::failure(fn () => $core->rotateKey($prior, $next))];
            self::assertSame($plain, $expected[$name]['opened']);
            $encrypted = $expected[$name]['encrypted'];
            foreach ($encrypted as $i => $ciphertext) {
                self::assertSame($plain[$i], $core->decrypt($ciphertext, $context));
                self::assertNotEmpty(self::failure(fn () => $core->decrypt($ciphertext, 'wrong')));
            }
            $core->rotateKey($key, $next);
            $probes[] = $core->decrypt($encrypted[0], $context);
            self::assertSame('rotation', $core->decrypt($expected[$name]['rotated'], $context));
            if ($provider instanceof Aes) {
                $probes[] = $provider->pruneKeyVersions([4]);
                $probes[] = self::failure(fn () => $core->decrypt($encrypted[0], $context));
            }
            self::assertSame($expected[$name]['probes'], $probes);
        }
    }

    public function test_reject_stream_corruption(): void
    {
        $aes = new Aes(bin2hex(random_bytes(32)), streamChunkBytes: 4096);
        $sealed = implode('', iterator_to_array($aes->encryptStream(self::input(random_bytes(4096)))));
        foreach (['bad-header' => substr($sealed, 0, 20), 'truncated' => substr($sealed, 0, -16), 'auth' => substr_replace($sealed, chr(ord($sealed[54]) ^ 1), 54, 1), 'unknown-key' => substr_replace($sealed, chr(ord($sealed[46]) ^ 1), 46, 1), 'unknown-key-version' => substr_replace($sealed, "\x02", 9, 1)] as $reason => $data) {
            try {
                iterator_to_array($aes->decryptStream(self::input($data)));
                self::fail('Accepted corrupted stream');
            } catch (EncryptionStreamError $e) {
                self::assertSame($reason, $e->reason);
            }
        }
    }
}
