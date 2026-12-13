<?php

declare(strict_types=1);

namespace Molecule\AI;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use Illuminate\Support\Str;
use InvalidArgumentException;

final readonly class Alibaba implements ChatProvider
{
    public const string DEFAULT_BASE_URL = 'https://dashscope-us.aliyuncs.com/compatible-mode';

    public const string DEFAULT_COMPLETIONS_PATH = '/v1/chat/completions';

    public const string DEFAULT_MODEL = 'qwen4-max';

    private const string QUOTA_EXHAUSTED_CODE = 'BudgetLimitExceeded';

    /** @var list<string> */
    private const array OFFICIAL_HOSTS = [
        'dashscope.aliyuncs.com',
        'cn-hongkong.dashscope.aliyuncs.com',
        'dashscope-intl.aliyuncs.com',
        'dashscope-us.aliyuncs.com',
    ];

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
        $this->name = 'alibaba';
        $this->http = $http ?? new Client;
        $this->apiKey = $apiKey
            ?? (getenv('DASHSCOPE_API_KEY') ?: null)
            ?? (getenv('ALIBABA_API_KEY') ?: null)
            ?? '';
        $this->defaultModel = $defaultModel ?? self::DEFAULT_MODEL;
        $this->maxTokens = $maxTokens;
        $this->baseUrl = $baseUrl ?? (getenv('DASHSCOPE_BASE_URL') ?: self::DEFAULT_BASE_URL);
        $this->completionsPath = $completionsPath ?? (getenv('DASHSCOPE_COMPLETIONS_PATH') ?: self::DEFAULT_COMPLETIONS_PATH);
        $this->modelMap = $modelMap;

        if ($this->apiKey === '') {
            throw new InvalidArgumentException('DASHSCOPE_API_KEY (or ALIBABA_API_KEY) is not set. Add it to your environment to use the Alibaba Qwen AI provider.');
        }
    }

    public function chat(array $params): iterable
    {
        $canonicalModel = (string) ($params['model'] ?? $this->defaultModel);
        $model = $this->modelMap[$canonicalModel] ?? $canonicalModel;
        $maxTokens = is_int($params['maxTokens'] ?? null) ? $params['maxTokens'] : $this->maxTokens;
        $useStream = ($params['stream'] ?? true) !== false;
        $serverTools = is_array($params['serverTools'] ?? null) ? $params['serverTools'] : [];
        $isResponses = $serverTools !== [] && self::isOfficialHost($this->baseUrl);

        $body = $isResponses
            ? ResponsesApiCodec::buildBody($params, $model, $maxTokens, $useStream, [
                'replayPrefix' => 'alibaba-responses-items:v1:',
                'systemMode' => 'instructions',
                'endUserField' => 'user',
                'includeEncrypted' => false,
                'strictFalse' => false,
            ])
            : $this->buildChatBody($params, $model, $maxTokens, $useStream);
        $path = $isResponses ? '/v1/responses' : $this->completionsPath;
        $url = $this->baseUrl.$path;

        $requestId = is_string($params['requestId'] ?? null) ? $params['requestId'] : (string) Str::uuid();
        $meta = ['requestId' => $requestId, 'endpoint' => $url];
        $endUserId = is_string($params['endUserId'] ?? null) ? $params['endUserId'] : null;

        $headers = [
            'Content-Type' => 'application/json',
            'Authorization' => 'Bearer '.$this->apiKey,
            'X-Mol-Request-Id' => $requestId,
        ];

        $res = OpenAIChatCodec::requestWithRetries($this->http, $url, $headers, $body, $useStream, $this->name, $model, [
            'isQuotaExhausted' => static fn (int $st, array $u): bool => $st === 429 && ($u['type'] ?? '') === self::QUOTA_EXHAUSTED_CODE,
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
            $msg = match (true) {
                $status === 429 && ($upstream['type'] ?? '') === self::QUOTA_EXHAUSTED_CODE => 'AI service is unavailable right now. Please try again later.',
                $status === 429 => 'AI rate limit exceeded. Please try again shortly.',
                $status === 401 => 'AI service configuration error.',
                $status === 400 && preg_match('/prompt is too long|too many tokens|token.*limit|context.*length|Range of input|InvalidParameter/i', $detail) === 1 => 'Input too long for model context window.',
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
            $arr = is_array($data) ? $data : [];
            yield from $isResponses
                ? self::parseAlibabaResponsesNonStreaming($arr, $model)
                : OpenAIChatCodec::parseNonStreaming($arr, ['usageStyle' => 'alibaba']);

            return;
        }

        $trace = $response->getHeaderLine('x-request-id') ?: ($response->getHeaderLine('request-id') ?: $response->getHeaderLine('x-ds-trace-id'));
        if ($trace !== '') {
            $meta['traceId'] = $trace;
        }
        try {
            yield from $isResponses
                ? ResponsesApiCodec::parseStream($response->getBody(), $model, $meta, $endUserId, ['replayPrefix' => 'alibaba-responses-items:v1:', 'omitZeroCache' => true])
                : OpenAIChatCodec::parseStream($response->getBody(), $meta, $endUserId, ['usageStyle' => 'alibaba', 'flushToolsOnFinishReason' => true]);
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
            ['cacheControl' => is_array($params['cacheControl'] ?? null) ? $params['cacheControl'] : null],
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
        if ($functions !== []) {
            $body['tools'] = $functions;
            $choice = $params['toolChoice'] ?? null;
            $forced = $choice === 'required' || (is_array($choice) && ($choice['type'] ?? null) === 'tool');
            if ($forced && empty($params['thinking'])) {
                $body['enable_thinking'] = false;
                $body['chat_template_kwargs'] = ['enable_thinking' => false];
            }
            if ($choice === 'required') {
                $body['tool_choice'] = 'required';
            } elseif (is_array($choice) && ($choice['type'] ?? null) === 'tool') {
                $body['tool_choice'] = ['type' => 'function', 'function' => ['name' => $choice['name']]];
            }
        }
        if (is_array($params['thinking'] ?? null)) {
            $body['enable_thinking'] = true;
            $body['thinking_budget'] = $params['thinking']['budgetTokens'] ?? null;
        } elseif (array_key_exists('temperature', $params) && $params['temperature'] !== null) {
            $body['temperature'] = $params['temperature'];
        }

        return $body;
    }

    /**
     * @param  array<string,mixed>  $data
     * @return iterable<array<string,mixed>>
     */
    private static function parseAlibabaResponsesNonStreaming(array $data, string $model): iterable
    {
        foreach (is_array($data['output'] ?? null) ? $data['output'] : [] as $item) {
            if (is_array($item) && ($item['type'] ?? null) === 'reasoning' && is_array($item['summary'] ?? null)) {
                foreach ($item['summary'] as $part) {
                    if (is_array($part) && ($part['type'] ?? null) === 'summary_text' && is_string($part['text'] ?? null) && $part['text'] !== '') {
                        yield ['type' => 'thinking', 'content' => $part['text']];
                    }
                }
            }
        }
        yield from ResponsesApiCodec::parseNonStreaming($data, $model, ['replayPrefix' => 'alibaba-responses-items:v1:', 'omitZeroCache' => true]);
    }

    private static function isOfficialHost(string $baseUrl): bool
    {
        $host = OpenAIChatCodec::normalizedHostname($baseUrl);

        return $host !== null && (in_array($host, self::OFFICIAL_HOSTS, true) || str_ends_with($host, '.maas.aliyuncs.com'));
    }
}
