<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\ClientInterface;
use RuntimeException;

final readonly class LayaDecisions
{
    public const string DEFAULT_URL = 'http://localhost:8000';

    public string $name;

    private string $baseUrl;

    private ?string $apiKey;

    private ?string $model;

    /** @var (callable():array<string,string>)|null */
    private mixed $headers;

    /** @var (callable(int):void)|null */
    private mixed $sleepMs;

    /** @param array<string,mixed> $config */
    public function __construct(array $config = [], private ?ClientInterface $client = null)
    {
        $this->name = 'laya';
        $this->baseUrl = rtrim((string) (($config['baseUrl'] ?? null) ?: (getenv('LAYA_URL') ?: self::DEFAULT_URL)), '/');
        $key = $config['apiKey'] ?? (getenv('LAYA_API_KEY') ?: null);
        $this->apiKey = is_string($key) && $key !== '' ? $key : null;
        $this->model = is_string($config['model'] ?? null) && $config['model'] !== '' ? $config['model'] : null;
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
            throw new RuntimeException('ai-decisions-laya: Laya reads text only, so `images` is not supported. Bond @molecule/api-ai-decisions-intern-decision or @molecule/api-ai-decisions-llm (over a vision model) to ask about images.');
        }
        $model = is_string($input['model'] ?? null) && $input['model'] !== '' ? $input['model'] : $this->model;
        $payload = [];
        if ($model !== null) {
            $payload['model'] = $model;
        }
        $payload['state'] = $input['state'];
        $payload['questions'] = SystemOneWire::toWireQuestions($questions);

        $body = SystemOneWire::post(
            $this->client,
            $this->baseUrl.'/v1/systemone',
            $this->apiKey,
            $this->headers,
            $payload,
            'Laya',
            sleepMs: $this->sleepMs,
        );

        return SystemOneWire::fromWireResponse($questions, $body, isset($input['minConfidence']) ? (float) $input['minConfidence'] : null);
    }
}
