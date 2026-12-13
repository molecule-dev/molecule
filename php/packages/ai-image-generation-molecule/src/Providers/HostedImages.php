<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\HostedProvider;
use Molecule\Core\HostedServiceError;

final readonly class HostedImages extends HostedProvider
{
    protected const int TIMEOUT = 120000;

    private const LIMIT = 'Prompts are limited to 2000 characters.';

    private const CHOICES = ['model' => ['gpt-image-1.5', 'gpt-image-1', 'gpt-image-1-mini'], 'size' => ['1024x1024', '1024x1536', '1536x1024'], 'quality' => ['low', 'medium', 'high']];

    /** @param array<string,mixed> $params
     * @return array<mixed> */
    public function generate(array $params): array
    {
        $prompt = $params['prompt'] ?? null;
        if (! is_string($prompt) || trim($prompt) === '') {
            throw new HostedServiceError('The prompt must be non-empty text.', 400);
        }
        $length = $this->length($prompt);
        if ($length > 2000) {
            $this->oversized("The prompt is $length characters. ".self::LIMIT);
        }
        if (array_key_exists('n', $params) && (! is_int($params['n']) || $params['n'] < 1 || $params['n'] > 4)) {
            $this->invalid('"n" must be an integer from 1 to 4.');
        }
        foreach (self::CHOICES as $key => $choices) {
            if (array_key_exists($key, $params) && ! in_array($params[$key], $choices, true)) {
                $reason = $key === 'quality' ? ' — "auto" is not served because it has no published per-image price.' : '.';
                $this->invalid('"'.$key.'" must be one of: '.implode(', ', $choices).$reason);
            }
        }
        $body = [];
        foreach (['prompt', 'n', 'model', 'size', 'quality'] as $key) {
            if (array_key_exists($key, $params)) {
                $body[$key] = $params[$key];
            }
        }
        $data = $this->call('image-generation/generate', $body, 'image-generation', 'image', self::LIMIT);
        if (! is_array($data['images'] ?? null) || ! array_is_list($data['images'])) {
            throw new HostedServiceError('molecule.dev returned a malformed image-generation response.', 502);
        }
        $data['images'] = array_map(static function (array $image) {
            $out = [];
            foreach (['base64', 'revisedPrompt', 'seed'] as $key) {
                if (array_key_exists($key, $image)) {
                    $out[$key] = $image[$key];
                }
            }

            return $out;
        }, $data['images']);

        return $data;
    }
}
