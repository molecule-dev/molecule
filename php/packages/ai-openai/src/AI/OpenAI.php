<?php

declare(strict_types=1);

namespace Molecule\AI;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use Illuminate\Support\Str;
use InvalidArgumentException;

final readonly class OpenAI implements ChatProvider
{
    public const string DEFAULT_BASE_URL = 'https://api.openai.com';

    public const string DEFAULT_MODEL = 'gpt-6-luna';

    /** @var list<string> */
    private const array QUOTA_CODES = [
        'insufficient_quota',
        'credit_balance_exhausted',
        'organization_spend_limit_exceeded',
        'project_spend_limit_exceeded',
        'organization_usage_limit_exceeded',
    ];

    public string $name;

    private ClientInterface $http;

    private string $apiKey;

    private string $defaultModel;

    private int $maxTokens;

    private string $baseUrl;

    private string $api;

    private string $quotaSemantics;

    /**
     * @param  (\Closure(array<string,mixed>):void)|null  $onRateLimit
     * @param  (\Closure(int):void)|null  $sleep
     * @param  (\Closure():int)|null  $jitter
     */
    public function __construct(
        ?ClientInterface $http = null,
        ?string $apiKey = null,
        ?string $baseUrl = null,
        ?string $defaultModel = null,
        int $maxTokens = 4096,
        ?string $api = null,
        ?string $quotaSemantics = null,
        private ?\Closure $onRateLimit = null,
        private ?\Closure $sleep = null,
        private ?\Closure $jitter = null,
    ) {
        $this->name = 'openai';
        $this->http = $http ?? new Client;
        $this->apiKey = $apiKey ?? (string) (getenv('OPENAI_API_KEY') ?: '');
        $this->defaultModel = $defaultModel ?? self::DEFAULT_MODEL;
        $this->maxTokens = $maxTokens;
        $envBase = getenv('OPENAI_BASE_URL') ?: null;
        $this->baseUrl = $baseUrl ?? ($envBase ?: self::DEFAULT_BASE_URL);
        $host = OpenAIChatCodec::normalizedHostname($this->baseUrl);
        $this->api = $api ?? ($host === 'api.openai.com' ? 'responses' : 'chat-completions');
        $this->quotaSemantics = $quotaSemantics ?? ($host === 'api.openai.com' || ($host !== null && str_ends_with($host, '.openai.azure.com')) ? 'openai' : 'retryable');

        $usingCustom = ($baseUrl !== null && $baseUrl !== '') || $envBase !== null;
        if ($this->apiKey === '' && ! $usingCustom) {
            throw new InvalidArgumentException('OPENAI_API_KEY is not set. Add it to your environment to use the OpenAI AI provider.');
        }
    }

    public function chat(array $params): iterable
    {
        $model = (string) ($params['model'] ?? $this->defaultModel);
        $maxTokens = is_int($params['maxTokens'] ?? null) ? $params['maxTokens'] : $this->maxTokens;
        $useStream = ($params['stream'] ?? true) !== false;
        $isResponses = $this->api === 'responses';

        $body = $isResponses
            ? ResponsesApiCodec::buildBody($params, $model, $maxTokens, $useStream)
            : $this->buildChatBody($params, $model, $maxTokens, $useStream);
        $path = $isResponses ? '/v1/responses' : '/v1/chat/completions';
        $url = $this->baseUrl.$path;

        $requestId = is_string($params['requestId'] ?? null) ? $params['requestId'] : (string) Str::uuid();
        $meta = ['requestId' => $requestId, 'endpoint' => $url];
        $endUserId = is_string($params['endUserId'] ?? null) ? $params['endUserId'] : null;

        $headers = ['Content-Type' => 'application/json', 'X-Mol-Request-Id' => $requestId];
        if ($this->apiKey !== '') {
            $headers['Authorization'] = 'Bearer '.$this->apiKey;
        }

        $quotaSemantics = $this->quotaSemantics;
        $res = OpenAIChatCodec::requestWithRetries($this->http, $url, $headers, $body, $useStream, $this->name, $model, [
            'allowRedirects' => false,
            'codeFirst' => true,
            'isQuotaExhausted' => static fn (int $st, array $u): bool => $quotaSemantics === 'openai' && $st === 429 && in_array($u['type'] ?? '', self::QUOTA_CODES, true),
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
            $errorBody = $res['rejectedBody'] ?? '';
            if ($res['rejectedBody'] === null) {
                try {
                    $errorBody = $response->getBody()->getContents();
                } catch (\RuntimeException) {
                    $errorBody = '';
                }
            }
            $detail = "HTTP {$status}";
            $parsed = json_decode($errorBody, true);
            if (is_array($parsed) && is_string($parsed['error']['message'] ?? null) && $parsed['error']['message'] !== '') {
                $detail = $parsed['error']['message'];
            } elseif (json_last_error() !== JSON_ERROR_NONE && strlen($errorBody) > 0 && strlen($errorBody) < 200) {
                $detail = $errorBody;
            }
            $upstream = OpenAIChatCodec::parseUpstreamError($errorBody, codeFirst: true);
            $quota = $this->quotaSemantics === 'openai' && $status === 429 && in_array($upstream['type'] ?? '', self::QUOTA_CODES, true);
            $msg = match (true) {
                $quota => 'AI service is unavailable right now. Please try again later.',
                $status === 429 => 'AI rate limit exceeded. Please try again shortly.',
                $status === 401 => 'AI service configuration error.',
                $status === 400 && preg_match('/context.*length|maximum context|too many tokens|prompt is too long/i', $detail) === 1 => "Conversation too long for the model's context window.",
                $status === 400 => 'AI request was invalid — check the model and request parameters.',
                $status === 503 || $status === 502 => 'AI service is temporarily overloaded. Please try again in a moment.',
                default => 'AI service error. Please try again.',
            };
            yield ['type' => 'error', 'message' => $msg, 'errorKey' => 'ai.error.apiError'];

            return;
        }

        if (! $useStream) {
            try {
                $data = json_decode($response->getBody()->getContents(), true, flags: JSON_THROW_ON_ERROR);
            } catch (\RuntimeException|\JsonException) {
                yield ['type' => 'error', 'message' => 'AI service error. Please try again.', 'errorKey' => 'ai.error.apiError'];

                return;
            }
            $arr = is_array($data) ? $data : [];
            yield from $isResponses
                ? ResponsesApiCodec::parseNonStreaming($arr, $model)
                : OpenAIChatCodec::parseNonStreaming($arr);

            return;
        }

        $trace = $response->getHeaderLine('x-request-id') ?: $response->getHeaderLine('request-id');
        if ($trace !== '') {
            $meta['traceId'] = $trace;
        }
        try {
            yield from $isResponses
                ? ResponsesApiCodec::parseStream($response->getBody(), $model, $meta, $endUserId)
                : OpenAIChatCodec::parseStream($response->getBody(), $meta, $endUserId);
        } catch (\RuntimeException) {
            yield ['type' => 'error', 'message' => 'AI service error. Please try again.', 'errorKey' => 'ai.error.apiError'];
        } finally {
            $response->getBody()->close();
        }
    }

    /**
     * @param  array<string,mixed>  $params
     * @return array<string,mixed>
     */
    private function buildChatBody(array $params, string $model, int $maxTokens, bool $useStream): array
    {
        $messages = OpenAIChatCodec::formatMessages(
            is_array($params['messages'] ?? null) ? array_values($params['messages']) : [],
            is_string($params['system'] ?? null) ? $params['system'] : null,
            ['stringifySystemBlocks' => true],
        );
        $body = is_array($params['extraBody'] ?? null) ? $params['extraBody'] : [];
        if (! empty($params['endUserId'])) {
            $body['safety_identifier'] = $params['endUserId'];
        }
        $body['model'] = $model;
        $body['messages'] = $messages;
        $body['max_completion_tokens'] = $maxTokens;
        if (array_key_exists('temperature', $params) && $params['temperature'] !== null) {
            $body['temperature'] = $params['temperature'];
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
            $body['stream'] = true;
            $body['stream_options'] = ['include_usage' => true];
        }

        return $body;
    }
}
