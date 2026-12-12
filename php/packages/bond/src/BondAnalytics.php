<?php

declare(strict_types=1);

namespace Molecule;

final readonly class BondAnalytics
{
    public function __construct(private Bonds $registry) {}

    /** @param array<string,mixed> $user */
    public function identify(array $user): void
    {
        $this->registry->get('analytics')?->identify($user);
    }

    /** @param array<string,mixed> $event */
    public function track(array $event): void
    {
        $this->registry->get('analytics')?->track($event);
    }

    /** @param array<string,mixed> $page */
    public function page(array $page): void
    {
        $this->registry->get('analytics')?->page($page);
    }
}
