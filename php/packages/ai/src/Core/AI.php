<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class AI extends NamedAI
{
    protected function category(): string
    {
        return 'ai';
    }

    protected function missing(): string
    {
        return 'AI provider not configured. Bond an AI provider first.';
    }

    protected function ambiguous(): string
    {
        return 'Multiple named AI providers are bonded and no default was set. Use getProviderByName(name) to select one.';
    }

    /** @param array<string,mixed> $image
     * @return array<string,mixed> */
    public static function estimateImageInputTokens(?object $provider, array $image): array
    {
        $estimate = $provider && is_callable([$provider, 'estimateImageInputTokens']) ? $provider->estimateImageInputTokens($image) : null;
        $bound = $estimate['upperBoundTokens'] ?? null;
        if (($estimate['known'] ?? false) !== true || (! is_int($bound) && ! is_float($bound)) || ! is_finite($bound) || $bound < 0) {
            return ['known' => false];
        }

        return $estimate;
    }
}
