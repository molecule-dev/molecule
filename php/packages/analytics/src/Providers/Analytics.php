<?php

declare(strict_types=1);

namespace Molecule\Providers;

interface Analytics
{
    /** @param array<string,mixed> $user */
    public function identify(array $user): void;

    /** @param array<string,mixed> $event */
    public function track(array $event): void;

    /** @param array<string,mixed> $page */
    public function page(array $page): void;

    /** @param array<string,mixed> $traits */
    public function group(string $groupId, array $traits = []): void;

    public function flush(): void;
}
