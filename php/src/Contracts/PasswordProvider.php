<?php

declare(strict_types=1);

namespace Molecule\Contracts;

interface PasswordProvider
{
    public function hash(string $password, ?int $saltRounds = null): string;

    public function compare(string $password, string $passwordHash): bool;
}
