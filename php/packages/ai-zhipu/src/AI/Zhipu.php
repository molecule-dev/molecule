<?php

declare(strict_types=1);

namespace Molecule\AI;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use Illuminate\Support\Str;
use InvalidArgumentException;

final readonly class Zhipu implements ChatProvider
{
    public const string DEFAULT_BASE_URL = 'https://api.z.ai/api/paas';

    public const string DEFAULT_COMPLETIONS_PATH = '/v4/chat/completions';

    public const string DEFAULT_MODEL = 'glm-5.4';

    /** @var list<string> */
    private const array QUOTA_CODES = ['1113', '1308', '1310', '1316', '1317', '1318', '1319', '1320', '1321'];

    public string $name;

    private ClientInterface $http;

    private string $apiKey;

    private string $defaultModel;

    private int $maxTokens;

    private string $baseUrl;

    private string $completionsPath;

    /** @var array<string,string> */
    private array $modelMap;

    private bool $supportsServerTools;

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
        bool $supportsServerTools = true,
        private ?\Closure $onRateLimit = null,
        private ?\Closure $sleep = null,
        private ?\Closure $jitter = null,
    ) {
        $this->name = 'zhipu';
        $this->http = $http ?? new Client;
        $this->apiKey = $apiKey ?? (string) (getenv('ZHIPU_API_KEY') ?: '');
        $this->defaultModel = $defaultModel ?? self::DEFAULT_MODEL;
        $this->maxTokens = $maxTokens;
        $this->baseUrl = $baseUrl ?? (getenv('ZHIPU_BASE_URL') ?: self::DEFAULT_BASE_URL);
        $this->completionsPath = $completionsPath ?? (getenv('ZHIPU_COMPLETIONS_PATH') ?: self::DEFAULT_COMPLETIONS_PATH);
        $this->modelMap = $modelMap;
        $this->supportsServerTools = $supportsServerTools;

        if ($this->apiKey === '') {
            throw new InvalidArgumentException('ZHIPU_API_KEY is not set. Add it to your environment to use the Zhipu GLM AI provider.');
        }
    }

    public function chat(array $params): iterable
    {
        $canonicalModel = (string) ($params['model'] ?? $this->defaultModel);
        $model = $this->modelMap[$canonicalModel] ?? $canonicalModel;
        $maxTokens = is_int($params['maxTokens'] ?? null) ? $params['maxTokens'] : $this->maxTokens;
        $useStream = ($params['stream'] ?? true) !== false;

        $messages = OpenAIChatCodec::formatMessages(
            is_array($params['messages'] ?? null) ? array_values($params['messages']) : [],
            is_string($params['system'] ?? null) ? $params['system'] : null,
        );

        $body = is_array($params['extraBody'] ?? null) ? $params['extraBody'] : [];
        if (! empty($params['endUserId'])) {
            $body['user'] = $params['endUserId'];
        }
        $body['model'] = $model;
        $body['max_completion_tokens'] = $maxTokens;
        $body['messages'] = $messages;
        $body['stream'] = $useStream;
        if ($useStream) {
            $body['stream_options'] = ['include_usage' => true];
        }

        $functions = is_array($params['tools'] ?? null) ? OpenAIChatCodec::formatTools(array_values($params['tools'])) : [];
        $serverTools = [];
        if ($this->supportsServerTools && is_array($params['serverTools'] ?? null)) {
            foreach ($params['serverTools'] as $st) {
                if (! is_array($st) || ! is_string($st['type'] ?? null)) {
                    continue;
                }
                $type = $st['type'];
                $rest = $st;
                unset($rest['type'], $rest['name']);
                $serverTools[] = ['type' => $type, $type => array_merge(['enable' => true, 'search_result' => true], $rest)];
            }
        }
        $allTools = array_merge($functions, $serverTools);
        if ($allTools !== []) {
            $body['tools'] = $allTools;
            $choice = $params['toolChoice'] ?? null;
            if ($choice === 'required') {
                $body['tool_choice'] = 'required';
            } elseif (is_array($choice) && ($choice['type'] ?? null) === 'tool') {
                $body['tool_choice'] = ['type' => 'function', 'function' => ['name' => $choice['name']]];
            }
        }

        if (is_array($params['thinking'] ?? null)) {
            $effort = $params['thinking']['effort'] ?? null;
            $budget = is_int($params['thinking']['budgetTokens'] ?? null) ? $params['thinking']['budgetTokens'] : 0;
            $body['reasoning_effort'] = is_string($effort) && $effort !== '' ? $effort : ($budget >= 8000 ? 'high' : 'low');
        } elseif (array_key_exists('temperature', $params) && $params['temperature'] !== null) {
            $body['temperature'] = $params['temperature'];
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
            'isQuotaExhausted' => static fn (int $st, array $u): bool => $st === 429 && in_array($u['type'] ?? '', self::QUOTA_CODES, true),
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
            $upstream = OpenAIChatCodec::parseUpstreamError($errorBody);
            $quota = $status === 429 && in_array($upstream['type'] ?? '', self::QUOTA_CODES, true);
            $msg = match (true) {
                $quota => 'AI service is unavailable right now. Please try again later.',
                $status === 429 => 'AI rate limit exceeded. Please try again shortly.',
                $status === 401 => 'AI service configuration error.',
                $status === 400 && preg_match('/prompt is too long|too many tokens|token.*limit|context.*length/i', $detail) === 1 => "Conversation too long for the model's context window. Use /compact to free space, or start a new conversation.",
                $status === 400 => 'AI request was invalid — check the model and request parameters.',
                $status === 503 => 'AI service is temporarily overloaded. Please try again in a moment.',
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
            yield from OpenAIChatCodec::parseNonStreaming(is_array($data) ? $data : [], [
                'usageStyle' => 'omitZeroCache',
                'checkWebSearchArray' => true,
            ]);

            return;
        }

        $trace = $response->getHeaderLine('x-request-id') ?: ($response->getHeaderLine('request-id') ?: $response->getHeaderLine('x-ds-trace-id'));
        if ($trace !== '') {
            $meta['traceId'] = $trace;
        }
        try {
            yield from OpenAIChatCodec::parseStream($response->getBody(), $meta, $endUserId, [
                'usageStyle' => 'omitZeroCache',
                'checkWebSearchArray' => true,
                'flushToolsOnFinishReason' => true,
            ]);
        } catch (\RuntimeException) {
            yield ['type' => 'error', 'message' => 'AI service error. Please try again.', 'errorKey' => 'ai.error.apiError'];
        } finally {
            $response->getBody()->close();
        }
    }
}
