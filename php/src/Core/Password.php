<?php

declare(strict_types=1);

namespace Molecule\Core;

use Molecule\Bonds;
use Molecule\Contracts\PasswordProvider;

final readonly class Password
{
    public function __construct(private Bonds $bonds)
    {
        $bonds->expectBond('password');
    }

    public function setProvider(PasswordProvider $provider): void
    {
        $this->bonds->bond('password', $provider);
    }

    public function getProvider(): PasswordProvider
    {
        return $this->bonds->require('password');
    }

    public function hasProvider(): bool
    {
        return $this->bonds->isBonded('password');
    }

    public function hash(string $password, ?int $saltRounds = null): string
    {
        return $this->getProvider()->hash($password, $saltRounds ?? min(16, max(10, (int) env('SALT_ROUNDS') ?: 12)));
    }

    public function compare(string $password, string $passwordHash): bool
    {
        return $this->getProvider()->compare($password, $passwordHash);
    }
}
