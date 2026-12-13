<?php

declare(strict_types=1);

namespace Molecule\AI;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use Illuminate\Support\Str;

final readonly class Local implements ChatProvider
{
    public const string DEFAULT_BASE_URL = 'http://localhost:11434/v1';

    public const string DEFAULT_MODEL = 'llama3.1';

    public const int DEFAULT_MAX_TOKENS = 4096;

    public string $name;

    private ClientInterface $http;

    private string $apiKey;

    private string $defaultModel;

    private int $maxTokens;

    private string $baseUrl;

    /**
     * @param  (\Closure(array<string,mixed>):void)|null  $onRateLimit
     * @param  (\Closure(int):void)|null  $sleep
     * @param  (\Closure():int)|null  $jitter
     */
    public function __construct(
        ?ClientInterface $http = null,
        ?string $apiKey = null,
        ?string $baseUrl = null,
        ?string $model = null,
        private ?\Closure $onRateLimit = null,
        private ?\Closure $sleep = null,
        private ?\Closure $jitter = null,
    ) {
        $this->name = 'local';
        $this->http = $http ?? new Client;
        $this->apiKey = $apiKey ?? (string) (getenv('LOCAL_AI_API_KEY') ?: '');
        $this->defaultModel = $model ?? (string) (getenv('LOCAL_AI_MODEL') ?: self::DEFAULT_MODEL);
        $this->maxTokens = self::DEFAULT_MAX_TOKENS;
        $this->baseUrl = $baseUrl
            ?? (getenv('LOCAL_AI_BASE_URL') ?: null)
            ?? (getenv('OLLAMA_BASE_URL') ?: null)
            ?? self::DEFAULT_BASE_URL;
    }

    public function chat(array $params): iterable
    {
        $model = (string) ($params['model'] ?? $this->defaultModel);
        $maxTokens = is_int($params['maxTokens'] ?? null) ? $params['maxTokens'] : $this->maxTokens;
        $useStream = ($params['stream'] ?? true) !== false;

        $messages = OpenAIChatCodec::formatMessages(
            is_array($params['messages'] ?? null) ? array_values($params['messages']) : [],
            is_string($params['system'] ?? null) ? $params['system'] : null,
            ['stringifySystemBlocks' => true],
        );

        $body = is_array($params['extraBody'] ?? null) ? $params['extraBody'] : [];
        if (! empty($params['endUserId'])) {
            $body['user'] = $params['endUserId'];
        }
        $body['model'] = $model;
        $body['messages'] = $messages;
        $body['max_tokens'] = $maxTokens;
        $body['stream'] = $useStream;
        unset($body['tools'], $body['tool_choice'], $body['stream_options'], $body['max_completion_tokens']);

        if (array_key_exists('temperature', $params) && $params['temperature'] !== null) {
            $body['temperature'] = $params['temperature'];
        }
        if (is_array($params['stop'] ?? null) && $params['stop'] !== []) {
            $body['stop'] = array_slice(array_values($params['stop']), 0, 4);
        }
        if (! empty($params['thinking']['effort'])) {
            $body['reasoning_effort'] = $params['thinking']['effort'];
        }
        $tools = is_array($params['tools'] ?? null) ? OpenAIChatCodec::formatTools(array_values($params['tools'])) : [];
        if ($tools !== []) {
            $body['tools'] = $tools;
            $choice = $params['toolChoice'] ?? null;
            if ($choice === 'required') {
                $body['tool_choice'] = 'required';
            } elseif (is_array($choice) && ($choice['type'] ?? null) === 'tool') {
                $body['tool_choice'] = ['type' => 'function', 'function' => ['name' => $choice['name']]];
            }
        }
        if ($useStream) {
            $body['stream_options'] = ['include_usage' => true];
        }

        $requestId = is_string($params['requestId'] ?? null) ? $params['requestId'] : (string) Str::uuid();
        $meta = ['requestId' => $requestId, 'endpoint' => $this->baseUrl];
        $endUserId = is_string($params['endUserId'] ?? null) ? $params['endUserId'] : null;

        $headers = ['Content-Type' => 'application/json', 'X-Mol-Request-Id' => $requestId];
        if ($this->apiKey !== '') {
            $headers['Authorization'] = 'Bearer '.$this->apiKey;
        }
        $url = $this->baseUrl.'/chat/completions';

        $res = OpenAIChatCodec::requestWithRetries($this->http, $url, $headers, $body, $useStream, $this->name, $model, [
            'readRetryBody' => false,
            'onRateLimit' => $this->onRateLimit,
            'sleep' => $this->sleep,
            'jitter' => $this->jitter,
        ]);

        if ($res['transportError'] || $res['response'] === null) {
            yield ['type' => 'error', 'message' => 'AI service error. Please try again.', 'errorKey' => 'ai.error.apiError'];

            return;
        }
        $response = $res['response'];
        $status = $response->getStatusCode();
        if ($status < 200 || $status >= 300) {
            try {
                $errorBody = $response->getBody()->getContents();
            } catch (\RuntimeException) {
                $errorBody = '';
            }
            $detail = "HTTP {$status}";
            $parsed = json_decode($errorBody, true);
            if (is_array($parsed) && is_string($parsed['error']['message'] ?? null) && $parsed['error']['message'] !== '') {
                $detail = $parsed['error']['message'];
            } elseif (json_last_error() !== JSON_ERROR_NONE && strlen($errorBody) > 0 && strlen($errorBody) < 200) {
                $detail = $errorBody;
            }
            $msg = match (true) {
                $status === 429 => 'AI rate limit exceeded. Please try again shortly.',
                $status === 401 || $status === 403 => 'AI service configuration error.',
                $status === 404 => 'Local AI endpoint or model not found. Is the server running and the model pulled?',
                $status === 400 && preg_match('/context.*length|maximum context|too many tokens|prompt is too long/i', $detail) === 1 => "Conversation too long for the model's context window.",
                $status === 400 => 'AI request was invalid — check the model and request parameters.',
                $status === 503 || $status === 502 => 'AI service is temporarily overloaded. Please try again in a moment.',
                default => 'AI service error. Please try again.',
            };
            yield ['type' => 'error', 'message' => $msg, 'errorKey' => 'ai.error.apiError'];

            return;
        }

        $trace = $response->getHeaderLine('x-request-id') ?: $response->getHeaderLine('request-id');
        if ($trace !== '') {
            $meta['traceId'] = $trace;
        }
        if (! $useStream) {
            try {
                $data = json_decode($response->getBody()->getContents(), true, flags: JSON_THROW_ON_ERROR);
            } catch (\RuntimeException|\JsonException) {
                yield ['type' => 'error', 'message' => 'AI service error. Please try again.', 'errorKey' => 'ai.error.apiError'];

                return;
            }
            yield from OpenAIChatCodec::parseNonStreaming(is_array($data) ? $data : [], [
                'reasoningFallback' => true,
                'provider' => $meta,
            ]);

            return;
        }

        try {
            yield from OpenAIChatCodec::parseStream($response->getBody(), $meta, $endUserId, [
                'reasoningFallback' => true,
            ]);
        } catch (\RuntimeException) {
            yield ['type' => 'error', 'message' => 'AI service error. Please try again.', 'errorKey' => 'ai.error.apiError'];
        } finally {
            $response->getBody()->close();
        }
    }
}
