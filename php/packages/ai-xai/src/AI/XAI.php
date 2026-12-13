<?php

declare(strict_types=1);

namespace Molecule\AI;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use GuzzleHttp\Psr7\Utils;
use Illuminate\Support\Str;
use InvalidArgumentException;
use Psr\Http\Message\StreamInterface;

final readonly class XAI implements ChatProvider
{
    public const string DEFAULT_BASE_URL = 'https://api.x.ai';

    public const string DEFAULT_MODEL = 'grok-4.7';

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
        ?string $defaultModel = null,
        int $maxTokens = 4096,
        private ?\Closure $onRateLimit = null,
        private ?\Closure $sleep = null,
        private ?\Closure $jitter = null,
    ) {
        $this->name = 'xai';
        $this->http = $http ?? new Client;
        $this->apiKey = $apiKey ?? (string) (getenv('XAI_API_KEY') ?: '');
        $this->defaultModel = $defaultModel ?? self::DEFAULT_MODEL;
        $this->maxTokens = $maxTokens;
        $this->baseUrl = $baseUrl ?? (getenv('XAI_BASE_URL') ?: self::DEFAULT_BASE_URL);

        if ($this->apiKey === '') {
            throw new InvalidArgumentException('XAI_API_KEY is not set. Add it to your environment to use the xAI Grok AI provider.');
        }
    }

    public function chat(array $params): iterable
    {
        $model = (string) ($params['model'] ?? $this->defaultModel);
        $maxTokens = is_int($params['maxTokens'] ?? null) ? $params['maxTokens'] : $this->maxTokens;
        $useStream = ($params['stream'] ?? true) !== false;
        $serverTools = is_array($params['serverTools'] ?? null) ? $params['serverTools'] : [];
        $isResponses = $serverTools !== [] && OpenAIChatCodec::normalizedHostname($this->baseUrl) === 'api.x.ai';

        $body = $isResponses
            ? ResponsesApiCodec::buildBody($params, $model, $maxTokens, $useStream, [
                'replayPrefix' => 'xai-responses-items:v1:',
                'systemMode' => 'instructions',
                'endUserField' => 'user',
                'includeEncrypted' => false,
            ])
            : $this->buildChatBody($params, $model, $maxTokens, $useStream);
        $path = $isResponses ? '/v1/responses' : '/v1/chat/completions';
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
            'allowStringError' => true,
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
            if (is_array($parsed)) {
                if (is_string($parsed['error'] ?? null) && $parsed['error'] !== '') {
                    $detail = is_string($parsed['code'] ?? null) && $parsed['code'] !== ''
                        ? $parsed['code'].': '.$parsed['error']
                        : $parsed['error'];
                } elseif (is_array($parsed['error'] ?? null) && is_string($parsed['error']['message'] ?? null) && $parsed['error']['message'] !== '') {
                    $detail = $parsed['error']['message'];
                }
            } elseif (strlen($errorBody) > 0 && strlen($errorBody) < 200) {
                $detail = $errorBody;
            }
            $msg = match (true) {
                $status === 429 => 'AI rate limit exceeded. Please try again shortly.',
                $status === 401 => 'AI service configuration error.',
                $status === 400 && preg_match('/prompt is too long|too many tokens|token.*limit|context.*length/i', $detail) === 1 => "Conversation too long for the model's context window. Use /compact to free space, or start a new conversation.",
                $status === 400 && preg_match('/invalid_image|image dimensions|image.*too small/i', $detail) === 1 => 'An attached image was rejected by the AI provider (too small or invalid). Remove or replace the attachment and try again.',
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
                ? self::parseXaiResponsesNonStreaming($arr, $model)
                : OpenAIChatCodec::parseNonStreaming($arr, ['usageStyle' => 'xai']);

            return;
        }

        $trace = $response->getHeaderLine('x-request-id') ?: ($response->getHeaderLine('request-id') ?: $response->getHeaderLine('x-ds-trace-id'));
        if ($trace !== '') {
            $meta['traceId'] = $trace;
        }
        try {
            yield from $isResponses
                ? ResponsesApiCodec::parseStream(self::normalizeReasoningSummaryStream($response->getBody()), $model, $meta, $endUserId, ['replayPrefix' => 'xai-responses-items:v1:'])
                : OpenAIChatCodec::parseStream($response->getBody(), $meta, $endUserId, ['usageStyle' => 'xai', 'flushToolsOnFinishReason' => true]);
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
        );
        $body = [];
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
        if (is_array($params['thinking'] ?? null)) {
            $effort = $params['thinking']['effort'] ?? null;
            $budget = is_int($params['thinking']['budgetTokens'] ?? null) ? $params['thinking']['budgetTokens'] : 0;
            $body['reasoning_effort'] = is_string($effort) && $effort !== '' ? $effort : ($budget >= 8000 ? 'high' : 'low');
        } elseif (array_key_exists('temperature', $params) && $params['temperature'] !== null) {
            $body['temperature'] = $params['temperature'];
        }

        return $body;
    }

    /**
     * @param  array<string,mixed>  $data
     * @return iterable<array<string,mixed>>
     */
    private static function parseXaiResponsesNonStreaming(array $data, string $model): iterable
    {
        $output = is_array($data['output'] ?? null) ? $data['output'] : [];
        $summaryByItem = [];
        foreach ($output as $idx => $item) {
            if (! is_array($item) || ($item['type'] ?? null) !== 'reasoning' || ! is_array($item['summary'] ?? null)) {
                continue;
            }
            $text = '';
            foreach ($item['summary'] as $part) {
                if (is_array($part) && is_string($part['text'] ?? null)) {
                    $text .= $part['text'];
                }
            }
            $text = trim($text);
            if ($text !== '') {
                $summaryByItem[$idx] = $text;
            }
        }
        if ($summaryByItem === []) {
            yield from ResponsesApiCodec::parseNonStreaming($data, $model, ['replayPrefix' => 'xai-responses-items:v1:']);

            return;
        }
        foreach ($summaryByItem as $text) {
            yield ['type' => 'thinking', 'content' => $text];
        }
        yield from ResponsesApiCodec::parseNonStreaming($data, $model, ['replayPrefix' => 'xai-responses-items:v1:']);
    }

    private static function normalizeReasoningSummaryStream(StreamInterface $stream): StreamInterface
    {
        $raw = $stream->getContents();

        return Utils::streamFor(str_replace('"response.reasoning_summary_text.delta"', '"response.reasoning_text.delta"', $raw));
    }
}
