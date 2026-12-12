<?php

declare(strict_types=1);

namespace Molecule\AI;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use Illuminate\Support\Str;
use InvalidArgumentException;

final readonly class DeepSeek implements ChatProvider
{
    public const string DEFAULT_BASE_URL = 'https://api.deepseek.com';

    public const string DEFAULT_COMPLETIONS_PATH = '/v1/chat/completions';

    public const string DEFAULT_MODEL = 'deepseek-flash';

    private const int MAX_STOP_SEQUENCES = 16;

    /** @var list<string> */
    private const array VISION_MODELS = ['deepseek-flash', 'deepseek-v4-flash-vision-exp'];

    /** @var list<string> */
    private const array VISION_MEDIA_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];

    public string $name;

    private ClientInterface $http;

    private string $apiKey;

    private string $defaultModel;

    private int $maxTokens;

    private string $baseUrl;

    private string $completionsPath;

    /** @var array<string,string> */
    private array $modelMap;

    /**
     * @param  array<string,string>  $modelMap
     * @param  (\Closure(array<string,mixed>):void)|null  $onRateLimit
     * @param  (\Closure(int):void)|null  $sleep
     * @param  (\Closure():int)|null  $jitter
     */
    public function __construct(
        ?ClientInterface $http = null,
        ?string $apiKey = null,
        ?string $baseUrl = null,
        ?string $completionsPath = null,
        ?string $defaultModel = null,
        int $maxTokens = 4096,
        array $modelMap = [],
        private ?\Closure $onRateLimit = null,
        private ?\Closure $sleep = null,
        private ?\Closure $jitter = null,
    ) {
        $this->name = 'deepseek';
        $this->http = $http ?? new Client;
        $this->apiKey = $apiKey ?? (string) (getenv('DEEPSEEK_API_KEY') ?: '');
        $this->defaultModel = $defaultModel ?? self::DEFAULT_MODEL;
        $this->maxTokens = $maxTokens;
        $this->baseUrl = $baseUrl ?? (getenv('DEEPSEEK_BASE_URL') ?: self::DEFAULT_BASE_URL);
        $this->completionsPath = $completionsPath ?? (getenv('DEEPSEEK_COMPLETIONS_PATH') ?: self::DEFAULT_COMPLETIONS_PATH);
        $this->modelMap = $modelMap;

        if ($this->apiKey === '') {
            throw new InvalidArgumentException('DEEPSEEK_API_KEY is not set. Add it to your environment to use the DeepSeek AI provider.');
        }
    }

    /**
     * @param  array<string,mixed>  $image
     * @return array<string,mixed>
     */
    public function estimateImageInputTokens(array $image): array
    {
        if (! self::isNativeEndpoint($this->baseUrl.$this->completionsPath)) {
            return ['known' => false];
        }
        $model = (string) ($image['model'] ?? '');
        $upstream = $this->modelMap[$model] ?? $model;
        if (! in_array($upstream, self::VISION_MODELS, true)) {
            return ['known' => false];
        }
        $mediaType = strtolower((string) ($image['mediaType'] ?? ''));
        if (! in_array($mediaType, self::VISION_MEDIA_TYPES, true)) {
            return ['known' => false];
        }

        return ['known' => true, 'upperBoundTokens' => 1024];
    }

    public function chat(array $params): iterable
    {
        $canonicalModel = (string) ($params['model'] ?? $this->defaultModel);
        $model = $this->modelMap[$canonicalModel] ?? $canonicalModel;
        $maxTokens = is_int($params['maxTokens'] ?? null) ? $params['maxTokens'] : $this->maxTokens;
        $useStream = ($params['stream'] ?? true) !== false;
        $thinking = is_array($params['thinking'] ?? null);

        $messages = OpenAIChatCodec::formatMessages(
            is_array($params['messages'] ?? null) ? array_values($params['messages']) : [],
            is_string($params['system'] ?? null) ? $params['system'] : null,
            ['replayReasoning' => $thinking, 'replayReasoningAlwaysOnTools' => $thinking],
        );

        $stop = [];
        foreach (is_array($params['stop'] ?? null) ? $params['stop'] : [] as $s) {
            if (is_string($s) && $s !== '') {
                $stop[] = $s;
            }
        }
        $stop = array_slice($stop, 0, self::MAX_STOP_SEQUENCES);

        $body = is_array($params['extraBody'] ?? null) ? $params['extraBody'] : [];
        if (! empty($params['endUserId'])) {
            $body['user'] = $params['endUserId'];
        }
        $body['model'] = $model;
        $body['max_tokens'] = $maxTokens;
        $body['messages'] = $messages;
        $body['stream'] = $useStream;
        if ($useStream) {
            $body['stream_options'] = ['include_usage' => true];
        }
        if ($stop !== []) {
            $body['stop'] = $stop;
        }

        $functions = is_array($params['tools'] ?? null) ? OpenAIChatCodec::formatTools(array_values($params['tools'])) : [];
        $serverTools = [];
        foreach (is_array($params['serverTools'] ?? null) ? $params['serverTools'] : [] as $st) {
            if (! is_array($st) || ! is_string($st['type'] ?? null)) {
                continue;
            }
            $isSearch = $st['type'] === 'web_search' || $st['type'] === 'deepseek_web_search';
            if ($isSearch && $functions !== [] && ! $thinking) {
                continue;
            }
            $entry = $st;
            unset($entry['name']);
            $entry['type'] = $isSearch ? 'deepseek_web_search' : $st['type'];
            $serverTools[] = $entry;
        }
        $allTools = array_merge($functions, $serverTools);
        if ($allTools !== []) {
            $body['tools'] = $allTools;
            if ($functions !== []) {
                $choice = $params['toolChoice'] ?? null;
                $forced = $choice === 'required' || (is_array($choice) && ($choice['type'] ?? null) === 'tool');
                if (! ($forced && $thinking)) {
                    if ($choice === 'required') {
                        $body['tool_choice'] = 'required';
                    } elseif (is_array($choice) && ($choice['type'] ?? null) === 'tool') {
                        $body['tool_choice'] = ['type' => 'function', 'function' => ['name' => $choice['name']]];
                    }
                }
            }
        }

        if ($thinking) {
            $body['thinking'] = ['type' => 'enabled'];
            $effort = $params['thinking']['effort'] ?? null;
            $budget = is_int($params['thinking']['budgetTokens'] ?? null) ? $params['thinking']['budgetTokens'] : 0;
            $body['reasoning_effort'] = is_string($effort) && $effort !== '' ? $effort : ($budget >= 12000 ? 'max' : 'high');
        } else {
            $body['thinking'] = ['type' => 'disabled'];
            if (array_key_exists('temperature', $params) && $params['temperature'] !== null) {
                $body['temperature'] = $params['temperature'];
            }
        }

        $requestId = is_string($params['requestId'] ?? null) ? $params['requestId'] : (string) Str::uuid();
        $url = $this->baseUrl.$this->completionsPath;
        $meta = ['requestId' => $requestId, 'endpoint' => $url];
        $endUserId = is_string($params['endUserId'] ?? null) ? $params['endUserId'] : null;

        $headers = [
            'Content-Type' => 'application/json',
            'Authorization' => 'Bearer '.$this->apiKey,
            'X-Mol-Request-Id' => $requestId,
        ];

        $res = OpenAIChatCodec::requestWithRetries($this->http, $url, $headers, $body, $useStream, $this->name, $model, [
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
            $msg = match (true) {
                $status === 429 => 'AI rate limit exceeded. Please try again shortly.',
                $status === 401 => 'AI service configuration error (HTTP 401) — the API key was rejected.',
                $status === 402 || preg_match('/insufficient balance|credit balance|payment required/i', $detail) === 1 => 'AI service is unavailable — provider credit balance too low.',
                $status === 400 && preg_match('/prompt is too long|too many tokens|token.*limit|context.*length/i', $detail) === 1 => "Conversation too long for the model's context window. Use /compact to free space, or start a new conversation.",
                $status === 400 => 'AI request was invalid — check the model and request parameters.',
                in_array($status, [500, 502, 503, 504, 529], true) => 'AI service is temporarily overloaded. Please try again in a moment.',
                default => "AI service error (HTTP {$status}). Please try again.",
            };
            if (is_callable($params['onProviderHttpError'] ?? null)) {
                try {
                    ($params['onProviderHttpError'])($status, $detail);
                } catch (\Throwable) {
                }
            }
            yield ['type' => 'error', 'message' => $msg, 'errorKey' => 'ai.error.apiError'];

            return;
        }

        $trace = $response->getHeaderLine('x-ds-trace-id') ?: ($response->getHeaderLine('x-request-id') ?: $response->getHeaderLine('request-id'));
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
            if (! is_array($data) || ! is_array($data['choices'][0]['message'] ?? null)) {
                yield ['type' => 'error', 'message' => 'ai.error.apiError', 'errorKey' => 'ai.error.apiError'];

                return;
            }
            yield from OpenAIChatCodec::parseNonStreaming($data, ['usageStyle' => 'deepseek']);

            return;
        }

        try {
            yield from OpenAIChatCodec::parseStream($response->getBody(), $meta, $endUserId, [
                'usageStyle' => 'deepseek',
                'flushToolsOnFinishReason' => true,
            ]);
        } catch (\RuntimeException) {
            yield ['type' => 'error', 'message' => 'AI service error. Please try again.', 'errorKey' => 'ai.error.apiError'];
        } finally {
            $response->getBody()->close();
        }
    }

    private static function isNativeEndpoint(string $endpoint): bool
    {
        $parts = parse_url($endpoint);
        if (! is_array($parts)) {
            return false;
        }
        if (($parts['scheme'] ?? '') !== 'https') {
            return false;
        }
        if (strtolower((string) ($parts['host'] ?? '')) !== 'api.deepseek.com') {
            return false;
        }
        if (isset($parts['port']) && $parts['port'] !== 443) {
            return false;
        }
        if (isset($parts['user']) || isset($parts['pass']) || isset($parts['query']) || isset($parts['fragment'])) {
            return false;
        }

        return in_array($parts['path'] ?? '', ['/v1/chat/completions', '/chat/completions'], true);
    }
}
