<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Contracts\PasswordProvider;
use Vinsaj9\Crypto\Scrypt\Scrypt as Kdf;

final readonly class Scrypt implements PasswordProvider
{
    private const PREFIX = '$scrypt$32768$8$3$';

    private function derive(#[\SensitiveParameter] string $password, string $salt): string
    {
        $key = Kdf::calc($password, $salt, 32768, 8, 3, 32);
        if (strlen($key) !== 32) {
            throw new \RuntimeException('scrypt did not return a complete key.');
        }

        return bin2hex($key);
    }

    public function hash(#[\SensitiveParameter] string $password, ?int $saltRounds = null): string
    {
        $salt = random_bytes(16);

        return self::PREFIX.bin2hex($salt).'$'.$this->derive($password, $salt);
    }

    public function compare(#[\SensitiveParameter] string $password, #[\SensitiveParameter] string $passwordHash): bool
    {
        if (preg_match('~^\\$scrypt\\$32768\\$8\\$3\\$([a-f0-9]{32})\\$([a-f0-9]{64})$~D', $passwordHash, $m)) {
            $salt = hex2bin($m[1]);

            return $salt !== false && hash_equals($m[2], $this->derive($password, $salt));
        }

        return preg_match('~^\\$2[aby]\\$(?:0[4-9]|1[0-6])\\$[./A-Za-z0-9]{53}$~D', $passwordHash) === 1 && password_verify($password, $passwordHash);
    }
}
