<?php

declare(strict_types=1);

namespace Molecule\AI;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use GuzzleHttp\Psr7\Utils;
use Illuminate\Support\Str;
use InvalidArgumentException;
use Psr\Http\Message\StreamInterface;

final readonly class Moonshot implements ChatProvider
{
    public const string DEFAULT_BASE_URL = 'https://api.moonshot.ai';

    public const string DEFAULT_COMPLETIONS_PATH = '/v1/chat/completions';

    public const string DEFAULT_MODEL = 'kimi-k3.1-pro-highspeed';

    private const string QUOTA_EXHAUSTED_TYPE = 'exceeded_current_quota_error';

    /** @var list<string> */
    private const array OFFICIAL_HOSTS = ['api.moonshot.ai', 'api.moonshot.cn'];

    public string $name;

    private ClientInterface $http;

    private string $apiKey;

    private string $defaultModel;

    private int $maxTokens;

    private string $baseUrl;

    private string $completionsPath;

    /** @var array<string,string> */
    private array $modelMap;

    private int $rateLimitRetries;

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
        int $rateLimitRetries = 3,
        private ?\Closure $onRateLimit = null,
        private ?\Closure $sleep = null,
        private ?\Closure $jitter = null,
    ) {
        $this->name = 'moonshot';
        $this->http = $http ?? new Client;
        $this->apiKey = $apiKey ?? (string) (getenv('MOONSHOT_API_KEY') ?: '');
        $this->defaultModel = $defaultModel ?? self::DEFAULT_MODEL;
        $this->maxTokens = $maxTokens;
        $this->baseUrl = $baseUrl ?? (getenv('MOONSHOT_BASE_URL') ?: self::DEFAULT_BASE_URL);
        $this->completionsPath = $completionsPath ?? (getenv('MOONSHOT_COMPLETIONS_PATH') ?: self::DEFAULT_COMPLETIONS_PATH);
        $this->modelMap = $modelMap;
        if ($rateLimitRetries < 0) {
            throw new InvalidArgumentException("Moonshot rateLimitRetries must be a nonnegative finite integer or 'until-aborted'.");
        }
        $this->rateLimitRetries = $rateLimitRetries;

        if ($this->apiKey === '') {
            throw new InvalidArgumentException('MOONSHOT_API_KEY is not set. Add it to your environment to use the Moonshot (Kimi) AI provider.');
        }
    }

    public function chat(array $params): iterable
    {
        $canonicalModel = (string) ($params['model'] ?? $this->defaultModel);
        $model = $this->modelMap[$canonicalModel] ?? $canonicalModel;
        $maxTokens = is_int($params['maxTokens'] ?? null) ? $params['maxTokens'] : $this->maxTokens;
        $useStream = ($params['stream'] ?? true) !== false;
        $serverTools = is_array($params['serverTools'] ?? null) ? $params['serverTools'] : [];
        $host = OpenAIChatCodec::normalizedHostname($this->baseUrl);
        $responses = $serverTools !== [] && $host !== null && in_array($host, self::OFFICIAL_HOSTS, true);

        $body = $responses
            ? ResponsesApiCodec::buildBody($params, $model, $maxTokens, $useStream, [
                'replayPrefix' => 'moonshot-responses-items:v1:',
                'systemMode' => 'instructions',
                'endUserField' => 'user',
                'includeEncrypted' => false,
                'strictFalse' => false,
            ])
            : $this->buildChatBody($params, $canonicalModel, $model, $maxTokens, $useStream);
        $path = $responses ? '/v1/responses' : $this->completionsPath;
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
            'maxRetries' => $this->rateLimitRetries,
            'timeout' => 900,
            'isQuotaExhausted' => static fn (int $st, array $u): bool => ($u['type'] ?? '') === self::QUOTA_EXHAUSTED_TYPE,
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
                $status === 429 && ($upstream['type'] ?? '') === self::QUOTA_EXHAUSTED_TYPE => 'AI service is unavailable right now. Please try again later.',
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
            $arr = is_array($data) ? $data : [];
            yield from $responses
                ? ResponsesApiCodec::parseNonStreaming($arr, $model, ['replayPrefix' => 'moonshot-responses-items:v1:', 'omitZeroCache' => true])
                : OpenAIChatCodec::parseNonStreaming($arr, ['usageStyle' => 'omitZeroCache']);

            return;
        }

        $trace = $response->getHeaderLine('x-request-id') ?: ($response->getHeaderLine('request-id') ?: $response->getHeaderLine('x-ds-trace-id'));
        if ($trace !== '') {
            $meta['traceId'] = $trace;
        }
        try {
            yield from $responses
                ? ResponsesApiCodec::parseStream(self::normalizeReasoningSummaryStream($response->getBody()), $model, $meta, $endUserId, ['replayPrefix' => 'moonshot-responses-items:v1:', 'omitZeroCache' => true])
                : OpenAIChatCodec::parseStream($response->getBody(), $meta, $endUserId, ['usageStyle' => 'omitZeroCache', 'flushToolsOnFinishReason' => true]);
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
    private function buildChatBody(array $params, string $canonicalModel, string $model, int $maxTokens, bool $useStream): array
    {
        $messages = OpenAIChatCodec::formatMessages(
            is_array($params['messages'] ?? null) ? array_values($params['messages']) : [],
            is_string($params['system'] ?? null) ? $params['system'] : null,
            ['replayReasoning' => true, 'replayReasoningAlwaysOnTools' => true],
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
            if ($choice === 'required') {
                $body['tool_choice'] = 'required';
            } elseif (is_array($choice) && ($choice['type'] ?? null) === 'tool') {
                $body['tool_choice'] = ['type' => 'function', 'function' => ['name' => $choice['name']]];
            }
        }
        if (str_starts_with($canonicalModel, 'kimi-k3')) {
            $effort = $params['thinking']['effort'] ?? null;
            if (in_array($effort, self::effortLevels($canonicalModel), true)) {
                $body['reasoning_effort'] = $effort;
            }
        } elseif (! str_starts_with($canonicalModel, 'kimi-k2.7-code')) {
            if (is_array($params['thinking'] ?? null)) {
                $effort = $params['thinking']['effort'] ?? null;
                $budget = is_int($params['thinking']['budgetTokens'] ?? null) ? $params['thinking']['budgetTokens'] : 0;
                $body['reasoning_effort'] = is_string($effort) && $effort !== '' ? $effort : ($budget >= 8000 ? 'high' : 'low');
            } else {
                $effort = strtolower((string) (getenv('KIMI_REASONING_EFFORT') ?: 'disabled'));
                if (in_array($effort, ['minimal', 'low', 'medium', 'high'], true)) {
                    $body['reasoning_effort'] = $effort;
                } else {
                    $body['thinking'] = ['type' => 'disabled'];
                }
            }
        }
        if (array_key_exists('temperature', $params) && $params['temperature'] !== null) {
            $body['temperature'] = $params['temperature'];
        }

        return $body;
    }

    /**
     * The reasoning_effort levels a Kimi K3 model accepts, ascending. The id is the catalog one,
     * not a mapped upstream id.
     *
     * Source: the provider's own Model Parameter Reference
     * (platform.kimi.ai/docs/api/models-overview), read 2026-12-28. kimi-k3.2-flash adds medium
     * and xhigh to the three levels of every other kimi-k3 id. Only a listed level is sent:
     * Moonshot answers an undocumented one with 200 and ignores it, so the turn would run at the
     * upstream default, max, instead of the one the caller picked.
     *
     * @return list<string>
     */
    private static function effortLevels(string $catalogModel): array
    {
        return $catalogModel === 'kimi-k3.2-flash'
            ? ['low', 'medium', 'high', 'xhigh', 'max']
            : ['low', 'high', 'max'];
    }

    private static function normalizeReasoningSummaryStream(StreamInterface $stream): StreamInterface
    {
        $raw = $stream->getContents();

        return Utils::streamFor(str_replace('"response.reasoning_summary_text.delta"', '"response.reasoning_text.delta"', $raw));
    }
}
