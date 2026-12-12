<?php

declare(strict_types=1);

namespace Molecule\AI;

use GuzzleHttp\ClientInterface;
use Illuminate\Support\Str;
use InvalidArgumentException;
use Psr\Http\Message\StreamInterface;

final readonly class Anthropic implements ChatProvider
{
    public function __construct(private ClientInterface $http, private string $key, private string $baseUrl = 'https://api.anthropic.com', private string $defaultModel = 'claude-opus-5-5', private int $maxTokens = 4096) {}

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
        $response = $this->http->request('POST', $url, ['headers' => $headers, 'json' => $body, 'stream' => $body['stream'], 'allow_redirects' => false, 'timeout' => 300, 'http_errors' => false]);
        if ($response->getStatusCode() >= 300) {
            yield ['type' => 'error', 'message' => 'AI service error. Please try again.', 'errorKey' => 'ai.error.apiError'];

            return;
        }
        if ($body['stream']) {
            $meta = ['requestId' => $id, 'endpoint' => $url];
            $trace = $response->getHeaderLine('request-id') ?: $response->getHeaderLine('x-request-id');
            if ($trace) {
                $meta['traceId'] = $trace;
            }
            yield from $this->stream($response->getBody(), $meta);

            return;
        }
        $data = json_decode((string) $response->getBody(), true, flags: JSON_THROW_ON_ERROR);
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
        while (! $stream->eof()) {
            $buffer .= $stream->read(4096);
            $lines = explode("\n", $buffer);
            $buffer = array_pop($lines);
            foreach ($lines as $line) {
                if (! str_starts_with($line, 'data:')) {
                    continue;
                }
                $event = json_decode(substr($line, 5), true);
                $type = $event['type'] ?? null;
                if ($type === 'message_start' || $type === 'message_delta') {
                    $message = $event['message'] ?? $event;
                    if (isset($message['id'])) {
                        $meta['responseId'] = $message['id'];
                    }
                    if (isset($message['model'])) {
                        $meta['model'] = $message['model'];
                    }
                    $usage = array_replace($usage, $message['usage'] ?? []);
                    if (! empty($message['usage'])) {
                        yield ['type' => 'usage', 'usage' => self::usage($usage)];
                    }
                } elseif ($type === 'content_block_start') {
                    $block = $event['content_block'];
                    if ($block['type'] === 'tool_use') {
                        $tool = ['id' => $block['id'], 'name' => $block['name']];
                        yield ['type' => 'tool_use_start'] + $tool;
                        $tool['json'] = '';
                    } elseif ($block['type'] === 'server_tool_use' && $block['name'] === 'web_search') {
                        $searches++;
                    }
                } elseif ($type === 'content_block_delta') {
                    $delta = $event['delta'];
                    if ($delta['type'] === 'text_delta') {
                        yield ['type' => 'text', 'content' => $delta['text']];
                    }
                    if ($delta['type'] === 'thinking_delta') {
                        yield ['type' => 'thinking', 'content' => $delta['thinking']];
                    }
                    if ($delta['type'] === 'input_json_delta' && $tool) {
                        $text = $delta['partial_json'];
                        if (! is_string($text)) {
                            throw new \UnexpectedValueException('Invalid tool JSON delta');
                        }
                        $tool['json'] .= $text;
                        yield ['type' => 'tool_input_delta', 'id' => $tool['id'], 'chars' => intdiv(strlen(mb_convert_encoding($text, 'UTF-16LE', 'UTF-8')), 2), 'text' => $text];
                    }
                } elseif ($type === 'content_block_stop' && $tool) {
                    yield ['type' => 'tool_use', 'id' => $tool['id'], 'name' => $tool['name'], 'input' => json_decode($tool['json']) ?? new \stdClass];
                    $tool = null;
                } elseif ($type === 'error') {
                    yield ['type' => 'error', 'message' => 'AI service error. Please try again.', 'errorKey' => 'ai.error.apiError'];

                    return;
                }
            }
        }
        $usage['server_tool_use']['web_search_requests'] ??= $searches;
        yield ['type' => 'done', 'usage' => self::usage($usage), 'provider' => $meta];
    }
}
