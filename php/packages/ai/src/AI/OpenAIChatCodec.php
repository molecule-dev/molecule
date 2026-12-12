<?php

declare(strict_types=1);

namespace Molecule\AI;

use GuzzleHttp\ClientInterface;
use GuzzleHttp\Exception\GuzzleException;
use Psr\Http\Message\ResponseInterface;
use Psr\Http\Message\StreamInterface;

final class OpenAIChatCodec
{
    /**
     * @param  list<mixed>  $messages
     * @param  array<string,mixed>  $options
     * @return list<array<string,mixed>>
     */
    public static function formatMessages(array $messages, ?string $system, array $options = []): array
    {
        $out = [];
        $cacheControl = is_array($options['cacheControl'] ?? null) ? $options['cacheControl'] : null;
        $supportsImages = ($options['supportsImages'] ?? true) !== false;
        $replayReasoning = ($options['replayReasoning'] ?? false) === true;
        $replayReasoningAlwaysOnTools = ($options['replayReasoningAlwaysOnTools'] ?? false) === true;
        $stringifySystemBlocks = ($options['stringifySystemBlocks'] ?? false) === true;

        if ($system !== null && $system !== '') {
            if ($cacheControl !== null) {
                $out[] = [
                    'role' => 'system',
                    'content' => [['type' => 'text', 'text' => $system, 'cache_control' => ['type' => 'ephemeral']]],
                ];
            } else {
                $out[] = ['role' => 'system', 'content' => $system];
            }
        }

        foreach ($messages as $m) {
            if (! is_array($m)) {
                continue;
            }
            $role = (string) ($m['role'] ?? 'user');
            $content = $m['content'] ?? '';
            if ($role === 'system' && $stringifySystemBlocks) {
                $out[] = ['role' => 'system', 'content' => is_string($content) ? $content : ''];

                continue;
            }
            if (is_string($content)) {
                $msg = ['role' => $role, 'content' => $content];
                if ($replayReasoning && $role === 'assistant' && is_string($m['reasoning'] ?? null) && $m['reasoning'] !== '') {
                    $msg['reasoning_content'] = $m['reasoning'];
                }
                $out[] = $msg;

                continue;
            }

            $parts = [];
            $toolCalls = [];
            $toolResults = [];
            foreach (is_array($content) ? $content : [] as $block) {
                if (! is_array($block)) {
                    continue;
                }
                $type = (string) ($block['type'] ?? '');
                if ($type === 'text') {
                    $parts[] = ['type' => 'text', 'text' => $block['text']];
                } elseif ($type === 'image') {
                    if ($supportsImages) {
                        $parts[] = [
                            'type' => 'image_url',
                            'image_url' => ['url' => 'data:'.($block['mediaType'] ?? 'image/png').';base64,'.($block['data'] ?? '')],
                        ];
                    }
                } elseif ($type === 'tool_use') {
                    $toolCalls[] = [
                        'id' => $block['id'],
                        'type' => 'function',
                        'function' => [
                            'name' => $block['name'],
                            'arguments' => json_encode($block['input'] ?? new \stdClass, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE),
                        ],
                    ];
                } elseif ($type === 'tool_result') {
                    $trContent = $block['content'] ?? '';
                    $toolResults[] = [
                        'role' => 'tool',
                        'tool_call_id' => $block['tool_use_id'],
                        'content' => is_string($trContent) ? $trContent : json_encode($trContent, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE),
                    ];
                } elseif (in_array($type, ['document', 'audio', 'video'], true)) {
                    $mediaType = is_string($block['mediaType'] ?? null) ? $block['mediaType'] : 'unknown';
                    $kind = ucfirst($type);
                    $parts[] = ['type' => 'text', 'text' => "[{$kind} attachment ({$mediaType}) ".mb_chr(0x2014, 'UTF-8').' not supported by this provider]'];
                }
            }

            if ($toolResults !== []) {
                foreach ($toolResults as $tr) {
                    $out[] = $tr;
                }
                if ($parts !== []) {
                    $out[] = ['role' => $role, 'content' => $parts];
                }
            } elseif ($toolCalls !== []) {
                $msg = [
                    'role' => 'assistant',
                    'content' => $parts !== [] ? $parts : null,
                ];
                if ($replayReasoningAlwaysOnTools) {
                    $legacy = is_string($m['_reasoning'] ?? null) ? $m['_reasoning'] : '';
                    $msg['reasoning_content'] = is_string($m['reasoning'] ?? null) ? $m['reasoning'] : $legacy;
                } elseif ($replayReasoning && is_string($m['reasoning'] ?? null) && $m['reasoning'] !== '') {
                    $msg['reasoning_content'] = $m['reasoning'];
                }
                $msg['tool_calls'] = $toolCalls;
                $out[] = $msg;
            } else {
                $msg = [
                    'role' => $role,
                    'content' => count($parts) === 1 && $parts[0]['type'] === 'text' ? $parts[0]['text'] : $parts,
                ];
                if ($replayReasoning && $role === 'assistant' && is_string($m['reasoning'] ?? null) && $m['reasoning'] !== '') {
                    $msg['reasoning_content'] = $m['reasoning'];
                }
                $out[] = $msg;
            }
        }

        return $out;
    }

    /**
     * @param  list<mixed>  $tools
     * @return list<array<string,mixed>>
     */
    public static function formatTools(array $tools): array
    {
        $out = [];
        foreach ($tools as $tool) {
            if (! is_array($tool)) {
                continue;
            }
            $out[] = [
                'type' => 'function',
                'function' => [
                    'name' => $tool['name'],
                    'description' => $tool['description'],
                    'parameters' => $tool['parameters'],
                ],
            ];
        }

        return $out;
    }

    /** @return array<string,string> */
    public static function parseUpstreamError(string $text, bool $codeFirst = false, bool $allowStringError = false): array
    {
        $parsed = json_decode($text, true);
        if (json_last_error() !== JSON_ERROR_NONE) {
            $trimmed = trim($text);

            return $trimmed !== '' && mb_strlen($trimmed) <= 500 ? ['message' => $trimmed] : [];
        }
        if (! is_array($parsed)) {
            return [];
        }
        $rawError = $parsed['error'] ?? null;
        $err = is_array($rawError) ? $rawError : [];
        if ($codeFirst) {
            $type = is_string($err['code'] ?? null) ? $err['code'] : (is_string($err['type'] ?? null) ? $err['type'] : null);
        } else {
            $type = is_string($err['type'] ?? null) ? $err['type'] : (is_string($err['code'] ?? null) ? $err['code'] : null);
        }
        if ($type === null && $allowStringError && is_string($parsed['code'] ?? null)) {
            $type = $parsed['code'];
        }
        $message = is_string($err['message'] ?? null) ? mb_substr($err['message'], 0, 500) : null;
        if ($message === null && $allowStringError && is_string($rawError) && $rawError !== '') {
            $message = mb_substr($rawError, 0, 500);
        }
        $info = [];
        if ($type !== null && $type !== '') {
            $info['type'] = $type;
        }
        if ($message !== null && $message !== '') {
            $info['message'] = $message;
        }

        return $info;
    }

    /** @return array{type:string,message:string,errorKey:string} */
    public static function streamErrorEvent(string $detail): array
    {
        $message = preg_match('/overload|capacity|503|529/i', $detail) === 1
            ? 'AI service is temporarily overloaded. Please try again in a moment.'
            : (preg_match('/rate.?limit|429|quota/i', $detail) === 1
                ? 'AI rate limit exceeded. Please try again shortly.'
                : 'AI service error. Please try again.');

        return ['type' => 'error', 'message' => $message, 'errorKey' => 'ai.error.apiError'];
    }

    /**
     * @param  array<string,string>  $headers
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>  $options
     * @return array{response:?ResponseInterface,rejectedBody:?string,transportError:bool}
     */
    public static function requestWithRetries(
        ClientInterface $http,
        string $url,
        array $headers,
        array $body,
        bool $stream,
        string $provider,
        string $model,
        array $options = [],
    ): array {
        $maxRetries = is_int($options['maxRetries'] ?? null) ? $options['maxRetries'] : 3;
        $retryStatuses = is_array($options['retryStatuses'] ?? null) ? $options['retryStatuses'] : [429, 503];
        $timeout = is_int($options['timeout'] ?? null) ? $options['timeout'] : 300;
        $allowRedirects = ($options['allowRedirects'] ?? true) !== false;
        $isQuotaExhausted = is_callable($options['isQuotaExhausted'] ?? null) ? $options['isQuotaExhausted'] : null;
        $codeFirst = ($options['codeFirst'] ?? false) === true;
        $allowStringError = ($options['allowStringError'] ?? false) === true;
        $onRateLimit = is_callable($options['onRateLimit'] ?? null) ? $options['onRateLimit'] : null;
        $sleep = is_callable($options['sleep'] ?? null) ? $options['sleep'] : null;
        $jitter = is_callable($options['jitter'] ?? null) ? $options['jitter'] : null;
        $readRetryBody = ($options['readRetryBody'] ?? true) !== false;

        $response = null;
        $rejectedBody = null;
        for ($attempt = 0; $attempt <= $maxRetries; $attempt++) {
            $rejectedBody = null;
            try {
                $response = $http->request('POST', $url, [
                    'headers' => $headers,
                    'json' => $body,
                    'stream' => $stream,
                    'allow_redirects' => $allowRedirects,
                    'timeout' => $timeout,
                    'http_errors' => false,
                ]);
            } catch (GuzzleException) {
                return ['response' => null, 'rejectedBody' => null, 'transportError' => true];
            }

            $status = $response->getStatusCode();
            if (in_array($status, $retryStatuses, true)) {
                $upstream = [];
                if ($readRetryBody) {
                    try {
                        $rejectedBody = $response->getBody()->getContents();
                    } catch (\RuntimeException) {
                        $rejectedBody = '';
                    }
                    $upstream = self::parseUpstreamError($rejectedBody, $codeFirst, $allowStringError);
                }
                $quota = $isQuotaExhausted !== null && $isQuotaExhausted($status, $upstream) === true;
                $willRetry = ! $quota && $attempt < $maxRetries;
                $retryAfter = $response->getHeaderLine('retry-after');
                $seconds = preg_match('/^\s*\+?(\d+)/', $retryAfter, $m) ? (int) $m[1] : null;
                $baseDelay = $seconds !== null ? min($seconds * 1000, 60000) : min(1000 * (2 ** $attempt), 30000);
                $delayMs = $willRetry ? $baseDelay + ($jitter !== null ? (int) $jitter() : random_int(0, 499)) : 0;

                if ($onRateLimit !== null) {
                    $notice = [
                        'provider' => $provider,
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
                        $onRateLimit($notice);
                    } catch (\Throwable) {
                    }
                }
                if ($willRetry) {
                    if ($sleep !== null) {
                        $sleep($delayMs);
                    } else {
                        usleep($delayMs * 1000);
                    }

                    continue;
                }
            }
            break;
        }

        return ['response' => $response, 'rejectedBody' => $rejectedBody, 'transportError' => false];
    }

    /**
     * @param  array<string,mixed>  $data
     * @param  array<string,mixed>  $options
     * @return iterable<array<string,mixed>>
     */
    public static function parseNonStreaming(array $data, array $options = []): iterable
    {
        $reasoningFallback = ($options['reasoningFallback'] ?? false) === true;
        $includeProvider = is_array($options['provider'] ?? null) ? $options['provider'] : null;
        if ($includeProvider !== null) {
            if (is_string($data['id'] ?? null) && $data['id'] !== '') {
                $includeProvider['responseId'] = $data['id'];
            }
            if (is_string($data['model'] ?? null) && $data['model'] !== '') {
                $includeProvider['model'] = $data['model'];
            }
        }
        $choices = is_array($data['choices'] ?? null) ? $data['choices'] : [];
        if ($choices !== [] && is_array($choices[0] ?? null)) {
            $message = is_array($choices[0]['message'] ?? null) ? $choices[0]['message'] : [];
            $thinking = $message['reasoning_content'] ?? ($reasoningFallback ? ($message['reasoning'] ?? null) : null);
            if (is_string($thinking) && $thinking !== '') {
                yield ['type' => 'thinking', 'content' => $thinking];
            }
            if (is_string($message['content'] ?? null) && $message['content'] !== '') {
                yield ['type' => 'text', 'content' => $message['content']];
            }
            foreach (is_array($message['tool_calls'] ?? null) ? $message['tool_calls'] : [] as $tc) {
                if (! is_array($tc)) {
                    continue;
                }
                $fn = is_array($tc['function'] ?? null) ? $tc['function'] : [];
                $args = is_string($fn['arguments'] ?? null) ? $fn['arguments'] : '';
                $decoded = $args !== '' ? json_decode($args, true) : [];
                yield [
                    'type' => 'tool_use',
                    'id' => (string) ($tc['id'] ?? ''),
                    'name' => (string) ($fn['name'] ?? ''),
                    'input' => json_last_error() === JSON_ERROR_NONE && $decoded !== null ? $decoded : new \stdClass,
                ];
            }
        }

        $usage = self::buildUsage(is_array($data['usage'] ?? null) ? $data['usage'] : [], $data, $options);
        $done = ['type' => 'done', 'usage' => $usage];
        if ($includeProvider !== null) {
            $done['provider'] = $includeProvider;
        }
        yield $done;
    }

    /**
     * @param  array<string,string>  $meta
     * @param  array<string,mixed>  $options
     * @return iterable<array<string,mixed>>
     */
    public static function parseStream(StreamInterface $stream, array $meta, ?string $endUserId, array $options = []): iterable
    {
        $reasoningFallback = ($options['reasoningFallback'] ?? false) === true;
        $rawUsage = [];
        $searched = false;
        /** @var array<int,array{id:string,name:string,args:string,started:bool}> $pending */
        $pending = [];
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
            foreach ($lines as $line) {
                if (! str_starts_with($line, 'data: ')) {
                    continue;
                }
                $json = trim(substr($line, 6));
                if ($json === '' || $json === '[DONE]') {
                    continue;
                }
                $event = json_decode($json, true);
                if (! is_array($event)) {
                    continue;
                }
                if (is_string($event['id'] ?? null)) {
                    $meta['responseId'] = $event['id'];
                }
                if (is_string($event['model'] ?? null)) {
                    $meta['model'] = $event['model'];
                }
                $echoUser = is_string($event['user'] ?? null) ? $event['user'] : null;
                $echoReq = is_string($event['request_id'] ?? null)
                    ? $event['request_id']
                    : (is_string($event['requestId'] ?? null) ? $event['requestId'] : null);
                if (($echoUser !== null && $endUserId !== null && $echoUser !== $endUserId)
                    || ($echoReq !== null && $echoReq !== ($meta['requestId'] ?? ''))) {
                    yield ['type' => 'error', 'message' => 'AI service error. Please try again.', 'errorKey' => 'ai.error.apiError'];

                    return;
                }
                if (is_array($event['error'] ?? null)) {
                    $err = $event['error'];
                    $detail = ($err['code'] ?? $err['type'] ?? '').' '.($err['message'] ?? '');
                    yield self::streamErrorEvent($detail);

                    return;
                }
                if (is_array($event['web_search'] ?? null) && $event['web_search'] !== []) {
                    $searched = true;
                }
                foreach (is_array($event['choices'] ?? null) ? $event['choices'] : [] as $choice) {
                    if (! is_array($choice)) {
                        continue;
                    }
                    $delta = is_array($choice['delta'] ?? null) ? $choice['delta'] : [];
                    $thinking = $delta['reasoning_content'] ?? ($reasoningFallback ? ($delta['reasoning'] ?? null) : null);
                    if (is_string($thinking) && $thinking !== '') {
                        $yielded = true;
                        yield ['type' => 'thinking', 'content' => $thinking];
                    }
                    if (is_string($delta['content'] ?? null) && $delta['content'] !== '') {
                        $yielded = true;
                        yield ['type' => 'text', 'content' => $delta['content']];
                    }
                    foreach (is_array($delta['tool_calls'] ?? null) ? $delta['tool_calls'] : [] as $tc) {
                        if (! is_array($tc)) {
                            continue;
                        }
                        $idx = (int) ($tc['index'] ?? 0);
                        $fn = is_array($tc['function'] ?? null) ? $tc['function'] : [];
                        $existing = $pending[$idx] ?? ['id' => (string) ($tc['id'] ?? ''), 'name' => '', 'args' => '', 'started' => false];
                        if (! empty($tc['id'])) {
                            $existing['id'] = (string) $tc['id'];
                        }
                        if (! empty($fn['name'])) {
                            $existing['name'] = (string) $fn['name'];
                        }
                        if (! $existing['started'] && $existing['id'] !== '' && $existing['name'] !== '') {
                            $existing['started'] = true;
                            $pending[$idx] = $existing;
                            $yielded = true;
                            yield ['type' => 'tool_use_start', 'id' => $existing['id'], 'name' => $existing['name']];
                        }
                        if (is_string($fn['arguments'] ?? null) && $fn['arguments'] !== '') {
                            $argChunk = $fn['arguments'];
                            $existing['args'] .= $argChunk;
                            $pending[$idx] = $existing;
                            $yielded = true;
                            yield [
                                'type' => 'tool_input_delta',
                                'id' => $existing['id'],
                                'chars' => intdiv(strlen(mb_convert_encoding($argChunk, 'UTF-16LE', 'UTF-8')), 2),
                                'text' => $argChunk,
                            ];
                        }
                        $pending[$idx] = $existing;
                    }
                    if (($choice['finish_reason'] ?? null) === 'tool_calls' && ($options['flushToolsOnFinishReason'] ?? false) === true) {
                        foreach ($pending as $tool) {
                            $decoded = $tool['args'] !== '' ? json_decode($tool['args'], true) : [];
                            $yielded = true;
                            yield [
                                'type' => 'tool_use',
                                'id' => $tool['id'],
                                'name' => $tool['name'],
                                'input' => json_last_error() === JSON_ERROR_NONE && $decoded !== null ? $decoded : new \stdClass,
                            ];
                        }
                        $pending = [];
                    }
                }
                if (is_array($event['usage'] ?? null)) {
                    $rawUsage = array_replace_recursive($rawUsage, $event['usage']);
                }
            }
            if (! $yielded && ! $final) {
                yield ['type' => 'keep_alive'];
            }
        }

        foreach ($pending as $tool) {
            $decoded = $tool['args'] !== '' ? json_decode($tool['args'], true) : [];
            yield [
                'type' => 'tool_use',
                'id' => $tool['id'],
                'name' => $tool['name'],
                'input' => json_last_error() === JSON_ERROR_NONE && $decoded !== null ? $decoded : new \stdClass,
            ];
        }

        $rootData = $searched ? ['web_search' => [true]] : [];
        yield ['type' => 'done', 'usage' => self::buildUsage($rawUsage, $rootData, $options), 'provider' => $meta];
    }

    /**
     * @param  array<string,mixed>  $usage
     * @param  array<string,mixed>  $rootData
     * @param  array<string,mixed>  $options
     * @return array<string,mixed>
     */
    public static function buildUsage(array $usage, array $rootData = [], array $options = []): array
    {
        $style = (string) ($options['usageStyle'] ?? 'openai');
        $promptTokens = (int) ($usage['prompt_tokens'] ?? 0);
        $completionTokens = (int) ($usage['completion_tokens'] ?? 0);
        $reasoning = $usage['completion_tokens_details']['reasoning_tokens'] ?? null;
        $details = is_array($usage['prompt_tokens_details'] ?? null) ? $usage['prompt_tokens_details'] : [];
        $cached = (int) ($details['cached_tokens'] ?? 0);

        if ($style === 'deepseek') {
            $hit = is_int($usage['prompt_cache_hit_tokens'] ?? null) ? $usage['prompt_cache_hit_tokens'] : $cached;
            $miss = is_int($usage['prompt_cache_miss_tokens'] ?? null) ? $usage['prompt_cache_miss_tokens'] : max(0, $promptTokens - $hit);
            $out = ['inputTokens' => $miss, 'outputTokens' => $completionTokens];
            if (is_int($reasoning)) {
                $out['reasoningOutputTokens'] = $reasoning;
            }
            if ($hit > 0) {
                $out['cacheReadInputTokens'] = $hit;
            }
            $toolSearch = $usage['server_tool_use']['tool_search'] ?? ($usage['tool_search'] ?? null);
            if (is_int($toolSearch) && $toolSearch > 0) {
                $out['webSearchRequests'] = $toolSearch;
            }

            return $out;
        }

        if ($style === 'xai') {
            $out = [
                'inputTokens' => max(0, $promptTokens - $cached),
                'outputTokens' => $completionTokens + (is_int($reasoning) ? $reasoning : 0),
            ];
            if (is_int($reasoning)) {
                $out['reasoningOutputTokens'] = $reasoning;
                if ($reasoning !== 0) {
                    $out['meteredOutputTokens'] = $completionTokens;
                }
            }
            $out['cacheReadInputTokens'] = $cached;
            $serverTools = $usage['num_server_side_tools_used'] ?? null;
            if (($options['meterServerTools'] ?? false) === true && is_int($serverTools) && $serverTools > 0) {
                $out['webSearchRequests'] = $serverTools;
            }

            return $out;
        }

        if ($style === 'alibaba') {
            $written = is_int($details['cache_creation_input_tokens'] ?? null)
                ? max(0, $details['cache_creation_input_tokens'])
                : (is_int($details['cache_write_tokens'] ?? null) ? max(0, $details['cache_write_tokens']) : 0);
            $out = [
                'inputTokens' => max(0, $promptTokens - $cached - $written),
                'outputTokens' => $completionTokens,
            ];
            if (is_int($reasoning)) {
                $out['reasoningOutputTokens'] = $reasoning;
            }
            if ($cached > 0) {
                $out['cacheReadInputTokens'] = $cached;
            }
            if ($written > 0) {
                $out['cacheCreationInputTokens'] = $written;
            }

            return $out;
        }

        if ($style === 'omitZeroCache') {
            $out = [
                'inputTokens' => max(0, $promptTokens - $cached),
                'outputTokens' => $completionTokens,
            ];
            if (is_int($reasoning)) {
                $out['reasoningOutputTokens'] = $reasoning;
            }
            if ($cached > 0) {
                $out['cacheReadInputTokens'] = $cached;
            }
            if (($options['checkWebSearchArray'] ?? false) === true && is_array($rootData['web_search'] ?? null) && $rootData['web_search'] !== []) {
                $out['webSearchRequests'] = 1;
            }

            return $out;
        }

        $out = [
            'inputTokens' => max(0, $promptTokens - $cached),
            'outputTokens' => $completionTokens,
        ];
        if (is_int($reasoning)) {
            $out['reasoningOutputTokens'] = $reasoning;
        }
        $out['cacheReadInputTokens'] = $cached;

        return $out;
    }

    public static function normalizedHostname(string $baseUrl): ?string
    {
        $host = parse_url($baseUrl, PHP_URL_HOST);
        if (! is_string($host) || $host === '') {
            return null;
        }

        return rtrim(strtolower($host), '.');
    }
}
