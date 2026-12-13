<?php

declare(strict_types=1);

namespace Molecule\AI;

use GuzzleHttp\ClientInterface;
use GuzzleHttp\Exception\GuzzleException;
use Illuminate\Support\Str;
use InvalidArgumentException;
use Psr\Http\Message\StreamInterface;

final readonly class Anthropic implements ChatProvider
{
    public function __construct(private ClientInterface $http, private string $key, private string $baseUrl = 'https://api.anthropic.com', private string $defaultModel = 'claude-opus-5-5', private int $maxTokens = 4096, private ?\Closure $onRateLimit = null, private ?\Closure $sleep = null, private ?\Closure $jitter = null) {}

    private static function toolId(string $id): string
    {
        if (preg_match('/^[A-Za-z0-9_-]+$/D', $id)) {
            return $id;
        }
        $hash = 0x811C9DC5;
        $safe = '';
        foreach (unpack('v*', mb_convert_encoding($id, 'UTF-16LE', 'UTF-8')) ?: [] as $unit) {
            $hash = (($hash ^ $unit) * 0x01000193) & 0xFFFFFFFF;
            $safe .= $unit < 128 && preg_match('/[A-Za-z0-9_-]/', chr($unit)) ? chr($unit) : '_';
        }

        return $safe.sprintf('_%08x', $hash);
    }

    /** @param array<string,mixed> $block
     * @return array<string,mixed> */
    private static function block(array $block): array
    {
        $type = $block['type'];

        return match ($type) {
            'text' => ['type' => 'text', 'text' => $block['text']],
            'image','document' => ['type' => $type, 'source' => ['type' => 'base64', 'media_type' => $block['mediaType'], 'data' => $block['data']]],
            'audio','video' => ['type' => 'text', 'text' => '['.ucfirst($type).' attachment ('.$block['mediaType'].') — not supported by this provider]'],
            'tool_use' => ['type' => $type, 'id' => self::toolId($block['id']), 'name' => $block['name'], 'input' => $block['input']],
            'tool_result' => ['type' => $type, 'tool_use_id' => self::toolId($block['tool_use_id']), 'content' => $block['content']],
            default => $block
        };
    }

    /** @param array<string,mixed> $params
     * @return array<string,mixed> */
    private function body(array $params): array
    {
        $messages = [];
        $system = ! empty($params['system']) ? [$params['system']] : [];
        foreach ($params['messages'] as $message) {
            $content = $message['content'];
            if ($message['role'] === 'system') {
                if (is_string($content)) {
                    $system[] = $content;
                } else {
                    foreach ($content as $block) {
                        if ($block['type'] === 'text') {
                            $system[] = $block['text'];
                        }
                    }
                }
            } else {
                $messages[] = ['role' => $message['role'], 'content' => is_string($content) ? $content : array_map(self::block(...), $content)];
            }
        }
        $body = ['model' => $params['model'] ?? $this->defaultModel, 'max_tokens' => $params['maxTokens'] ?? $this->maxTokens, 'messages' => $messages, 'stream' => ($params['stream'] ?? true) !== false] + ($params['extraBody'] ?? []);
        $cache = $params['cacheControl'] ?? null;
        if ($cache) {
            $body['cache_control'] = $cache;
        }
        if ($system) {
            $prompt = implode("\n\n", $system);
            $body['system'] = $cache ? [['type' => 'text', 'text' => $prompt, 'cache_control' => $cache]] : $prompt;
        }
        $tools = [];
        foreach ($params['tools'] ?? [] as $tool) {
            $tools[] = ['name' => $tool['name'], 'description' => $tool['description'], 'input_schema' => $tool['parameters']];
        }
        array_push($tools, ...($params['serverTools'] ?? []));
        if ($tools) {
            if ($cache) {
                $tools[array_key_last($tools)]['cache_control'] = $cache;
            }
            $body['tools'] = $tools;
            $choice = $params['toolChoice'] ?? null;
            if ($choice === 'required') {
                $body['tool_choice'] = ['type' => 'any'];
            } elseif (($choice['type'] ?? null) === 'tool') {
                $body['tool_choice'] = ['type' => 'tool', 'name' => $choice['name']];
            }
        }
        if (! empty($params['endUserId'])) {
            $body['metadata'] = ['user_id' => $params['endUserId']];
        }
        if (($params['speed'] ?? null) === 'fast') {
            $body['speed'] = 'fast';
        }
        if (isset($params['thinking']['effort'])) {
            $body['thinking'] = ['type' => 'adaptive'];
            $body['output_config'] = ['effort' => $params['thinking']['effort']];
        } elseif (isset($params['thinking'])) {
            $body['thinking'] = ['type' => 'enabled', 'budget_tokens' => $params['thinking']['budgetTokens']];
        } elseif (isset($params['temperature'])) {
            $body['temperature'] = $params['temperature'];
        }

        return $body;
    }

    /** @param array<string,mixed> $usage
     * @return array<string,mixed> */
    private static function usage(array $usage): array
    {
        $out = ['inputTokens' => $usage['input_tokens'] ?? 0, 'outputTokens' => $usage['output_tokens'] ?? 0];
        if (isset($usage['output_tokens_details']['thinking_tokens'])) {
            $out['reasoningOutputTokens'] = $usage['output_tokens_details']['thinking_tokens'];
        }
        foreach (['cache_creation_input_tokens' => 'cacheCreationInputTokens', 'cache_read_input_tokens' => 'cacheReadInputTokens'] as $field => $target) {
            if (! empty($usage[$field])) {
                $out[$target] = $usage[$field];
            }
        }
        $speed = $usage['speed'] ?? $usage['service_tier'] ?? null;
        if (in_array($speed, ['standard', 'fast'], true)) {
            $out['speed'] = $speed;
        }
        if (! empty($usage['server_tool_use']['web_search_requests'])) {
            $out['webSearchRequests'] = $usage['server_tool_use']['web_search_requests'];
        }

        return $out;
    }

    /** @return array{type:string,message:string,errorKey:string} */
    private static function failure(int $status = 0, string $detail = ''): array
    {
        $message = match (true) {
            $status === 429 => 'AI rate limit exceeded. Please try again shortly.',
            $status === 401 => 'AI service configuration error.',
            $status === 400 && preg_match('/prompt is too long|too many tokens|token.*limit|context.*length/i', $detail) === 1 => "Conversation too long for the model's context window. Use /compact to free space, or start a new conversation.",
            $status === 400 && preg_match('/credit balance|billing/i', $detail) === 1 => 'AI service is unavailable — provider credit balance too low.',
            $status === 400 => 'AI request was invalid — check the model and request parameters.',
            $status === 529 || $status === 503 => 'AI service is temporarily overloaded. Please try again in a moment.',
            default => 'AI service error. Please try again.',
        };

        return ['type' => 'error', 'message' => $message, 'errorKey' => 'ai.error.apiError'];
    }

    /** @return array<string,string> */
    private static function upstream(string $raw): array
    {
        $parsed = json_decode($raw, true);
        if (json_last_error() !== JSON_ERROR_NONE) {
            $text = trim($raw);

            return $text !== '' && mb_strlen($text) <= 500 ? ['message' => $text] : [];
        }
        $error = $parsed['error'] ?? [];
        $type = is_string($error['type'] ?? null) ? $error['type'] : ($error['code'] ?? null);
        $info = [];
        if (is_string($type) && $type !== '') {
            $info['type'] = $type;
        }
        if (is_string($error['message'] ?? null) && $error['message'] !== '') {
            $info['message'] = mb_substr($error['message'], 0, 500);
        }

        return $info;
    }

    private function retry(string $model, int $status, int $attempt, string $after, string $raw): bool
    {
        $willRetry = $attempt < 4;
        $seconds = preg_match('/^\s*\+?(\d+)/', $after, $match) ? (int) $match[1] : null;
        $delay = $seconds === null ? 1000 * (2 ** ($attempt - 1)) : min(60, $seconds) * 1000;
        $retryInMs = $willRetry ? $delay + ($this->jitter ? ($this->jitter)() : random_int(0, 499)) : 0;
        $notice = ['provider' => 'anthropic'] + compact('model', 'status', 'attempt', 'willRetry', 'retryInMs');
        if ($seconds !== null) {
            $notice['retryAfterSeconds'] = $seconds;
        }
        $info = self::upstream($raw);
        if ($info) {
            $notice['upstreamError'] = $info;
        }
        if ($this->onRateLimit) {
            try {
                ($this->onRateLimit)($notice);
            } catch (\Throwable) {
                error_log('onRateLimit callback threw');
            }
        }
        if ($willRetry) {
            if ($this->sleep) {
                ($this->sleep)($retryInMs);
            } else {
                usleep($retryInMs * 1000);
            }
        }

        return $willRetry;
    }

    public function chat(array $params): iterable
    {
        if ($this->key === '' && $this->baseUrl === 'https://api.anthropic.com') {
            throw new InvalidArgumentException('ANTHROPIC_API_KEY is not set. Add it to your environment to use the Anthropic Claude AI provider.');
        }
        $body = $this->body($params);
        $id = $params['requestId'] ?? (string) Str::uuid();
        $url = $this->baseUrl.'/v1/messages';
        $headers = ['anthropic-version' => '2023-06-01', 'X-Mol-Request-Id' => $id];
        if ($this->key !== '') {
            $headers['x-api-key'] = $this->key;
        }
        $beta = [];
        if (isset($params['thinking']) && ! isset($params['thinking']['effort'])) {
            $beta[] = 'interleaved-thinking-2025-05-14';
        }
        if (isset($body['speed'])) {
            $beta[] = 'fast-mode-2026-02-01';
        }
        if ($beta) {
            $headers['anthropic-beta'] = implode(',', $beta);
        }
        $deadline = microtime(true) + 300;
        for ($attempt = 1; ; $attempt++) {
            $timeout = $deadline - microtime(true);
            if ($timeout <= 0) {
                yield self::failure();

                return;
            }
            try {
                $response = $this->http->request('POST', $url, ['headers' => $headers, 'json' => $body, 'stream' => $body['stream'], 'allow_redirects' => false, 'timeout' => $timeout, 'http_errors' => false]);
            } catch (GuzzleException) {
                yield self::failure();

                return;
            }
            $status = $response->getStatusCode();
            if ($status >= 200 && $status < 300) {
                break;
            }
            try {
                $raw = $response->getBody()->getContents();
            } catch (\RuntimeException) {
                $raw = '';
            }
            if (in_array($status, [429, 529, 503], true) && $this->retry($body['model'], $status, $attempt, $response->getHeaderLine('retry-after'), $raw)) {
                continue;
            }
            $detail = json_decode($raw, true)['error']['message'] ?? null;
            if (! is_string($detail)) {
                $detail = json_last_error() !== JSON_ERROR_NONE && mb_strlen($raw) < 200 ? $raw : '';
            }
            yield self::failure($status, $detail);

            return;
        }
        if ($body['stream']) {
            $meta = ['requestId' => $id, 'endpoint' => $url];
            $trace = $response->getHeaderLine('request-id') ?: $response->getHeaderLine('x-request-id');
            if ($trace) {
                $meta['traceId'] = $trace;
            }
            try {
                yield from $this->stream($response->getBody(), $meta);
            } catch (\RuntimeException) {
                yield self::failure();
            } finally {
                $response->getBody()->close();
            }

            return;
        }
        try {
            $data = json_decode($response->getBody()->getContents(), true, flags: JSON_THROW_ON_ERROR);
        } catch (\RuntimeException|\JsonException) {
            yield self::failure();

            return;
        }
        foreach ($data['content'] ?? [] as $block) {
            $type = $block['type'];
            if ($type === 'text' || $type === 'thinking') {
                yield ['type' => $type, 'content' => $block[$type]];
            }
            if ($type === 'tool_use') {
                yield array_intersect_key($block, array_flip(['type', 'id', 'name', 'input']));
            }
        }
        yield ['type' => 'done', 'usage' => self::usage($data['usage'] ?? [])];
    }

    /** @param array<string,string> $meta
     * @return iterable<array<string,mixed>> */
    private function stream(StreamInterface $stream, array $meta): iterable
    {
        $usage = [];
        $tool = null;
        $buffer = '';
        $searches = 0;
        $thinking = false;
        while (! $stream->eof() || $buffer !== '') {
            $final = $stream->eof();
            $emitted = false;
            if ($final) {
                $buffer .= "\n";
            } else {
                $chunk = $stream->read(4096);
                if ($chunk === '') {
                    continue;
                }
                $buffer .= $chunk;
            }
            $lines = explode("\n", $buffer);
            $buffer = array_pop($lines);
            foreach ($lines as $line) {
                if (! str_starts_with($line, 'data: ')) {
                    continue;
                }
                $event = json_decode(substr($line, 5), true);
                $type = $event['type'] ?? null;
                $echo = $event['request_id'] ?? $event['requestId'] ?? null;
                if (is_string($echo) && $echo !== $meta['requestId']) {
                    $emitted = true;
                    yield ['type' => 'error', 'message' => 'ai.error.apiError', 'errorKey' => 'ai.error.apiError'];

                    return;
                }
                if ($type === 'message_start' || $type === 'message_delta') {
                    $message = $event['message'] ?? $event;
                    if (isset($message['id'])) {
                        $meta['responseId'] = $message['id'];
                    }
                    if (isset($message['model'])) {
                        $meta['model'] = $message['model'];
                    }
                    $usage = array_replace($usage, $message['usage'] ?? []);
                    if (($type === 'message_start' && isset($message['usage'])) || ! empty($message['usage']['output_tokens']) || isset($message['usage']['output_tokens_details']['thinking_tokens'])) {
                        $emitted = true;
                        yield ['type' => 'usage', 'usage' => self::usage($usage)];
                    }
                } elseif ($type === 'content_block_start') {
                    $block = $event['content_block'];
                    if ($block['type'] === 'thinking') {
                        $thinking = true;
                    } elseif ($block['type'] === 'tool_use') {
                        $tool = ['id' => $block['id'], 'name' => $block['name']];
                        $emitted = true;
                        yield ['type' => 'tool_use_start'] + $tool;
                        $tool['json'] = '';
                    } elseif ($block['type'] === 'server_tool_use' && $block['name'] === 'web_search') {
                        $searches++;
                    }
                } elseif ($type === 'content_block_delta') {
                    $delta = $event['delta'];
                    if ($delta['type'] === 'text_delta') {
                        $emitted = true;
                        yield ['type' => 'text', 'content' => $delta['text']];
                    }
                    if ($thinking && $delta['type'] === 'thinking_delta') {
                        $emitted = true;
                        yield ['type' => 'thinking', 'content' => $delta['thinking']];
                    }
                    if ($delta['type'] === 'input_json_delta' && $tool) {
                        $text = $delta['partial_json'];
                        if (! is_string($text)) {
                            throw new \UnexpectedValueException('Invalid tool JSON delta');
                        }
                        $tool['json'] .= $text;
                        $emitted = true;
                        yield ['type' => 'tool_input_delta', 'id' => $tool['id'], 'chars' => intdiv(strlen(mb_convert_encoding($text, 'UTF-16LE', 'UTF-8')), 2), 'text' => $text];
                    }
                } elseif ($type === 'content_block_stop') {
                    $thinking = false;
                    if (! $tool) {
                        continue;
                    }
                    $emitted = true;
                    yield ['type' => 'tool_use', 'id' => $tool['id'], 'name' => $tool['name'], 'input' => json_decode($tool['json']) ?? new \stdClass];
                    $tool = null;
                } elseif ($type === 'error') {
                    yield self::failure(match ($event['error']['type'] ?? null) {
                        'rate_limit_error' => 429,'overloaded_error' => 529,default => 0
                    });

                    return;
                }
            }
            if (! $emitted && ! $final) {
                yield ['type' => 'keep_alive'];
            }
        }
        if ($tool) {
            yield ['type' => 'tool_use', 'id' => $tool['id'], 'name' => $tool['name'], 'input' => json_decode($tool['json']) ?? new \stdClass];
        }
        $usage['server_tool_use']['web_search_requests'] ??= $searches;
        yield ['type' => 'done', 'usage' => self::usage($usage), 'provider' => $meta];
    }
}
