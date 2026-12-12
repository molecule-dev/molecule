<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Contracts\PasswordProvider;
use RangeException;

final class Bcrypt implements PasswordProvider
{
    public function hash(string $password, ?int $saltRounds = null): string
    {
        if (strlen($password) > 72) {
            throw new RangeException('bcrypt passwords must be at most 72 UTF-8 bytes.');
        }
        $cost = filter_var(env('SALT_ROUNDS'), FILTER_VALIDATE_INT);
        $saltRounds ??= max(10, min(16, $cost ?: 12));
        if ($saltRounds < 4 || $saltRounds > 16) {
            throw new RangeException('Explicit bcrypt cost must be an integer from 4 to 16.');
        }

        return '$2b$'.substr(password_hash($password, PASSWORD_BCRYPT, ['cost' => $saltRounds]), 4);
    }

    public function compare(string $password, string $passwordHash): bool
    {
        return password_verify($password, $passwordHash);
    }
}
