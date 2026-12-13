<?php

declare(strict_types=1);

namespace Molecule\Providers;

use RuntimeException;
use Throwable;

final class RolloutAbortedError extends RuntimeException
{
    public readonly string $errorKey;

    public readonly ?string $role;

    public readonly ?string $failed;

    /** @var list<string> */
    public readonly array $rolledBack;

    /** @var list<array{instance:array<string,mixed>,step:string,error:mixed}> */
    public readonly array $rollbackFailures;

    /** @var array<string,mixed>|null */
    public readonly ?array $outcome;

    /**
     * @param  array{role?:?string,failed?:?string,rolledBack?:list<string>,rollbackFailures?:list<array{instance:array<string,mixed>,step:string,error:mixed}>,outcome?:?array<string,mixed>}  $details
     */
    public function __construct(string $message, array $details = [], ?Throwable $previous = null)
    {
        parent::__construct($message, 0, $previous);
        $this->errorKey = 'deploy-rollout.error.aborted';
        $this->role = $details['role'] ?? null;
        $this->failed = $details['failed'] ?? null;
        $this->rolledBack = $details['rolledBack'] ?? [];
        $this->rollbackFailures = $details['rollbackFailures'] ?? [];
        $this->outcome = $details['outcome'] ?? null;
    }
}
