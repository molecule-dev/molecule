<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class Ocr extends OptionalService
{
    protected function category(): string
    {
        return 'ocr';
    }

    protected function missing(): string
    {
        return 'OCR provider not configured. Bond an ocr provider first (e.g. @molecule/api-ocr-llm).';
    }
}
