<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\ClientInterface;
use RuntimeException;

final readonly class JevDecisions
{
    public const string DEFAULT_URL = 'https://api.typesafe.ai';

    public const string DEFAULT_MODEL = 'jev-latest';

    public string $name;

    private string $baseUrl;

    private ?string $apiKey;

    private string $model;

    /** @var (callable():array<string,string>)|null */
    private mixed $headers;

    /** @var (callable(int):void)|null */
    private mixed $sleepMs;

    /** @param array<string,mixed> $config */
    public function __construct(array $config = [], private ?ClientInterface $client = null)
    {
        $this->name = 'jev';
        $this->baseUrl = rtrim((string) (($config['baseUrl'] ?? null) ?: (getenv('TYPESAFE_BASE_URL') ?: self::DEFAULT_URL)), '/');
        $key = $config['apiKey'] ?? (getenv('TYPESAFE_API_KEY') ?: null);
        $this->apiKey = is_string($key) && $key !== '' ? $key : null;
        $this->model = (string) ($config['model'] ?? self::DEFAULT_MODEL);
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
        if (! empty($input['images'])) {
            throw new RuntimeException('ai-decisions-jev: Jev reads text only, so `images` is not supported. Bond @molecule/api-ai-decisions-intern-decision or @molecule/api-ai-decisions-llm (over a vision model) to ask about images.');
        }
        if ($this->apiKey === null) {
            throw new RuntimeException('ai-decisions-jev: TYPESAFE_API_KEY is not set. Create a key at typesafe.ai, or bond @molecule/api-ai-decisions-laya to self-host.');
        }
        $payload = [
            'model' => (string) ($input['model'] ?? $this->model),
            'state' => $input['state'],
            'questions' => SystemOneWire::toWireQuestions($questions),
        ];
        $body = SystemOneWire::post($this->client, $this->baseUrl.'/v1/systemone', $this->apiKey, $this->headers, $payload, 'Jev', sleepMs: $this->sleepMs);

        return SystemOneWire::fromWireResponse($questions, $body, isset($input['minConfidence']) ? (float) $input['minConfidence'] : null);
    }
}
