<?php

declare(strict_types=1);

namespace Molecule\AI;

use Molecule\Core\AI;
use Molecule\Core\AIImageGeneration;
use Throwable;

final readonly class ImagePipeline
{
    private const string SYSTEM = 'You are an expert prompt engineer for AI image generators. Rewrite the user-supplied prompt so it produces a more striking image. Keep the subject identical; add concrete composition, lighting, lens and material direction. Respond with ONLY the rewritten prompt, no preamble.';

    public function __construct(private AI $ai, private AIImageGeneration $images) {}

    public static function applyStyleToPrompt(string $prompt, ?string $modifier = null): string
    {
        $modifier = trim($modifier ?? '');

        return $modifier === '' ? $prompt : $prompt.', '.$modifier;
    }

    public static function defaultResolveModel(?string $model, string $provider): ?string
    {
        if ($model === null || $model === '') {
            return null;
        }
        if (str_starts_with($model, 'gpt-image') || str_starts_with($model, 'dall-e')) {
            return $model;
        }
        if ($provider !== 'openai') {
            return null;
        }

        return $model === 'reverie-print' ? 'dall-e-3' : 'gpt-image-1';
    }

    /** @param array<string,mixed> $options
     * @return array{imageUrl:?string,revisedPrompt:?string,status:string,error:?string} */
    public function runImageGeneration(array $options): array
    {
        $provider = $this->images->getProvider();
        $imageUrl = $revisedPrompt = $error = null;
        $status = 'queued';
        if (! $provider) {
            return compact('imageUrl', 'revisedPrompt', 'status', 'error');
        }
        $prompt = self::applyStyleToPrompt($options['prompt'], $options['stylePromptModifier'] ?? null);
        $resolve = $options['resolveModel'] ?? self::defaultResolveModel(...);
        $model = $resolve($options['model'] ?? null, $options['provider'] ?? 'openai');
        $params = ['prompt' => $prompt, 'size' => $options['size'] ?? '1024x1024', 'style' => $options['style'] ?? 'natural'];
        if ($model !== null) {
            $params['model'] = $model;
        }
        try {
            if (! is_callable([$provider, 'generate'])) {
                throw new \LogicException('Image provider does not implement generate.');
            }
            $first = $provider->generate($params)['images'][0] ?? [];
            $imageUrl = $first['url'] ?? (! empty($first['base64']) ? 'data:image/png;base64,'.$first['base64'] : null);
            $revisedPrompt = $first['revisedPrompt'] ?? null;
            $status = $imageUrl ? 'succeeded' : 'failed';
            if (! $imageUrl) {
                $error = 'Provider returned no image';
            }
        } catch (Throwable $e) {
            $status = 'failed';
            $error = $e->getMessage();
        }

        return compact('imageUrl', 'revisedPrompt', 'status', 'error');
    }

    /** @param array<string,mixed> $options
     * @return array{text:string,enhanced:bool} */
    public function enhancePrompt(array $options): array
    {
        $provider = (! empty($options['providerName']) ? $this->ai->getProviderByName($options['providerName']) : null) ?? $this->ai->getProvider();
        $fallback = ['text' => $options['prompt'], 'enhanced' => false];
        if (! $provider) {
            return $fallback;
        }
        $text = '';
        try {
            if (! is_callable([$provider, 'chat'])) {
                return $fallback;
            }
            foreach ($provider->chat(['maxTokens' => $options['maxTokens'] ?? 600, 'temperature' => $options['temperature'] ?? 0.7, 'system' => $options['system'] ?? self::SYSTEM, 'messages' => [['role' => 'user', 'content' => $options['prompt']]]]) as $event) {
                if ($event['type'] === 'error') {
                    return $fallback;
                }
                if ($event['type'] === 'text') {
                    $text .= $event['content'] ?? $event['text'] ?? '';
                }
            }
        } catch (Throwable) {
            return $fallback;
        }

        return trim($text) === '' ? $fallback : ['text' => trim($text), 'enhanced' => true];
    }
}
