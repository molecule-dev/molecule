<?php

declare(strict_types=1);

namespace Molecule\AI;

use Psr\Http\Message\StreamInterface;

final class ResponsesApiCodec
{
    /** @var list<string> */
    private const array REPLAYED_ITEM_TYPES = ['reasoning', 'web_search_call'];

    /**
     * @param  array<string,mixed>  $params
     * @param  array<string,mixed>  $options
     * @return array<string,mixed>
     */
    public static function buildBody(array $params, string $model, int $maxTokens, bool $useStream, array $options = []): array
    {
        $prefix = (string) ($options['replayPrefix'] ?? 'openai-responses-items:v1:');
        $systemMode = (string) ($options['systemMode'] ?? 'developer'); // developer | instructions | system
        $endUserField = (string) ($options['endUserField'] ?? 'safety_identifier');
        $includeEncrypted = ($options['includeEncrypted'] ?? true) === true;
        $strictFalse = ($options['strictFalse'] ?? true) === true;
        $requestIdMetadata = is_string($options['requestIdMetadata'] ?? null) ? $options['requestIdMetadata'] : null;

        $body = is_array($params['extraBody'] ?? null) ? $params['extraBody'] : [];
        if (! empty($params['endUserId']) && $endUserField !== '') {
            $body[$endUserField] = $params['endUserId'];
        }
        $body['model'] = $model;
        $system = is_string($params['system'] ?? null) && $params['system'] !== '' ? $params['system'] : null;
        if ($system !== null && $systemMode === 'instructions') {
            $body['instructions'] = $system;
        }
        $messages = is_array($params['messages'] ?? null) ? array_values($params['messages']) : [];
        $body['input'] = self::formatInput($messages, $model, $systemMode === 'instructions' ? null : $system, $prefix, $systemMode === 'system' ? 'system' : 'developer');
        $body['max_output_tokens'] = $maxTokens;
        $body['store'] = false;
        if ($includeEncrypted) {
            $body['include'] = ['reasoning.encrypted_content'];
        }
        if ($requestIdMetadata !== null) {
            $body['metadata'] = ['mol_request_id' => $requestIdMetadata];
        }
        if (array_key_exists('temperature', $params) && $params['temperature'] !== null) {
            $body['temperature'] = $params['temperature'];
        }
        if (! empty($params['thinking']['effort'])) {
            $body['reasoning'] = ['effort' => $params['thinking']['effort']];
        }

        $tools = self::formatTools(
            is_array($params['tools'] ?? null) ? array_values($params['tools']) : [],
            is_array($params['serverTools'] ?? null) ? array_values($params['serverTools']) : [],
            $strictFalse,
        );
        if ($tools !== []) {
            $body['tools'] = $tools;
            $choice = $params['toolChoice'] ?? null;
            if ($choice === 'required') {
                $body['tool_choice'] = 'required';
            } elseif (is_array($choice) && ($choice['type'] ?? null) === 'tool') {
                $body['tool_choice'] = ['type' => 'function', 'name' => $choice['name']];
            }
        }
        if ($useStream) {
            $body['stream'] = true;
        }

        return $body;
    }

    /**
     * @param  list<mixed>  $messages
     * @return list<array<string,mixed>>
     */
    public static function formatInput(array $messages, string $model, ?string $system, string $prefix, string $systemRole = 'developer'): array
    {
        $out = [];
        if ($system !== null && $system !== '') {
            $out[] = ['role' => $systemRole, 'content' => $system];
        }
        foreach ($messages as $m) {
            if (! is_array($m)) {
                continue;
            }
            $role = (string) ($m['role'] ?? 'user');
            $content = $m['content'] ?? '';
            if (is_string($content)) {
                $out[] = ['role' => $role, 'content' => $content];

                continue;
            }
            /** @var list<array<string,mixed>> $parts */
            $parts = [];
            $flush = static function () use (&$parts, &$out, $role): void {
                if ($parts !== []) {
                    $out[] = ['role' => $role, 'content' => $parts];
                    $parts = [];
                }
            };
            foreach (is_array($content) ? $content : [] as $block) {
                if (! is_array($block)) {
                    continue;
                }
                $type = (string) ($block['type'] ?? '');
                if ($type === 'tool_use') {
                    $flush();
                    foreach (self::replayedItems(is_string($block['signature'] ?? null) ? $block['signature'] : null, $model, $prefix) as $item) {
                        $out[] = $item;
                    }
                    $out[] = [
                        'type' => 'function_call',
                        'call_id' => $block['id'],
                        'name' => $block['name'],
                        'arguments' => json_encode($block['input'] ?? new \stdClass, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE),
                    ];
                } elseif ($type === 'tool_result') {
                    $flush();
                    $trContent = $block['content'] ?? '';
                    $out[] = [
                        'type' => 'function_call_output',
                        'call_id' => $block['tool_use_id'],
                        'output' => is_string($trContent) ? $trContent : json_encode($trContent, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE),
                    ];
                } else {
                    $parts[] = self::formatPart($block, $role);
                }
            }
            $flush();
        }

        return $out;
    }

    /**
     * @param  list<mixed>  $tools
     * @param  list<mixed>  $serverTools
     * @return list<array<string,mixed>>
     */
    public static function formatTools(array $tools, array $serverTools, bool $strictFalse = true): array
    {
        $out = [];
        foreach ($tools as $tool) {
            if (! is_array($tool)) {
                continue;
            }
            $entry = [
                'type' => 'function',
                'name' => $tool['name'],
                'description' => $tool['description'],
                'parameters' => $tool['parameters'],
            ];
            if ($strictFalse) {
                $entry['strict'] = false;
            }
            $out[] = $entry;
        }
        foreach ($serverTools as $st) {
            if (! is_array($st)) {
                continue;
            }
            $copy = $st;
            unset($copy['name']);
            $out[] = $copy;
        }

        return $out;
    }

    /**
     * @param  array<string,mixed>  $data
     * @param  array<string,mixed>  $options
     * @return iterable<array<string,mixed>>
     */
    public static function parseNonStreaming(array $data, string $model, array $options = []): iterable
    {
        $prefix = (string) ($options['replayPrefix'] ?? 'openai-responses-items:v1:');
        $replayBuffer = [];
        $webSearchCalls = 0;

        foreach (is_array($data['output'] ?? null) ? $data['output'] : [] as $item) {
            if (! is_array($item)) {
                continue;
            }
            $type = (string) ($item['type'] ?? '');
            if ($type === 'web_search_call') {
                $webSearchCalls++;
            }
            if (in_array($type, self::REPLAYED_ITEM_TYPES, true)) {
                $replayBuffer[] = $item;
            }
            if ($type === 'reasoning') {
                foreach (is_array($item['content'] ?? null) ? $item['content'] : [] as $part) {
                    if (is_array($part) && ($part['type'] ?? null) === 'reasoning_text' && is_string($part['text'] ?? null) && $part['text'] !== '') {
                        yield ['type' => 'thinking', 'content' => $part['text']];
                    }
                }
            } elseif ($type === 'message') {
                foreach (is_array($item['content'] ?? null) ? $item['content'] : [] as $part) {
                    if (is_array($part) && ($part['type'] ?? null) === 'output_text' && is_string($part['text'] ?? null) && $part['text'] !== '') {
                        yield ['type' => 'text', 'content' => $part['text']];
                    }
                }
            } elseif ($type === 'function_call') {
                $event = [
                    'type' => 'tool_use',
                    'id' => (string) ($item['call_id'] ?? ''),
                    'name' => (string) ($item['name'] ?? ''),
                    'input' => self::parseArgs($item['arguments'] ?? null),
                ];
                if ($replayBuffer !== []) {
                    $event['signature'] = $prefix.json_encode(['model' => $model, 'items' => $replayBuffer], JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
                    $replayBuffer = [];
                }
                yield $event;
            }
        }

        yield ['type' => 'done', 'usage' => self::buildUsage(is_array($data['usage'] ?? null) ? $data['usage'] : [], $webSearchCalls, $data, $options)];
    }

    /**
     * @param  array<string,string>  $meta
     * @param  array<string,mixed>  $options
     * @return iterable<array<string,mixed>>
     */
    public static function parseStream(StreamInterface $stream, string $model, array $meta, ?string $endUserId, array $options = []): iterable
    {
        $prefix = (string) ($options['replayPrefix'] ?? 'openai-responses-items:v1:');
        $usage = null;
        /** @var array<string,array{callId:string,name:string}> $calls */
        $calls = [];
        $replayBuffer = [];
        $webSearchCalls = 0;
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
                $event = json_decode($json, true);
                if (! is_array($event)) {
                    continue;
                }
                $envelope = is_array($event['response'] ?? null) ? $event['response'] : [];
                if (is_string($envelope['id'] ?? null)) {
                    $meta['responseId'] = $envelope['id'];
                }
                if (is_string($envelope['model'] ?? null)) {
                    $meta['model'] = $envelope['model'];
                }
                $echoUser = is_string($envelope['user'] ?? null) ? $envelope['user'] : null;
                $echoReq = is_string($event['request_id'] ?? null)
                    ? $event['request_id']
                    : (is_string($event['requestId'] ?? null) ? $event['requestId'] : (is_string($envelope['metadata']['mol_request_id'] ?? null) ? $envelope['metadata']['mol_request_id'] : null));
                if (($echoUser !== null && $endUserId !== null && $echoUser !== $endUserId)
                    || ($echoReq !== null && $echoReq !== ($meta['requestId'] ?? ''))) {
                    yield ['type' => 'error', 'message' => 'AI service error. Please try again.', 'errorKey' => 'ai.error.apiError'];

                    return;
                }

                $type = (string) ($event['type'] ?? '');
                $item = is_array($event['item'] ?? null) ? $event['item'] : null;
                if ($type === 'response.output_text.delta') {
                    if (is_string($event['delta'] ?? null) && $event['delta'] !== '') {
                        $yielded = true;
                        yield ['type' => 'text', 'content' => $event['delta']];
                    }
                } elseif ($type === 'response.reasoning_text.delta') {
                    if (is_string($event['delta'] ?? null) && $event['delta'] !== '') {
                        $yielded = true;
                        yield ['type' => 'thinking', 'content' => $event['delta']];
                    }
                } elseif ($type === 'response.output_item.added') {
                    if (($item['type'] ?? null) === 'web_search_call') {
                        $webSearchCalls++;
                        $yielded = true;
                        $snap = $usage !== null
                            ? array_merge($usage, ['webSearchRequests' => $webSearchCalls])
                            : ['inputTokens' => 0, 'outputTokens' => 0, 'webSearchRequests' => $webSearchCalls];
                        yield ['type' => 'usage', 'usage' => $snap];
                    } elseif (($item['type'] ?? null) === 'function_call') {
                        $callId = (string) ($item['call_id'] ?? '');
                        $name = (string) ($item['name'] ?? '');
                        $calls[(string) ($item['id'] ?? '')] = ['callId' => $callId, 'name' => $name];
                        $yielded = true;
                        yield ['type' => 'tool_use_start', 'id' => $callId, 'name' => $name];
                    }
                } elseif ($type === 'response.function_call_arguments.delta') {
                    $call = $calls[(string) ($event['item_id'] ?? '')] ?? null;
                    if ($call !== null && is_string($event['delta'] ?? null)) {
                        $yielded = true;
                        yield [
                            'type' => 'tool_input_delta',
                            'id' => $call['callId'],
                            'chars' => intdiv(strlen(mb_convert_encoding($event['delta'], 'UTF-16LE', 'UTF-8')), 2),
                            'text' => $event['delta'],
                        ];
                    }
                } elseif ($type === 'response.output_item.done') {
                    if (($item['type'] ?? null) === 'function_call') {
                        unset($calls[(string) ($item['id'] ?? '')]);
                        $ev = [
                            'type' => 'tool_use',
                            'id' => (string) ($item['call_id'] ?? ''),
                            'name' => (string) ($item['name'] ?? ''),
                            'input' => self::parseArgs($item['arguments'] ?? null),
                        ];
                        if ($replayBuffer !== []) {
                            $ev['signature'] = $prefix.json_encode(['model' => $model, 'items' => $replayBuffer], JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
                            $replayBuffer = [];
                        }
                        $yielded = true;
                        yield $ev;
                    } elseif ($item !== null && in_array((string) ($item['type'] ?? ''), self::REPLAYED_ITEM_TYPES, true)) {
                        $replayBuffer[] = $item;
                    }
                } elseif ($type === 'response.completed' || $type === 'response.incomplete') {
                    $usage = self::buildUsage(is_array($envelope['usage'] ?? null) ? $envelope['usage'] : [], $webSearchCalls, $envelope, $options);
                } elseif ($type === 'response.failed' || $type === 'error') {
                    $err = $type === 'error' ? $event : (is_array($envelope['error'] ?? null) ? $envelope['error'] : []);
                    $detail = ($err['code'] ?? $err['type'] ?? '').' '.($err['message'] ?? '');
                    yield OpenAIChatCodec::streamErrorEvent($detail);

                    return;
                }
            }
            if (! $yielded && ! $final) {
                yield ['type' => 'keep_alive'];
            }
        }

        if ($usage === null) {
            yield ['type' => 'error', 'message' => 'AI service error. Please try again.', 'errorKey' => 'ai.error.apiError'];

            return;
        }
        yield ['type' => 'done', 'usage' => $usage, 'provider' => $meta];
    }

    /**
     * @param  array<string,mixed>  $usage
     * @param  array<string,mixed>  $envelope
     * @param  array<string,mixed>  $options
     * @return array<string,mixed>
     */
    private static function buildUsage(array $usage, int $webSearchCalls, array $envelope, array $options): array
    {
        $cached = (int) ($usage['input_tokens_details']['cached_tokens'] ?? 0);
        $written = (int) ($usage['input_tokens_details']['cache_write_tokens'] ?? 0);
        $reasoning = $usage['output_tokens_details']['reasoning_tokens'] ?? null;
        $xToolsSearch = $usage['x_tools']['web_search']['count'] ?? null;
        $toolUsageSearch = $envelope['tool_usage']['web_search']['num_requests'] ?? null;
        $searches = max(
            $webSearchCalls,
            is_int($xToolsSearch) ? $xToolsSearch : 0,
            is_int($toolUsageSearch) ? $toolUsageSearch : 0,
        );

        $out = [
            'inputTokens' => max(0, (int) ($usage['input_tokens'] ?? 0) - $cached - $written),
            'outputTokens' => (int) ($usage['output_tokens'] ?? 0),
        ];
        if (is_int($reasoning)) {
            $out['reasoningOutputTokens'] = $reasoning;
        }
        if (($options['omitZeroCache'] ?? false) === true) {
            if ($cached > 0) {
                $out['cacheReadInputTokens'] = $cached;
            }
        } else {
            $out['cacheReadInputTokens'] = $cached;
        }
        if ($written > 0) {
            $out['cacheCreationInputTokens'] = $written;
        }
        if ($searches > 0) {
            $out['webSearchRequests'] = $searches;
        }

        return $out;
    }

    /**
     * @return list<array<string,mixed>>
     */
    private static function replayedItems(?string $signature, string $model, string $prefix): array
    {
        if ($signature === null || ! str_starts_with($signature, $prefix)) {
            return [];
        }
        $payload = json_decode(substr($signature, strlen($prefix)), true);
        if (! is_array($payload) || ! is_array($payload['items'] ?? null)) {
            return [];
        }
        $items = array_values(array_filter($payload['items'], 'is_array'));
        if (($payload['model'] ?? null) === $model) {
            return $items;
        }

        return array_values(array_filter($items, static fn (array $i): bool => ($i['type'] ?? null) !== 'reasoning'));
    }

    /**
     * @param  array<string,mixed>  $block
     * @return array<string,mixed>
     */
    private static function formatPart(array $block, string $role): array
    {
        $textType = $role === 'assistant' ? 'output_text' : 'input_text';
        $type = (string) ($block['type'] ?? '');

        return match ($type) {
            'text' => ['type' => $textType, 'text' => $block['text']],
            'image' => ['type' => 'input_image', 'image_url' => 'data:'.($block['mediaType'] ?? 'image/png').';base64,'.($block['data'] ?? '')],
            'document', 'audio', 'video' => [
                'type' => $textType,
                'text' => '['.ucfirst($type).' attachment ('.($block['mediaType'] ?? 'unknown').') '.mb_chr(0x2014, 'UTF-8').' not supported by this provider]',
            ],
            default => ['type' => $textType, 'text' => ''],
        };
    }

    private static function parseArgs(mixed $args): mixed
    {
        if (! is_string($args) || $args === '') {
            return new \stdClass;
        }
        $decoded = json_decode($args, true);

        return json_last_error() === JSON_ERROR_NONE && $decoded !== null ? $decoded : new \stdClass;
    }
}
