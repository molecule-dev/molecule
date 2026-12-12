<?php

declare(strict_types=1);

namespace Molecule\Core;

use InvalidArgumentException;
use RuntimeException;
use SensitiveParameter;

abstract class Gcm
{
    /** @var array<int,string> */
    protected array $keys = [];

    protected int $version;

    /** @param list<array{key:string,version:int}> $priorKeys */
    protected function initialize(#[SensitiveParameter] string $key, int $keyVersion, #[SensitiveParameter] array $priorKeys): void
    {
        $current = $this->decode($key, 'key');
        $this->validate($keyVersion, false);
        $this->version = $keyVersion;
        foreach ($priorKeys as $prior) {
            $v = $prior['version'];
            $this->validate($v, true);
            if ($this->web() && ($v === $keyVersion || isset($this->keys[$v]))) {
                throw new InvalidArgumentException('Duplicate AES key version.');
            }
            if ($v === $keyVersion) {
                throw new InvalidArgumentException("priorKeys[v$v] names the current keyVersion; prior versions must differ.");
            }
            $this->keys[$v] = $this->decode($prior['key'], "priorKeys[v$v]");
        }
        $this->keys[$keyVersion] = $current;
    }

    abstract protected function web(): bool;

    private function validate(int $v, bool $prior): void
    {
        if ($v >= 0 && $v <= 65535) {
            return;
        }
        if ($this->web()) {
            throw new InvalidArgumentException('AES key version must be an integer from 0 to 65535.');
        }
        $message = $prior ? 'priorKeys versions must be integers' : 'keyVersion must be an integer';
        throw new InvalidArgumentException("$message from 0 to 65535 (got $v).");
    }

    private function decode(#[SensitiveParameter] string $hex, string $label): string
    {
        if (! preg_match('/^[a-f0-9]{64}$/iD', $hex)) {
            if ($this->web()) {
                throw new InvalidArgumentException('AES-256-GCM requires a 64-digit hexadecimal key.');
            }
            throw new InvalidArgumentException("Invalid AES $label: expected exactly 64 hex characters (a 256-bit key); got ".strlen($hex).' character(s). Generate one with `openssl rand -hex 32`.');
        }

        return pack('H*', $hex);
    }

    protected function missingKey(int $version): string
    {
        return $this->web() ? 'The ciphertext key version is unavailable.' : "No encryption key available for key version $version; seed it via priorKeys or do not prune it before re-encrypting its ciphertext";
    }

    public function encrypt(#[SensitiveParameter] string $plaintext, ?string $context = null): string
    {
        $iv = random_bytes(12);
        $data = openssl_encrypt($plaintext, 'aes-256-gcm', $this->keys[$this->version], OPENSSL_RAW_DATA, $iv, $tag, $context ?? '', 16);
        if ($data === false || strlen($tag) !== 16) {
            throw new RuntimeException('Encryption failed');
        }

        return implode(':', ['v'.$this->version, bin2hex($iv), bin2hex($tag), bin2hex($data)]);
    }

    public function decrypt(string $ciphertext, ?string $context = null): string
    {
        if (! $this->web() && substr_count($ciphertext, ':') === 3 && ! preg_match('/^v[0-9]+:/', $ciphertext)) {
            throw new InvalidArgumentException('Invalid ciphertext format: missing or malformed key version prefix');
        }
        $pattern = $this->web() ? '/^v([0-9]{1,5}):([a-f0-9]{24}):([a-f0-9]{32}):((?:[a-f0-9]{2})*)$/D' : '/^v([0-9]+):([a-fA-F0-9]{24}):([a-fA-F0-9]{32}):((?:[a-fA-F0-9]{2})*)$/D';
        if (! preg_match($pattern, $ciphertext, $parts)) {
            throw new InvalidArgumentException($this->web() ? 'Invalid AES ciphertext format.' : 'Invalid ciphertext format');
        }
        $version = (int) $parts[1];
        $key = $this->keys[$version] ?? throw new RuntimeException($this->missingKey($version));
        $plain = openssl_decrypt(pack('H*', $parts[4]), 'aes-256-gcm', $key, OPENSSL_RAW_DATA, pack('H*', $parts[2]), pack('H*', $parts[3]), $context ?? '');
        if ($plain === false) {
            throw new RuntimeException($this->web() ? 'The operation failed for an operation-specific reason' : 'Unsupported state or unable to authenticate data');
        }

        return $plain;
    }

    public function hash(string $data): string
    {
        return hash('sha256', $data);
    }

    public function verify(string $data, string $hashed): bool
    {
        return hash_equals($this->hash($data), $hashed);
    }

    public function rotateKey(#[SensitiveParameter] string $oldKey, #[SensitiveParameter] string $newKey): void
    {
        $decoded = $this->web() ? null : $this->decode($newKey, 'newKey');
        if ($this->web()) {
            $this->decode($oldKey, 'oldKey');
        }
        if (! hash_equals(bin2hex($this->keys[$this->version]), strtolower($oldKey))) {
            throw new InvalidArgumentException($this->web() ? 'Old key does not match the current key.' : 'Old key does not match the current encryption key');
        }
        $next = max([$this->version, ...array_keys($this->keys)]) + 1;
        if ($next > 65535) {
            throw new RuntimeException($this->web() ? 'AES key version must be an integer from 0 to 65535.' : 'rotateKey: no key version left below 65536; prune old versions first.');
        }
        $this->keys[$next] = $decoded ?? $this->decode($newKey, 'newKey');
        $this->version = $next;
    }
}
