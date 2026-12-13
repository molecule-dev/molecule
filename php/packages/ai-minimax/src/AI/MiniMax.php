<?php

declare(strict_types=1);

namespace Molecule\AI;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use Illuminate\Support\Str;
use InvalidArgumentException;
use RuntimeException;

final readonly class MiniMax implements ChatProvider
{
    public const string DEFAULT_BASE_URL = 'https://api.minimax.io';

    public const string DEFAULT_COMPLETIONS_PATH = '/v1/chat/completions';

    public const string DEFAULT_MODEL = 'minimax-m4';

    /** @var list<string> */
    private const array OFFICIAL_HOSTS = ['api.minimax.io', 'api.minimaxi.com'];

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
        $this->name = 'minimax';
        $this->http = $http ?? new Client;
        $this->apiKey = $apiKey ?? (string) (getenv('MINIMAX_API_KEY') ?: '');
        $this->defaultModel = $defaultModel ?? self::DEFAULT_MODEL;
        $this->maxTokens = $maxTokens;
        $this->baseUrl = $baseUrl ?? (getenv('MINIMAX_BASE_URL') ?: self::DEFAULT_BASE_URL);
        $this->completionsPath = $completionsPath ?? (getenv('MINIMAX_COMPLETIONS_PATH') ?: self::DEFAULT_COMPLETIONS_PATH);
        $this->modelMap = $modelMap;

        if ($this->apiKey === '') {
            throw new InvalidArgumentException('MINIMAX_API_KEY is not set. Add it to your environment to use the MiniMax AI provider.');
        }
    }

    public function chat(array $params): iterable
    {
        $canonicalModel = (string) ($params['model'] ?? $this->defaultModel);
        $line = self::modelLine($canonicalModel);
        $model = $this->modelMap[$canonicalModel] ?? $canonicalModel;
        $maxTokens = is_int($params['maxTokens'] ?? null) ? $params['maxTokens'] : $this->maxTokens;
        $useStream = ($params['stream'] ?? true) !== false;
        $serverTools = is_array($params['serverTools'] ?? null) ? $params['serverTools'] : [];
        $host = OpenAIChatCodec::normalizedHostname($this->baseUrl);
        $useResponses = $serverTools !== [] && $host !== null && in_array($host, self::OFFICIAL_HOSTS, true);

        $requestId = is_string($params['requestId'] ?? null) ? $params['requestId'] : (string) Str::uuid();
        $body = $useResponses
            ? ResponsesApiCodec::buildBody($params, $model, $maxTokens, $useStream, [
                'systemMode' => 'instructions',
                'endUserField' => 'user',
                'includeEncrypted' => false,
                'strictFalse' => false,
                'requestIdMetadata' => $requestId,
            ])
            : $this->buildChatBody($params, $model, $line, $maxTokens, $useStream);
        $path = $useResponses ? '/v1/responses' : $this->completionsPath;
        $url = $this->baseUrl.$path;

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
                } catch (RuntimeException) {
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
                $status === 401 => 'AI service configuration error.',
                $status === 400 && preg_match('/prompt is too long|too many tokens|token.*limit|context.*length/i', $detail) === 1 => "Conversation too long for the model's context window. Use /compact to free space, or start a new conversation.",
                $status === 400 => 'AI request was invalid — check the model and request parameters.',
                $status === 503 => 'AI service is temporarily overloaded. Please try again in a moment.',
                default => 'AI service error. Please try again.',
            };
            yield ['type' => 'error', 'message' => $msg, 'errorKey' => 'ai.error.apiError'];

            return;
        }

        $trace = $response->getHeaderLine('x-request-id') ?: ($response->getHeaderLine('request-id') ?: $response->getHeaderLine('x-ds-trace-id'));
        if ($trace !== '') {
            $meta['traceId'] = $trace;
        }
        if (! $useStream) {
            try {
                $data = json_decode($response->getBody()->getContents(), true, flags: JSON_THROW_ON_ERROR);
            } catch (RuntimeException|\JsonException) {
                yield ['type' => 'error', 'message' => 'AI service error. Please try again.', 'errorKey' => 'ai.error.apiError'];

                return;
            }
            $arr = is_array($data) ? $data : [];
            if ($useResponses) {
                foreach (ResponsesApiCodec::parseNonStreaming($arr, $model, ['omitZeroCache' => true]) as $ev) {
                    if (($ev['type'] ?? null) === 'tool_use') {
                        unset($ev['signature']);
                    }
                    yield $ev;
                }
            } else {
                yield from OpenAIChatCodec::parseNonStreaming($arr, ['usageStyle' => 'omitZeroCache']);
            }

            return;
        }

        try {
            if ($useResponses) {
                foreach (ResponsesApiCodec::parseStream($response->getBody(), $model, $meta, $endUserId, ['omitZeroCache' => true]) as $ev) {
                    if (($ev['type'] ?? null) === 'tool_use') {
                        unset($ev['signature']);
                    }
                    yield $ev;
                }
            } else {
                yield from OpenAIChatCodec::parseStream($response->getBody(), $meta, $endUserId, ['usageStyle' => 'omitZeroCache', 'flushToolsOnFinishReason' => true]);
            }
        } catch (RuntimeException) {
            yield ['type' => 'error', 'message' => 'AI service error. Please try again.', 'errorKey' => 'ai.error.apiError'];
        } finally {
            $response->getBody()->close();
        }
    }

    /**
     * @param  array<string,mixed>  $params
     * @return array<string,mixed>
     */
    private function buildChatBody(array $params, string $model, string $line, int $maxTokens, bool $useStream): array
    {
        $messages = OpenAIChatCodec::formatMessages(
            is_array($params['messages'] ?? null) ? array_values($params['messages']) : [],
            is_string($params['system'] ?? null) ? $params['system'] : null,
            [
                'cacheControl' => is_array($params['cacheControl'] ?? null) ? $params['cacheControl'] : null,
                'supportsImages' => $line !== 'm2',
            ],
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
        if ($line === 'effort') {
            $body['thinking'] = ['type' => 'adaptive'];
            if (! empty($params['thinking']['effort'])) {
                $body['reasoning_effort'] = $params['thinking']['effort'];
            }
        } elseif ($line === 'm3') {
            $body['thinking'] = ['type' => ! empty($params['thinking']) ? 'adaptive' : 'disabled'];
            if (empty($params['thinking'])) {
                $body['chat_template_kwargs'] = ['enable_thinking' => false];
            }
        }
        $body['reasoning_split'] = true;
        if (empty($params['thinking']) && array_key_exists('temperature', $params) && $params['temperature'] !== null) {
            $body['temperature'] = $params['temperature'];
        }

        return $body;
    }

    private static function modelLine(string $model): string
    {
        if (preg_match('/^minimax-m4/i', $model) === 1 || preg_match('/^minimax-m3\.1/i', $model) === 1) {
            return 'effort';
        }
        if (preg_match('/^minimax-m3/i', $model) === 1) {
            return 'm3';
        }
        if (preg_match('/^minimax-m2/i', $model) === 1) {
            return 'm2';
        }
        if (preg_match('/^minimax-m\d/i', $model) === 1) {
            throw new RuntimeException("MiniMax model \"{$model}\" is not mapped in @molecule/api-ai-minimax yet — add its line to modelLine() in provider.ts. The bond cannot know whether it takes images or a reasoning_effort, and will not guess.");
        }

        return 'm2';
    }
}
