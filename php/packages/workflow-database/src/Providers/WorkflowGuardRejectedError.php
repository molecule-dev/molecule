<?php

declare(strict_types=1);

namespace Molecule\Providers;

use RuntimeException;

final class WorkflowGuardRejectedError extends RuntimeException
{
    public function __construct(
        public readonly string $instanceId,
        public readonly string $action,
        public readonly string $guard,
    ) {
        parent::__construct("Transition '{$action}' on instance '{$instanceId}' was blocked by guard '{$guard}'");
    }
}
