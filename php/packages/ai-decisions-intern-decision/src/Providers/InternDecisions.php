<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\ClientInterface;
use RuntimeException;

final readonly class InternDecisions
{
    public const string DEFAULT_URL = 'http://127.0.0.1:7860';

    public const int MAX_QUESTIONS = 16;

    public const int MAX_OPTIONS = 62;

    public const int MAX_IMAGES = 8;

    public const int MAX_IMAGE_BYTES = 12 * 1024 * 1024;

    public const int MAX_TOTAL_IMAGE_BYTES = 32 * 1024 * 1024;

    /** @var list<string> */
    public const array IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];

    public string $name;

    private string $baseUrl;

    private ?string $apiKey;

    /** @var (callable():array<string,string>)|null */
    private mixed $headers;

    /** @var (callable(int):void)|null */
    private mixed $sleepMs;

    /** @param array<string,mixed> $config */
    public function __construct(array $config = [], private ?ClientInterface $client = null)
    {
        $this->name = 'intern-decision';
        $this->baseUrl = rtrim((string) (($config['baseUrl'] ?? null) ?: (getenv('INTERN_DECISION_URL') ?: self::DEFAULT_URL)), '/');
        $key = $config['apiKey'] ?? (getenv('INTERN_DECISION_API_KEY') ?: null);
        $this->apiKey = is_string($key) && $key !== '' ? $key : null;
        $this->headers = is_callable($config['headers'] ?? null) ? $config['headers'] : null;
        $this->sleepMs = is_callable($config['sleepMs'] ?? null) ? $config['sleepMs'] : null;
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
        $images = is_array($input['images'] ?? null) ? array_values($input['images']) : [];
        if (count($questions) > self::MAX_QUESTIONS) {
            throw new RuntimeException('ai-decisions-intern-decision: '.count($questions).' questions passed; Intern-Decision answers at most '.self::MAX_QUESTIONS.' per request. Split them across calls.');
        }
        foreach ($questions as $id => $q) {
            if (($q['type'] ?? null) === 'yesNo') {
                continue;
            }
            $options = is_array($q['criteria'] ?? null) ? count($q['criteria']) : 0;
            if ($options < 1 || $options > self::MAX_OPTIONS) {
                throw new RuntimeException("ai-decisions-intern-decision: question \"{$id}\" has {$options} options; Intern-Decision answers 1–".self::MAX_OPTIONS.'.');
            }
        }
        if (count($images) > self::MAX_IMAGES) {
            throw new RuntimeException('ai-decisions-intern-decision: '.count($images).' images passed; the service accepts at most '.self::MAX_IMAGES.'.');
        }
        $total = 0;
        foreach ($images as $image) {
            $mime = (string) ($image['mimeType'] ?? '');
            if (! in_array($mime, self::IMAGE_TYPES, true)) {
                throw new RuntimeException("ai-decisions-intern-decision: image type \"{$mime}\" is not supported; use ".implode(', ', self::IMAGE_TYPES).'.');
            }
            $bytes = SystemOneWire::base64Bytes((string) ($image['data'] ?? ''));
            if ($bytes < 1 || $bytes > self::MAX_IMAGE_BYTES) {
                throw new RuntimeException("ai-decisions-intern-decision: each image must be 1 byte to 12 MB (got {$bytes} bytes).");
            }
            $total += $bytes;
        }
        if ($total > self::MAX_TOTAL_IMAGE_BYTES) {
            throw new RuntimeException("ai-decisions-intern-decision: images total {$total} bytes; the service accepts at most 32 MB per request.");
        }
        $payload = [
            'state' => $input['state'],
            'questions' => SystemOneWire::toWireQuestions($questions),
        ];
        if ($images !== []) {
            $payload['images'] = array_map(static fn (array $img): array => ['type' => $img['mimeType'], 'data' => $img['data']], $images);
        }
        $body = SystemOneWire::post($this->client, $this->baseUrl.'/v1/decisions', $this->apiKey, $this->headers, $payload, 'Intern-Decision', sleepMs: $this->sleepMs);

        return SystemOneWire::fromWireResponse($questions, $body, isset($input['minConfidence']) ? (float) $input['minConfidence'] : null);
    }
}
