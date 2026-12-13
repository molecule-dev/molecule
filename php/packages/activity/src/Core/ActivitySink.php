<?php

declare(strict_types=1);

namespace Molecule\Core;

interface ActivitySink
{
    /** @param array<string,mixed> $event */
    public function record(array $event): void;
}
