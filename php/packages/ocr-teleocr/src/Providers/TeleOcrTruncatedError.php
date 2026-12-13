<?php

declare(strict_types=1);

namespace Molecule\Providers;

use RuntimeException;

final class TeleOcrTruncatedError extends RuntimeException
{
    public function __construct(
        public readonly string $partialText,
        public readonly int $maxOutputTokens,
    ) {
        parent::__construct(
            "TeleOCR output reached the {$maxOutputTokens}-token limit; the transcription is truncated."
        );
    }
}
