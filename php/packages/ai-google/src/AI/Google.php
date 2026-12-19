<?php

declare(strict_types=1);

namespace Molecule\AI;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use GuzzleHttp\Exception\GuzzleException;
use Illuminate\Support\Str;
use InvalidArgumentException;
use Psr\Http\Message\StreamInterface;

final readonly class Google implements ChatProvider
{
    public const string DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';

    /**
     * The default follows the PUBLISHED @molecule/api-ai-google at the version the PHP
     * reference pins (tests/published/package.json), not the workspace source: the parity
     * suite replays a model-less request against that package, so a default ahead of the
     * pin fails molecule CI and with it the Release that would publish the new one
     * (2026-12-18, gemini-helium). A new default moves in together with that pin, as
     * gemini-helium did with 1.3.11.
     */
    public const string DEFAULT_MODEL = 'gemini-helium';

    private const string FOREIGN_CALL_THOUGHT_SIGNATURE = 'skip_thought_signature_validator';

    public string $name;

    private ClientInterface $http;

    private string $apiKey;

    private string $defaultModel;

    private string $baseUrl;

    private bool $usingCustomEndpoint;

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
        $this->name = 'google';
        $this->http = $http ?? new Client;
        $this->apiKey = $apiKey ?? (string) (getenv('GOOGLE_AI_API_KEY') ?: '');
        $this->defaultModel = $model ?? (string) (getenv('GOOGLE_AI_MODEL') ?: self::DEFAULT_MODEL);
        $envBase = getenv('GOOGLE_AI_BASE_URL') ?: null;
        $rawBase = $baseUrl ?? ($envBase ?: self::DEFAULT_BASE_URL);
        $this->baseUrl = rtrim($rawBase, '/');
        $this->usingCustomEndpoint = ($baseUrl !== null && $baseUrl !== '') || $envBase !== null;

        if ($this->apiKey === '' && ! $this->usingCustomEndpoint) {
            throw new InvalidArgumentException('GOOGLE_AI_API_KEY is not set. Add it to your environment to use the Google Gemini AI provider.');
        }
    }

    public function chat(array $params): iterable
    {
        $model = (string) ($params['model'] ?? $this->defaultModel);
        $streaming = ($params['stream'] ?? true) !== false;
        $body = $this->buildRequestBody($params, $model);

        $requestId = is_string($params['requestId'] ?? null) ? $params['requestId'] : (string) Str::uuid();
        $meta = ['requestId' => $requestId, 'endpoint' => $this->baseUrl];
        $endUserId = is_string($params['endUserId'] ?? null) ? $params['endUserId'] : null;

        $headers = [
            'Content-Type' => 'application/json',
            'X-Mol-Request-Id' => $requestId,
        ];
        if ($this->apiKey !== '') {
            $headers['X-Goog-Api-Key'] = $this->apiKey;
        }

        $method = $streaming ? 'streamGenerateContent' : 'generateContent';
        $query = $streaming ? '?alt=sse' : '';
        $url = $this->baseUrl.'/models/'.rawurlencode($model).':'.$method.$query;

        $response = null;
        $rejectedBody = null;
        for ($attempt = 0; $attempt <= 3; $attempt++) {
            $rejectedBody = null;
            try {
                $response = $this->http->request('POST', $url, [
                    'headers' => $headers,
                    'json' => $body,
                    'stream' => $streaming,
                    'allow_redirects' => false,
                    'timeout' => 300,
                    'http_errors' => false,
                ]);
            } catch (GuzzleException) {
                yield ['type' => 'error', 'message' => 'AI service error. Please try again.', 'errorKey' => 'ai.error.apiError'];

                return;
            }

            $status = $response->getStatusCode();
            if ($status === 429 || $status === 500 || $status === 503) {
                try {
                    $rejectedBody = $response->getBody()->getContents();
                } catch (\RuntimeException) {
                    $rejectedBody = '';
                }
                $upstream = self::parseUpstreamError($rejectedBody);
                $willRetry = $attempt < 3;
                $retryAfter = $response->getHeaderLine('retry-after');
                $seconds = preg_match('/^\s*\+?(\d+)/', $retryAfter, $m) ? (int) $m[1] : null;
                $baseDelay = $seconds !== null ? min($seconds * 1000, 60000) : min(1000 * (2 ** $attempt), 30000);
                $delayMs = $willRetry ? $baseDelay + ($this->jitter ? ($this->jitter)() : random_int(0, 499)) : 0;

                if ($status !== 500 && $this->onRateLimit !== null) {
                    $notice = [
                        'provider' => $this->name,
                        'model' => $model,
                        'status' => $status,
                        'attempt' => $attempt + 1,
                        'willRetry' => $willRetry,
                        'retryInMs' => $delayMs,
                    ];
                    if ($seconds !== null) {
                        $notice['retryAfterSeconds'] = $seconds;
                    }
                    if ($upstream !== []) {
                        $notice['upstreamError'] = $upstream;
                    }
                    try {
                        ($this->onRateLimit)($notice);
                    } catch (\Throwable) {
                    }
                }
                if ($willRetry) {
                    if ($this->sleep !== null) {
                        ($this->sleep)($delayMs);
                    } else {
                        usleep($delayMs * 1000);
                    }

                    continue;
                }
            }
            break;
        }

        $status = $response->getStatusCode();
        if ($status < 200 || $status >= 300) {
            $errorBody = $rejectedBody;
            if ($errorBody === null) {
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
            $message = match (true) {
                $status === 429 => 'AI rate limit exceeded. Please try again shortly.',
                $status === 401 || $status === 403 => 'AI service configuration error.',
                $status === 400 && preg_match('/token count|exceeds the maximum|context.*length|too many tokens|input token/i', $detail) === 1 => "Conversation too long for the model's context window. Use /compact to free space, or start a new conversation.",
                $status === 400 => 'AI request was invalid — check the model and request parameters.',
                $status === 500 || $status === 503 => 'AI service is temporarily overloaded. Please try again in a moment.',
                default => 'AI service error. Please try again.',
            };
            yield ['type' => 'error', 'message' => $message, 'errorKey' => 'ai.error.apiError'];

            return;
        }

        if (! $streaming) {
            try {
                $data = json_decode($response->getBody()->getContents(), true, flags: JSON_THROW_ON_ERROR);
            } catch (\RuntimeException|\JsonException) {
                yield ['type' => 'error', 'message' => 'AI service error. Please try again.', 'errorKey' => 'ai.error.apiError'];

                return;
            }
            if (! is_array($data)) {
                $data = [];
            }
            yield from $this->parseNonStreaming($data);

            return;
        }

        $trace = $response->getHeaderLine('x-request-id') ?: $response->getHeaderLine('request-id');
        if ($trace !== '') {
            $meta['traceId'] = $trace;
        }
        try {
            yield from $this->parseStream($response->getBody(), $meta, $endUserId);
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
    private function buildRequestBody(array $params, string $model): array
    {
        $messages = is_array($params['messages'] ?? null) ? array_values($params['messages']) : [];
        $toolNameMap = $this->buildToolNameMap($messages);
        $extraBody = is_array($params['extraBody'] ?? null) ? $params['extraBody'] : [];
        $extraGenConfig = is_array($extraBody['generationConfig'] ?? null) ? $extraBody['generationConfig'] : [];

        $body = $extraBody;
        $body['contents'] = $this->formatMessages($messages, $toolNameMap);

        $system = $this->formatSystemInstruction($messages, is_string($params['system'] ?? null) ? $params['system'] : null);
        if ($system !== null) {
            $body['systemInstruction'] = ['parts' => [['text' => $system]]];
        }

        $serverTools = is_array($params['serverTools'] ?? null) ? $params['serverTools'] : [];
        $googleSearch = false;
        foreach ($serverTools as $st) {
            if (is_array($st) && ($st['type'] ?? null) === 'google_search') {
                $googleSearch = true;
                break;
            }
        }
        $tools = is_array($params['tools'] ?? null) ? $params['tools'] : [];
        $toolEntries = [];
        if ($tools !== []) {
            $decls = [];
            foreach ($tools as $tool) {
                if (is_array($tool)) {
                    $decls[] = [
                        'name' => $tool['name'],
                        'description' => $tool['description'],
                        'parameters' => $tool['parameters'],
                    ];
                }
            }
            $toolEntries[] = ['functionDeclarations' => $decls];
        }
        if ($googleSearch) {
            $toolEntries[] = ['google_search' => new \stdClass];
        }
        if ($toolEntries !== []) {
            $body['tools'] = $toolEntries;
            $toolConfig = [];
            if ($tools !== [] && isset($params['toolChoice'])) {
                $choice = $params['toolChoice'];
                $forceOne = is_array($choice) && ($choice['type'] ?? null) === 'tool';
                $fnConfig = ['mode' => $choice === 'auto' ? 'AUTO' : 'ANY'];
                if ($forceOne) {
                    $fnConfig['allowedFunctionNames'] = [(string) ($choice['name'] ?? '')];
                }
                $toolConfig['functionCallingConfig'] = $fnConfig;
            }
            if ($googleSearch && $tools !== []) {
                $toolConfig['includeServerSideToolInvocations'] = true;
            }
            if ($toolConfig !== []) {
                $body['toolConfig'] = $toolConfig;
            }
        }

        $genConfig = $extraGenConfig;
        if (array_key_exists('temperature', $params) && $params['temperature'] !== null) {
            $genConfig['temperature'] = $params['temperature'];
        }
        if (array_key_exists('maxTokens', $params) && $params['maxTokens'] !== null) {
            $genConfig['maxOutputTokens'] = $params['maxTokens'];
        }
        // An allow-list on purpose: an id it does not match only sends no thinking block, where a wrong
        // match would fail the whole request. It matches by version number, and gemini-helium (the
        // successor of gemini-4-hydrogen) has none, so it is named here — otherwise its effort levels
        // were never sent.
        if (is_array($params['thinking'] ?? null) && preg_match('/gemini-2\.5|gemini-[3-9]|gemini-helium|thinking/i', $model) === 1) {
            $thinkingConfig = ['includeThoughts' => true];
            if (! empty($params['thinking']['effort'])) {
                $thinkingConfig['thinkingLevel'] = $params['thinking']['effort'];
            } elseif (isset($params['thinking']['budgetTokens']) && (is_int($params['thinking']['budgetTokens']) || is_float($params['thinking']['budgetTokens']))) {
                $thinkingConfig['thinkingBudget'] = $params['thinking']['budgetTokens'];
            }
            $genConfig['thinkingConfig'] = $thinkingConfig;
        }
        if ($genConfig !== []) {
            $body['generationConfig'] = $genConfig;
        }

        return $body;
    }

    /**
     * @param  list<mixed>  $messages
     * @return array<string,string>
     */
    private function buildToolNameMap(array $messages): array
    {
        $map = [];
        foreach ($messages as $m) {
            if (! is_array($m) || ! is_array($m['content'] ?? null)) {
                continue;
            }
            foreach ($m['content'] as $block) {
                if (is_array($block) && ($block['type'] ?? null) === 'tool_use') {
                    $map[(string) ($block['id'] ?? '')] = (string) ($block['name'] ?? '');
                }
            }
        }

        return $map;
    }

    /** @param list<mixed> $messages */
    private function formatSystemInstruction(array $messages, ?string $system): ?string
    {
        $parts = [];
        if ($system !== null && $system !== '') {
            $parts[] = $system;
        }
        foreach ($messages as $m) {
            if (! is_array($m) || ($m['role'] ?? null) !== 'system') {
                continue;
            }
            $content = $m['content'] ?? '';
            if (is_string($content)) {
                $parts[] = $content;
            } elseif (is_array($content)) {
                foreach ($content as $block) {
                    if (is_array($block) && ($block['type'] ?? null) === 'text') {
                        $parts[] = (string) ($block['text'] ?? '');
                    }
                }
            }
        }

        return $parts !== [] ? implode("\n\n", $parts) : null;
    }

    /**
     * @param  list<mixed>  $messages
     * @param  array<string,string>  $toolNameMap
     * @return list<array<string,mixed>>
     */
    private function formatMessages(array $messages, array $toolNameMap): array
    {
        $out = [];
        foreach ($messages as $m) {
            if (! is_array($m) || ($m['role'] ?? null) === 'system') {
                continue;
            }
            $role = ($m['role'] ?? null) === 'assistant' ? 'model' : 'user';
            $content = $m['content'] ?? '';
            if (is_string($content)) {
                $parts = [['text' => $content]];
            } else {
                $parts = [];
                foreach (is_array($content) ? $content : [] as $block) {
                    if (is_array($block)) {
                        $parts[] = $this->formatBlock($block, $toolNameMap);
                    }
                }
            }
            $out[] = ['role' => $role, 'parts' => $parts];
        }

        return $out;
    }

    /**
     * @param  array<string,mixed>  $block
     * @param  array<string,string>  $toolNameMap
     * @return array<string,mixed>
     */
    private function formatBlock(array $block, array $toolNameMap): array
    {
        $type = (string) ($block['type'] ?? '');

        return match ($type) {
            'text' => ['text' => $block['text']],
            'image', 'document', 'audio', 'video' => ['inlineData' => ['mimeType' => $block['mediaType'], 'data' => $block['data']]],
            'tool_use' => [
                'functionCall' => ['name' => $block['name'], 'args' => $block['input'] ?? new \stdClass],
                'thoughtSignature' => self::isGeminiSignature($block['signature'] ?? null)
                    ? $block['signature']
                    : self::FOREIGN_CALL_THOUGHT_SIGNATURE,
            ],
            'tool_result' => [
                'functionResponse' => [
                    'name' => $toolNameMap[(string) ($block['tool_use_id'] ?? '')] ?? (string) ($block['tool_use_id'] ?? ''),
                    'response' => self::normalizeToolResponse($block['content'] ?? null),
                ],
            ],
            default => $block,
        };
    }

    private static function isGeminiSignature(mixed $sig): bool
    {
        return is_string($sig) && preg_match('/^[A-Za-z0-9+\/_-]+={0,2}$/', $sig) === 1;
    }

    /** @return array<string,mixed> */
    private static function normalizeToolResponse(mixed $content): array
    {
        if (is_array($content) && ! array_is_list($content)) {
            return $content;
        }

        return ['result' => $content];
    }

    /**
     * @param  array<string,mixed>  $data
     * @return iterable<array<string,mixed>>
     */
    private function parseNonStreaming(array $data): iterable
    {
        $state = self::initialState();
        foreach (is_array($data['candidates'] ?? null) ? $data['candidates'] : [] as $candidate) {
            if (! is_array($candidate)) {
                continue;
            }
            self::applyGrounding($candidate, $state);
            $parts = is_array($candidate['content']['parts'] ?? null) ? $candidate['content']['parts'] : [];
            foreach ($parts as $part) {
                if (is_array($part)) {
                    yield from self::emitPart($part, $state);
                }
            }
        }
        self::applyUsage($data['usageMetadata'] ?? null, $state);
        yield ['type' => 'done', 'usage' => self::snapshotUsage($state)];
    }

    /**
     * @param  array<string,string>  $meta
     * @return iterable<array<string,mixed>>
     */
    private function parseStream(StreamInterface $stream, array $meta, ?string $endUserId): iterable
    {
        $state = self::initialState();
        $buffer = '';
        while (! $stream->eof() || $buffer !== '') {
            $final = $stream->eof();
            if ($final) {
                $lines = explode("\n", $buffer);
                $buffer = '';
            } else {
                $chunk = $stream->read(4096);
                if ($chunk === '') {
                    continue;
                }
                $buffer .= $chunk;
                $lines = explode("\n", $buffer);
                $buffer = array_pop($lines);
            }
            $yielded = false;
            foreach ($this->processLines($lines, $state, $meta, $endUserId) as $event) {
                $yielded = true;
                yield $event;
                if (($event['type'] ?? null) === 'error') {
                    return;
                }
            }
            if (! $yielded && ! $final) {
                yield ['type' => 'keep_alive'];
            }
        }
        yield ['type' => 'done', 'usage' => self::snapshotUsage($state), 'provider' => $meta];
    }

    /**
     * @param  list<string>  $lines
     * @param  array<string,mixed>  $state
     * @param  array<string,string>  $meta
     * @return iterable<array<string,mixed>>
     */
    private function processLines(array $lines, array &$state, array &$meta, ?string $endUserId): iterable
    {
        foreach ($lines as $line) {
            if (! str_starts_with($line, 'data:')) {
                continue;
            }
            $json = trim(substr($line, 5));
            if ($json === '' || $json === '[DONE]') {
                continue;
            }
            $chunk = json_decode($json, true);
            if (! is_array($chunk)) {
                continue;
            }
            if (is_string($chunk['modelVersion'] ?? null)) {
                $meta['model'] = $chunk['modelVersion'];
            }
            if (is_string($chunk['responseId'] ?? null)) {
                $meta['responseId'] = $chunk['responseId'];
            }
            if (is_string($chunk['user'] ?? null) && $endUserId !== null && $chunk['user'] !== $endUserId) {
                yield ['type' => 'error', 'message' => 'AI service error. Please try again.', 'errorKey' => 'ai.error.apiError'];

                return;
            }
            if (is_array($chunk['error'] ?? null)) {
                $err = $chunk['error'];
                $detail = ($err['status'] ?? '').' '.($err['code'] ?? '').' '.($err['message'] ?? '');
                $msg = preg_match('/unavailable|overload|capacity|503|529/i', $detail) === 1
                    ? 'AI service is temporarily overloaded. Please try again in a moment.'
                    : (preg_match('/resource_exhausted|rate.?limit|429|quota/i', $detail) === 1
                        ? 'AI rate limit exceeded. Please try again shortly.'
                        : 'AI service error. Please try again.');
                yield ['type' => 'error', 'message' => $msg, 'errorKey' => 'ai.error.apiError'];

                continue;
            }
            $searchesBefore = max((int) $state['searchQueriesInvoked'], (int) $state['searchQueriesGrounded']);
            foreach (is_array($chunk['candidates'] ?? null) ? $chunk['candidates'] : [] as $candidate) {
                if (! is_array($candidate)) {
                    continue;
                }
                self::applyGrounding($candidate, $state);
                $parts = is_array($candidate['content']['parts'] ?? null) ? $candidate['content']['parts'] : [];
                foreach ($parts as $part) {
                    if (is_array($part)) {
                        yield from self::emitPart($part, $state);
                    }
                }
            }
            $searchesRan = max((int) $state['searchQueriesInvoked'], (int) $state['searchQueriesGrounded']) > $searchesBefore;
            if (isset($chunk['usageMetadata']) || $searchesRan) {
                self::applyUsage($chunk['usageMetadata'] ?? null, $state);
                yield ['type' => 'usage', 'usage' => self::snapshotUsage($state)];
            }
        }
    }

    /** @return array<string,mixed> */
    private static function initialState(): array
    {
        return [
            'inputTokens' => 0,
            'candidateTokens' => 0,
            'reasoningOutputTokens' => null,
            'cachedInputTokens' => 0,
            'toolCounter' => 0,
            'searchQueriesInvoked' => 0,
            'searchQueriesGrounded' => 0,
        ];
    }

    /**
     * @param  array<string,mixed>  $candidate
     * @param  array<string,mixed>  $state
     */
    private static function applyGrounding(array $candidate, array &$state): void
    {
        $queries = $candidate['groundingMetadata']['webSearchQueries'] ?? null;
        if (is_array($queries)) {
            $state['searchQueriesGrounded'] = max((int) $state['searchQueriesGrounded'], count($queries));
        }
    }

    /**
     * @param  array<string,mixed>  $part
     * @param  array<string,mixed>  $state
     * @return iterable<array<string,mixed>>
     */
    private static function emitPart(array $part, array &$state): iterable
    {
        if (is_string($part['text'] ?? null) && $part['text'] !== '') {
            if (($part['thought'] ?? false) === true) {
                yield ['type' => 'thinking', 'content' => $part['text']];
            } else {
                yield ['type' => 'text', 'content' => $part['text']];
            }

            return;
        }
        if (is_array($part['toolCall'] ?? null)) {
            if (($part['toolCall']['toolType'] ?? null) === 'GOOGLE_SEARCH_WEB') {
                $queries = $part['toolCall']['args']['queries'] ?? null;
                $state['searchQueriesInvoked'] = (int) $state['searchQueriesInvoked'] + (is_array($queries) ? count($queries) : 1);
            }

            return;
        }
        if (is_array($part['functionCall'] ?? null)) {
            $state['toolCounter'] = (int) $state['toolCounter'] + 1;
            $id = 'call_'.$state['toolCounter'];
            $name = (string) ($part['functionCall']['name'] ?? '');
            $event = [
                'type' => 'tool_use',
                'id' => $id,
                'name' => $name,
                'input' => $part['functionCall']['args'] ?? new \stdClass,
            ];
            if (is_string($part['thoughtSignature'] ?? null) && $part['thoughtSignature'] !== '') {
                $event['signature'] = $part['thoughtSignature'];
            }
            yield ['type' => 'tool_use_start', 'id' => $id, 'name' => $name];
            yield $event;
        }
    }

    /** @param array<string,mixed> $state */
    private static function applyUsage(mixed $usage, array &$state): void
    {
        if (! is_array($usage)) {
            return;
        }
        if (is_int($usage['promptTokenCount'] ?? null)) {
            $state['inputTokens'] = $usage['promptTokenCount'];
        }
        if (is_int($usage['candidatesTokenCount'] ?? null)) {
            $state['candidateTokens'] = $usage['candidatesTokenCount'];
        }
        if (is_int($usage['thoughtsTokenCount'] ?? null)) {
            $state['reasoningOutputTokens'] = $usage['thoughtsTokenCount'];
        }
        if (is_int($usage['cachedContentTokenCount'] ?? null)) {
            $state['cachedInputTokens'] = $usage['cachedContentTokenCount'];
        }
    }

    /**
     * @param  array<string,mixed>  $state
     * @return array<string,mixed>
     */
    private static function snapshotUsage(array $state): array
    {
        $reasoning = $state['reasoningOutputTokens'];
        $out = [
            'inputTokens' => max(0, (int) $state['inputTokens'] - (int) $state['cachedInputTokens']),
            'outputTokens' => (int) $state['candidateTokens'] + (is_int($reasoning) ? $reasoning : 0),
        ];
        if (is_int($reasoning)) {
            $out['reasoningOutputTokens'] = $reasoning;
            if ($reasoning !== 0) {
                $out['meteredOutputTokens'] = (int) $state['candidateTokens'];
            }
        }
        if ((int) $state['cachedInputTokens'] > 0) {
            $out['cacheReadInputTokens'] = (int) $state['cachedInputTokens'];
        }
        $queries = max((int) $state['searchQueriesInvoked'], (int) $state['searchQueriesGrounded']);
        if ($queries > 0) {
            $out['webSearchRequests'] = $queries;
        }

        return $out;
    }

    /** @return array<string,string> */
    private static function parseUpstreamError(string $text): array
    {
        $parsed = json_decode($text, true);
        if (json_last_error() !== JSON_ERROR_NONE) {
            $trimmed = trim($text);

            return $trimmed !== '' && mb_strlen($trimmed) <= 500 ? ['message' => $trimmed] : [];
        }
        $err = is_array($parsed['error'] ?? null) ? $parsed['error'] : [];
        $type = is_string($err['type'] ?? null)
            ? $err['type']
            : (is_string($err['code'] ?? null) ? $err['code'] : (is_string($err['status'] ?? null) ? $err['status'] : null));
        $info = [];
        if ($type !== null && $type !== '') {
            $info['type'] = $type;
        }
        if (is_string($err['message'] ?? null) && $err['message'] !== '') {
            $info['message'] = mb_substr($err['message'], 0, 500);
        }

        return $info;
    }
}
