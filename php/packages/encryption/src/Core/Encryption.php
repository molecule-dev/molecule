<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class Encryption extends Service
{
    public const ENCRYPTED_STREAM_FORMAT = 'mol-aead-chunked-v2';

    protected function category(): string
    {
        return 'encryption';
    }

    protected function missing(): string
    {
        return "Encryption provider not configured. Bond one first using bond('encryption', provider).";
    }

    public function encrypt(#[\SensitiveParameter] string $plaintext, ?string $context = null): string
    {
        return $this->forward('encrypt', $plaintext, $context);
    }

    public function decrypt(string $ciphertext, ?string $context = null): string
    {
        return $this->forward('decrypt', $ciphertext, $context);
    }

    public function hash(string $data): string
    {
        return $this->forward('hash', $data);
    }

    public function verify(string $data, string $hashed): bool
    {
        return $this->forward('verify', $data, $hashed);
    }

    public function rotateKey(#[\SensitiveParameter] string $oldKey, #[\SensitiveParameter] string $newKey): void
    {
        $this->forward('rotateKey', $oldKey, $newKey);
    }

    public static function hasStreamEncryption(object $provider): bool
    {
        return is_callable([$provider, 'encryptStream']) && is_callable([$provider, 'decryptStream']);
    }
}
