<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\ClientInterface;
use RuntimeException;

final readonly class LiquidD1Decisions
{
    public const string DEFAULT_URL = 'https://api.liquid.ai';

    public const string HOSTED_PATH = '/decisions/v1/systemone';

    public const string SELF_HOSTED_PATH = '/v1/systemone';

    public const string DEFAULT_MODEL = 'd1';

    public const int DEFAULT_TIMEOUT_MS = 30000;

    public const int MAX_IMAGES = 8;

    public const int MIN_SCORE_LEVELS = 2;

    public const int MAX_SCORE_LEVELS = 10;

    /** @var list<string> */
    public const array IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];

    public string $name;

    /** @param array<string,mixed> $config */
    public function __construct(private array $config = [], private ?ClientInterface $client = null)
    {
        $this->name = 'liquid-d1';
    }

    /**
     * @param  array<string,mixed>  $input
     * @return array<string,mixed>
     */
    public function decide(array $input): array
    {
        if (! array_key_exists('state', $input) || $input['state'] === null) {
            throw new RuntimeException('ai-decisions: decide() requires a `state`');
        }
        $questions = is_array($input['questions'] ?? null) ? $input['questions'] : [];
        if ($questions === []) {
            throw new RuntimeException('ai-decisions: decide() requires at least one question');
        }
        $cfg = $this->resolveConfig();
        $model = is_string($input['model'] ?? null) ? $input['model'] : $cfg['model'];
        $images = is_array($input['images'] ?? null) ? array_values($input['images']) : [];
        if ($images !== [] && $model === 'd1:free') {
            throw new RuntimeException("ai-decisions-liquid-d1: model 'd1:free' does not accept images (it is text-only); use model 'd1', or self-host d1-3B with LIQUID_DECISIONS_URL.");
        }
        $this->checkLimits($questions, $images);

        $selfHosted = $cfg['decisionsUrl'] !== '';
        if (! $selfHosted && $cfg['apiKey'] === null) {
            throw new RuntimeException('ai-decisions-liquid-d1: LIQUID_API_KEY is not set. Create a key at console.liquid.ai (Dashboard > API Keys), or set LIQUID_DECISIONS_URL to a llama-server running d1 (llama-server -hf LiquidAI/d1-3B-GGUF:Q8_0) to self-host without a key.');
        }

        $payload = [
            'model' => $model,
            'state' => $input['state'],
            'questions' => SystemOneWire::toWireQuestions($questions),
        ];
        if ($images !== []) {
            $wireImages = [];
            foreach ($images as $image) {
                if (is_array($image)) {
                    $wireImages[] = [
                        'content_type' => (string) ($image['mimeType'] ?? ''),
                        'base64' => (string) ($image['data'] ?? ''),
                    ];
                }
            }
            $payload['images'] = $wireImages;
        }

        $headers = is_callable($this->config['headers'] ?? null) ? $this->config['headers'] : null;
        $sleepMs = is_callable($this->config['sleepMs'] ?? null) ? $this->config['sleepMs'] : null;
        $url = $selfHosted
            ? $cfg['decisionsUrl'].self::SELF_HOSTED_PATH
            : $cfg['baseUrl'].self::HOSTED_PATH;

        $body = SystemOneWire::post(
            $this->client,
            $url,
            $cfg['apiKey'],
            $headers,
            $payload,
            'Liquid d1',
            sleepMs: $sleepMs,
            timeoutMs: $cfg['timeoutMs'],
        );

        return SystemOneWire::fromWireResponse($questions, $body, isset($input['minConfidence']) ? (float) $input['minConfidence'] : null);
    }

    /**
     * @return array{baseUrl:string,decisionsUrl:string,apiKey:?string,model:string,timeoutMs:int}
     */
    private function resolveConfig(): array
    {
        $baseUrl = rtrim((string) (($this->config['baseUrl'] ?? null) ?: (getenv('LIQUID_BASE_URL') ?: self::DEFAULT_URL)), '/');
        $decisionsUrl = rtrim((string) (($this->config['decisionsUrl'] ?? null) ?: (getenv('LIQUID_DECISIONS_URL') ?: '')), '/');
        $key = $this->config['apiKey'] ?? (getenv('LIQUID_API_KEY') ?: null);
        $apiKey = is_string($key) && $key !== '' ? $key : null;
        $model = is_string($this->config['model'] ?? null) ? $this->config['model'] : self::DEFAULT_MODEL;
        $timeoutMs = is_int($this->config['timeoutMs'] ?? null) ? $this->config['timeoutMs'] : self::DEFAULT_TIMEOUT_MS;

        return [
            'baseUrl' => $baseUrl,
            'decisionsUrl' => $decisionsUrl,
            'apiKey' => $apiKey,
            'model' => $model,
            'timeoutMs' => $timeoutMs,
        ];
    }

    /**
     * @param  array<string,array<string,mixed>>  $questions
     * @param  list<mixed>  $images
     */
    private function checkLimits(array $questions, array $images): void
    {
        $dash = mb_chr(0x2013, 'UTF-8');
        foreach ($questions as $id => $q) {
            if (($q['type'] ?? '') !== 'score') {
                continue;
            }
            $levels = is_array($q['criteria'] ?? null) ? count($q['criteria']) : 0;
            if ($levels < self::MIN_SCORE_LEVELS || $levels > self::MAX_SCORE_LEVELS) {
                throw new RuntimeException("ai-decisions-liquid-d1: score question \"{$id}\" has {$levels} levels; d1 answers ".self::MIN_SCORE_LEVELS.$dash.self::MAX_SCORE_LEVELS.', lowest first.');
            }
        }
        if (count($images) > self::MAX_IMAGES) {
            throw new RuntimeException('ai-decisions-liquid-d1: '.count($images).' images passed; the API accepts at most '.self::MAX_IMAGES.'.');
        }
        foreach ($images as $image) {
            if (! is_array($image)) {
                throw new RuntimeException('ai-decisions-liquid-d1: each image needs base64 `data` (no `data:` URL prefix).');
            }
            $mime = (string) ($image['mimeType'] ?? '');
            if (! in_array($mime, self::IMAGE_TYPES, true)) {
                throw new RuntimeException("ai-decisions-liquid-d1: image type \"{$mime}\" is not supported; use ".implode(', ', self::IMAGE_TYPES).'.');
            }
            $data = $image['data'] ?? '';
            if (! is_string($data) || $data === '') {
                throw new RuntimeException('ai-decisions-liquid-d1: each image needs base64 `data` (no `data:` URL prefix).');
            }
        }
    }
}
