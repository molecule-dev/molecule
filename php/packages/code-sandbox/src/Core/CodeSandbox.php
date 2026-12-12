<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class CodeSandbox extends OptionalService
{
    protected function category(): string
    {
        return 'code-sandbox';
    }

    protected function missing(): string
    {
        return 'Code sandbox provider not configured. Bond a code-sandbox provider first.';
    }
}
