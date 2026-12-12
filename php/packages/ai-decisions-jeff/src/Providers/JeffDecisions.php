<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\ClientInterface;
use RuntimeException;

final readonly class JeffDecisions
{
    public const string DEFAULT_URL = 'http://localhost:8000';

    public const string DEFAULT_MODEL = 'jeff-latest';

    public const int DEFAULT_MAX_OPTIONS = 26;

    public const int MAX_IMAGES = 4;

    /** @var list<string> */
    public const array IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'];

    public string $name;

    private string $baseUrl;

    private ?string $apiKey;

    private string $model;

    private int $maxOptions;

    /** @var (callable():array<string,string>)|null */
    private mixed $headers;

    /** @var (callable(int):void)|null */
    private mixed $sleepMs;

    /** @param array<string,mixed> $config */
    public function __construct(array $config = [], private ?ClientInterface $client = null)
    {
        $this->name = 'jeff';
        $this->baseUrl = rtrim((string) (($config['baseUrl'] ?? null) ?: (getenv('JEFF_URL') ?: self::DEFAULT_URL)), '/');
        $key = $config['apiKey'] ?? (getenv('JEFF_API_KEY') ?: null);
        $this->apiKey = is_string($key) && $key !== '' ? $key : null;
        $this->model = (string) (($config['model'] ?? null) ?: self::DEFAULT_MODEL);
        $this->maxOptions = (int) ($config['maxOptions'] ?? self::DEFAULT_MAX_OPTIONS);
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
        foreach ($questions as $id => $q) {
            $count = is_array($q['criteria'] ?? null) ? count($q['criteria']) : 0;
            if (($q['type'] ?? null) === 'choice' && ($count < 1 || $count > $this->maxOptions)) {
                throw new RuntimeException("ai-decisions-jeff: question \"{$id}\" has {$count} options; Jeff answers 1–{$this->maxOptions}. Shortlist the options first, or split the question.");
            }
            if (($q['type'] ?? null) === 'score' && ($count < 2 || $count > 10)) {
                throw new RuntimeException("ai-decisions-jeff: question \"{$id}\" has {$count} score levels; Jeff answers 2–10.");
            }
        }
        if (count($images) > self::MAX_IMAGES) {
            throw new RuntimeException('ai-decisions-jeff: '.count($images).' images passed; jeff-serve accepts at most '.self::MAX_IMAGES.'.');
        }
        foreach ($images as $image) {
            $mime = (string) ($image['mimeType'] ?? '');
            if (! in_array($mime, self::IMAGE_TYPES, true)) {
                throw new RuntimeException("ai-decisions-jeff: image type \"{$mime}\" is not supported; use ".implode(', ', self::IMAGE_TYPES).'.');
            }
        }
        $payload = [
            'model' => (! empty($input['model']) ? (string) $input['model'] : $this->model),
            'state' => $input['state'],
            'questions' => SystemOneWire::toWireQuestions($questions),
        ];
        if ($images !== []) {
            $payload['images'] = array_map(static fn (array $img): string => 'data:'.$img['mimeType'].';base64,'.$img['data'], $images);
        }
        $body = SystemOneWire::post($this->client, $this->baseUrl.'/v1/systemone', $this->apiKey, $this->headers, $payload, 'Jeff', sleepMs: $this->sleepMs);

        return SystemOneWire::fromWireResponse($questions, $body, isset($input['minConfidence']) ? (float) $input['minConfidence'] : null);
    }
}
