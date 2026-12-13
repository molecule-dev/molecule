<?php

declare(strict_types=1);

namespace Molecule\Core;

use Molecule\Bonds;

final readonly class Staging
{
    public function __construct(private Bonds $bonds) {}

    public function setProvider(object $provider): void
    {
        $this->bonds->bond('staging', $provider);
    }

    public function getProvider(): ?object
    {
        return $this->bonds->get('staging');
    }

    public function hasProvider(): bool
    {
        return $this->bonds->isBonded('staging');
    }

    public static function branchToSlug(string $branch, int $maxLength = 40): string
    {
        $branch = preg_replace('~^refs/heads/~', '', mb_strtolower($branch)) ?? '';
        $slug = trim(preg_replace('/[^a-z0-9]+/', '-', $branch) ?? '', '-');

        return rtrim(substr($slug, 0, $maxLength), '-');
    }
}
