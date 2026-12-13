<?php

declare(strict_types=1);

namespace Molecule\Middleware;

final class InvalidFields extends \InvalidArgumentException
{
    /** @param list<array{field:string,message:string,code:string}> $errors */
    public function __construct(public readonly array $errors)
    {
        parent::__construct('Validation failed');
    }
}
