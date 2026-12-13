<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\ClientInterface;
use RuntimeException;

final readonly class KevDecisions
{
    public const string DEFAULT_URL = 'http://localhost:8008';

    public const string DEFAULT_MODEL = 'kev-latest';

    public const int DEFAULT_MAX_OPTIONS = 255;

    public const int DEFAULT_TIMEOUT_MS = 120000;

    public string $name;

    private string $baseUrl;

    private ?string $apiKey;

    private string $model;

    private int $maxOptions;

    private int $timeoutMs;

    /** @var (callable():array<string,string>)|null */
    private mixed $headers;

    /** @var (callable(int):void)|null */
    private mixed $sleepMs;

    /** @param array<string,mixed> $config */
    public function __construct(array $config = [], private ?ClientInterface $client = null)
    {
        $this->name = 'kev';
        $this->baseUrl = rtrim((string) (($config['baseUrl'] ?? null) ?: (getenv('KEV_URL') ?: self::DEFAULT_URL)), '/');
        $key = $config['apiKey'] ?? (getenv('KEV_API_KEY') ?: null);
        $this->apiKey = is_string($key) && $key !== '' ? $key : null;
        $this->model = (string) (($config['model'] ?? null) ?: self::DEFAULT_MODEL);
        $this->maxOptions = is_int($config['maxOptions'] ?? null) ? $config['maxOptions'] : self::DEFAULT_MAX_OPTIONS;
        $this->timeoutMs = is_int($config['timeoutMs'] ?? null) ? $config['timeoutMs'] : self::DEFAULT_TIMEOUT_MS;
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
            throw new RuntimeException('ai-decisions-kev: Kev reads text only, so `images` is not supported. Bond @molecule/api-ai-decisions-intern-decision or @molecule/api-ai-decisions-llm (over a vision model) to ask about images.');
        }
        $this->checkLimits($questions);
        $payload = [
            'model' => (string) (($input['model'] ?? null) ?: $this->model),
            'state' => $input['state'],
            'questions' => SystemOneWire::toWireQuestions($questions),
        ];
        $body = SystemOneWire::post(
            $this->client,
            $this->baseUrl.'/v1/systemone',
            $this->apiKey,
            $this->headers,
            $payload,
            'Kev',
            sleepMs: $this->sleepMs,
            timeoutMs: $this->timeoutMs,
        );

        return SystemOneWire::fromWireResponse($questions, $body, isset($input['minConfidence']) ? (float) $input['minConfidence'] : null);
    }

    /** @param array<string,array<string,mixed>> $questions */
    private function checkLimits(array $questions): void
    {
        $dash = mb_chr(0x2013, 'UTF-8');
        foreach ($questions as $id => $q) {
            $type = (string) ($q['type'] ?? '');
            if ($type === 'choice') {
                $count = is_array($q['criteria'] ?? null) ? count($q['criteria']) : 0;
                if ($count < 1 || $count > $this->maxOptions) {
                    throw new RuntimeException("ai-decisions-kev: question \"{$id}\" has {$count} options; Kev answers 1{$dash}{$this->maxOptions}. Shortlist the options first, or split the question.");
                }
            } elseif ($type === 'score') {
                $count = is_array($q['criteria'] ?? null) ? count($q['criteria']) : 0;
                if ($count < 1 || $count > $this->maxOptions) {
                    throw new RuntimeException("ai-decisions-kev: question \"{$id}\" has {$count} score levels; Kev answers 1{$dash}{$this->maxOptions}.");
                }
            }
        }
    }
}
