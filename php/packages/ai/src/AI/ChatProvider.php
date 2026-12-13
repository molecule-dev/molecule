<?php

declare(strict_types=1);

namespace Molecule\AI;

interface ChatProvider
{
    /** @param array<string,mixed> $params
     * @return iterable<array<string,mixed>> */
    public function chat(array $params): iterable;
}
