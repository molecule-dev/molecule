<?php

declare(strict_types=1);

namespace Molecule\Tests;

use GuzzleHttp\Client;
use GuzzleHttp\Exception\ConnectException;
use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\HandlerStack;
use GuzzleHttp\Middleware;
use GuzzleHttp\Psr7\Request;
use GuzzleHttp\Psr7\Response;
use Molecule\AI\Alibaba;
use Molecule\AI\ChatProvider;
use Molecule\AI\DeepSeek;
use Molecule\AI\Google;
use Molecule\AI\Local;
use Molecule\AI\MiniMax;
use Molecule\AI\Moonshot;
use Molecule\AI\OpenAI;
use Molecule\AI\XAI;
use Molecule\AI\Zhipu;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;
use Throwable;

final class AiChatProvidersTest extends TestCase
{
    /** @return array<string,mixed> */
    private static function reference(): array
    {
        static $ref;

        return $ref ??= json_decode(
            (new Process(['node', __DIR__.'/published/ai-chat-providers.mjs'], null, [
                'OPENAI_API_KEY' => false,
                'OPENAI_BASE_URL' => false,
                'GOOGLE_AI_API_KEY' => false,
                'GOOGLE_AI_BASE_URL' => false,
                'GOOGLE_AI_MODEL' => false,
                'DEEPSEEK_API_KEY' => false,
                'DEEPSEEK_BASE_URL' => false,
                'DEEPSEEK_COMPLETIONS_PATH' => false,
                'XAI_API_KEY' => false,
                'XAI_BASE_URL' => false,
                'DASHSCOPE_API_KEY' => false,
                'ALIBABA_API_KEY' => false,
                'DASHSCOPE_BASE_URL' => false,
                'DASHSCOPE_COMPLETIONS_PATH' => false,
                'MINIMAX_API_KEY' => false,
                'MINIMAX_BASE_URL' => false,
                'MINIMAX_COMPLETIONS_PATH' => false,
                'MOONSHOT_API_KEY' => false,
                'MOONSHOT_BASE_URL' => false,
                'MOONSHOT_COMPLETIONS_PATH' => false,
                'KIMI_REASONING_EFFORT' => false,
                'ZHIPU_API_KEY' => false,
                'ZHIPU_BASE_URL' => false,
                'ZHIPU_COMPLETIONS_PATH' => false,
                'LOCAL_AI_API_KEY' => false,
                'LOCAL_AI_BASE_URL' => false,
                'OLLAMA_BASE_URL' => false,
                'LOCAL_AI_MODEL' => false,
            ]))->mustRun()->getOutput(),
            true,
            flags: JSON_THROW_ON_ERROR,
        );
    }

    /** @return list<array<string,mixed>> */
    private static function commonMessages(): array
    {
        return [
            ['role' => 'system', 'content' => [['type' => 'text', 'text' => 'sys-extra']]],
            [
                'role' => 'user',
                'content' => [
                    ['type' => 'text', 'text' => 'hello'],
                    ['type' => 'image', 'mediaType' => 'image/png', 'data' => 'AQID'],
                ],
            ],
            [
                'role' => 'assistant',
                'reasoning' => 'prior thought',
                'content' => [
                    ['type' => 'text', 'text' => 'checking'],
                    ['type' => 'tool_use', 'id' => 'call_1', 'name' => 'lookup', 'input' => ['id' => 7]],
                ],
            ],
            ['role' => 'user', 'content' => [['type' => 'tool_result', 'tool_use_id' => 'call_1', 'content' => 'found']]],
        ];
    }

    /** @return list<array<string,mixed>> */
    private static function commonTools(): array
    {
        return [
            ['name' => 'lookup', 'description' => 'Find item', 'parameters' => ['type' => 'object', 'properties' => ['id' => ['type' => 'number']]]],
        ];
    }

    /**
     * @param  list<mixed>  $frames
     */
    private static function sse(array $frames): string
    {
        $out = '';
        foreach ($frames as $f) {
            $out .= 'data: '.(is_string($f) ? $f : json_encode($f, JSON_THROW_ON_ERROR))."\n\n";
        }

        return $out;
    }

    /**
     * @param  list<array{0:string,1:array<string,mixed>}>  $frames
     */
    private static function namedSse(array $frames): string
    {
        $out = '';
        foreach ($frames as [$ev, $data]) {
            $out .= "event: {$ev}\ndata: ".json_encode($data, JSON_THROW_ON_ERROR)."\n\n";
        }

        return $out;
    }

    /**
     * @param  array<string,mixed>  $extra
     * @return array<string,mixed>
     */
    private static function chatNonStreamJson(array $extra = []): array
    {
        return array_merge([
            'id' => 'cmpl-1',
            'model' => 'returned-model',
            'choices' => [[
                'index' => 0,
                'message' => [
                    'role' => 'assistant',
                    'reasoning_content' => 'thought text',
                    'content' => 'hello world',
                    'tool_calls' => [['id' => 'tc_1', 'type' => 'function', 'function' => ['name' => 'lookup', 'arguments' => '{"id":9}']]],
                ],
                'finish_reason' => 'tool_calls',
            ]],
            'usage' => [
                'prompt_tokens' => 100,
                'completion_tokens' => 40,
                'prompt_tokens_details' => ['cached_tokens' => 20],
                'completion_tokens_details' => ['reasoning_tokens' => 15],
            ],
        ], $extra);
    }

    /** @param array<string,mixed> $usageExtra */
    private static function chatStreamSse(array $usageExtra = []): string
    {
        return self::sse([
            ['id' => 'cmpl-s1', 'model' => 'stream-model', 'choices' => [['index' => 0, 'delta' => ['reasoning_content' => 'think1'], 'finish_reason' => null]]],
            ['id' => 'cmpl-s1', 'model' => 'stream-model', 'choices' => [['index' => 0, 'delta' => ['content' => 'hi '], 'finish_reason' => null]]],
            ['id' => 'cmpl-s1', 'model' => 'stream-model', 'choices' => [['index' => 0, 'delta' => ['content' => 'there'], 'finish_reason' => null]]],
            ['id' => 'cmpl-s1', 'model' => 'stream-model', 'choices' => [['index' => 0, 'delta' => ['tool_calls' => [['index' => 0, 'id' => 'tc_s1', 'function' => ['name' => 'lookup', 'arguments' => '{"id":']]]], 'finish_reason' => null]]],
            ['id' => 'cmpl-s1', 'model' => 'stream-model', 'choices' => [['index' => 0, 'delta' => ['tool_calls' => [['index' => 0, 'function' => ['arguments' => '5}']]]], 'finish_reason' => 'tool_calls']]],
            [
                'id' => 'cmpl-s1',
                'model' => 'stream-model',
                'choices' => [],
                'usage' => array_merge([
                    'prompt_tokens' => 80,
                    'completion_tokens' => 30,
                    'prompt_tokens_details' => ['cached_tokens' => 10],
                    'completion_tokens_details' => ['reasoning_tokens' => 5],
                ], $usageExtra),
            ],
            '[DONE]',
        ]);
    }

    /** @return array<string,mixed> */
    private static function responsesNonStreamJson(): array
    {
        return [
            'id' => 'resp_1',
            'model' => 'resp-model',
            'output' => [
                ['type' => 'reasoning', 'summary' => [['type' => 'summary_text', 'text' => 'ponder']]],
                ['type' => 'message', 'content' => [['type' => 'output_text', 'text' => 'resp answer']]],
                ['type' => 'function_call', 'call_id' => 'fc_1', 'name' => 'lookup', 'arguments' => '{"id":3}'],
            ],
            'usage' => [
                'input_tokens' => 60,
                'output_tokens' => 25,
                'input_tokens_details' => ['cached_tokens' => 12],
                'output_tokens_details' => ['reasoning_tokens' => 7],
            ],
        ];
    }

    private static function responsesStreamSse(): string
    {
        return self::namedSse([
            ['response.created', ['type' => 'response.created', 'response' => ['id' => 'resp_s1', 'model' => 'resp-stream-model']]],
            ['response.reasoning_summary_text.delta', ['type' => 'response.reasoning_summary_text.delta', 'delta' => 'step1']],
            ['response.output_text.delta', ['type' => 'response.output_text.delta', 'delta' => 'hello ']],
            ['response.output_text.delta', ['type' => 'response.output_text.delta', 'delta' => 'world']],
            ['response.output_item.added', ['type' => 'response.output_item.added', 'output_index' => 1, 'item' => ['type' => 'function_call', 'call_id' => 'fc_s1', 'name' => 'lookup']]],
            ['response.function_call_arguments.delta', ['type' => 'response.function_call_arguments.delta', 'output_index' => 1, 'delta' => '{"id":8}']],
            ['response.output_item.done', ['type' => 'response.output_item.done', 'output_index' => 1, 'item' => ['type' => 'function_call', 'call_id' => 'fc_s1', 'name' => 'lookup', 'arguments' => '{"id":8}']]],
            [
                'response.completed',
                [
                    'type' => 'response.completed',
                    'response' => [
                        'id' => 'resp_s1',
                        'model' => 'resp-stream-model',
                        'usage' => [
                            'input_tokens' => 50,
                            'output_tokens' => 20,
                            'input_tokens_details' => ['cached_tokens' => 10],
                            'output_tokens_details' => ['reasoning_tokens' => 4],
                        ],
                    ],
                ],
            ],
        ]);
    }

    /**
     * @param  array<string,mixed>  $expected
     */
    private static function assertCtorError(callable $fn, array $expected): void
    {
        try {
            $fn();
            self::assertTrue($expected['ok']);
        } catch (Throwable $e) {
            self::assertFalse($expected['ok']);
            self::assertSame($expected['message'], $e->getMessage());
        }
    }

    /**
     * @param  callable(Client,\Closure,\Closure,\Closure):ChatProvider  $factory
     * @param  array<string,mixed>  $params
     * @param  list<array<string,mixed>>  $replies
     * @param  array<string,mixed>  $expected
     */
    private static function assertChatRun(callable $factory, array $params, array $replies, array $expected): void
    {
        $mock = new MockHandler;
        foreach ($replies as $rep) {
            if (! empty($rep['transportError'])) {
                $mock->append(new ConnectException('network down', new Request('POST', 'https://adapter.invalid')));
            } else {
                $body = array_key_exists('raw', $rep) ? (string) $rep['raw'] : json_encode($rep['json'] ?? [], JSON_THROW_ON_ERROR);
                $mock->append(new Response((int) ($rep['status'] ?? 200), $rep['headers'] ?? ['content-type' => 'application/json'], $body));
            }
        }
        $history = [];
        $delays = [];
        $notices = [];
        $stack = HandlerStack::create($mock);
        $stack->push(Middleware::history($history));
        $client = new Client(['handler' => $stack]);
        $onRateLimit = static function (array $n) use (&$notices): void {
            $notices[] = $n;
        };
        $sleep = static function (int $ms) use (&$delays): void {
            $delays[] = $ms;
        };
        $jitter = static fn (): int => 0;

        try {
            $provider = $factory($client, $onRateLimit, $sleep, $jitter);
            $events = iterator_to_array($provider->chat($params), false);
            $caught = null;
        } catch (Throwable $e) {
            $provider = null;
            $events = null;
            $caught = $e;
        }
        if ($caught !== null) {
            self::assertFalse($expected['ok'], 'Unexpected exception: '.$caught->getMessage());
            self::assertSame($expected['message'], $caught->getMessage());
        } else {
            self::assertTrue($expected['ok'], 'Expected failure: '.($expected['message'] ?? ''));
            self::assertTrue(property_exists($provider, 'name'));
            self::assertSame($expected['name'], $provider->name);
            self::assertSame($expected['events'], json_decode(json_encode($events, JSON_THROW_ON_ERROR), true, flags: JSON_THROW_ON_ERROR));
        }

        self::assertSame($expected['notices'], $notices);
        self::assertSame(
            array_column(array_filter($expected['notices'], static fn (array $n): bool => (bool) ($n['willRetry'] ?? false)), 'retryInMs'),
            $delays,
        );
        self::assertIsArray($history);
        self::assertCount(count($expected['requests']), $history);
        foreach ($expected['requests'] as $i => $wanted) {
            $req = $history[$i]['request'];
            self::assertSame($wanted['url'], (string) $req->getUri());
            self::assertSame($wanted['method'], $req->getMethod());
            self::assertEquals($wanted['body'], json_decode((string) $req->getBody(), true, flags: JSON_THROW_ON_ERROR));
            foreach ($wanted['headers'] as $name => $val) {
                self::assertSame($val, $req->getHeaderLine((string) $name));
            }
            if (! array_key_exists('Authorization', $wanted['headers']) && ! array_key_exists('authorization', $wanted['headers'])) {
                self::assertSame('', $req->getHeaderLine('Authorization'));
            }
        }
    }

    public function test_ai_openai(): void
    {
        $c = self::reference()['openai'];
        self::assertCtorError(static fn () => new OpenAI(apiKey: ''), $c['missingKey']);

        self::assertChatRun(
            static fn ($http, $rl, $sl, $jt) => new OpenAI($http, 'oa-key', 'https://oa.invalid', onRateLimit: $rl, sleep: $sl, jitter: $jt),
            [
                'requestId' => 'req-oa-1',
                'model' => 'gpt-6-luna',
                'stream' => false,
                'system' => 'be brief',
                'messages' => self::commonMessages(),
                'tools' => self::commonTools(),
                'toolChoice' => 'required',
                'temperature' => 0.3,
                'thinking' => ['effort' => 'medium'],
                'endUserId' => 'u-1',
            ],
            [['status' => 200, 'headers' => ['x-request-id' => 'tr-oa-1'], 'json' => self::chatNonStreamJson()]],
            $c['chatNonStream'],
        );

        self::assertChatRun(
            static fn ($http, $rl, $sl, $jt) => new OpenAI($http, 'oa-key', 'https://oa.invalid', onRateLimit: $rl, sleep: $sl, jitter: $jt),
            [
                'requestId' => 'req-oa-2',
                'stream' => true,
                'messages' => [['role' => 'user', 'content' => 'hi']],
                'tools' => self::commonTools(),
                'toolChoice' => ['type' => 'tool', 'name' => 'lookup'],
            ],
            [['status' => 200, 'headers' => ['x-request-id' => 'tr-oa-2', 'content-type' => 'text/event-stream'], 'raw' => self::chatStreamSse()]],
            $c['chatStream'],
        );

        self::assertChatRun(
            static fn ($http, $rl, $sl, $jt) => new OpenAI($http, 'oa-key', 'https://api.openai.com', onRateLimit: $rl, sleep: $sl, jitter: $jt),
            [
                'requestId' => 'req-oa-3',
                'stream' => false,
                'system' => 'sys prompt',
                'messages' => self::commonMessages(),
                'tools' => self::commonTools(),
                'toolChoice' => 'required',
                'thinking' => ['effort' => 'high'],
                'endUserId' => 'u-2',
            ],
            [['status' => 200, 'json' => self::responsesNonStreamJson()]],
            $c['responsesNonStream'],
        );

        self::assertChatRun(
            static fn ($http, $rl, $sl, $jt) => new OpenAI($http, 'oa-key', 'https://api.openai.com', onRateLimit: $rl, sleep: $sl, jitter: $jt),
            ['requestId' => 'req-oa-4', 'stream' => true, 'messages' => [['role' => 'user', 'content' => 'stream resp']]],
            [['status' => 200, 'headers' => ['x-request-id' => 'tr-oa-4', 'content-type' => 'text/event-stream'], 'raw' => self::responsesStreamSse()]],
            $c['responsesStream'],
        );

        self::assertChatRun(
            static fn ($http, $rl, $sl, $jt) => new OpenAI($http, 'oa-key', 'https://oa.invalid', onRateLimit: $rl, sleep: $sl, jitter: $jt),
            ['requestId' => 'req-oa-5', 'stream' => false, 'messages' => [['role' => 'user', 'content' => 'retry']]],
            [
                ['status' => 429, 'headers' => ['retry-after' => '1'], 'json' => ['error' => ['code' => 'rate_limit_exceeded', 'message' => 'slow down']]],
                ['status' => 200, 'json' => self::chatNonStreamJson()],
            ],
            $c['retry429'],
        );

        self::assertChatRun(
            static fn ($http, $rl, $sl, $jt) => new OpenAI($http, 'oa-key', 'https://api.openai.com', onRateLimit: $rl, sleep: $sl, jitter: $jt),
            ['requestId' => 'req-oa-6', 'stream' => false, 'messages' => [['role' => 'user', 'content' => 'quota']]],
            [['status' => 429, 'json' => ['error' => ['code' => 'insufficient_quota', 'message' => 'out of credits']]]],
            $c['quota429'],
        );

        self::assertChatRun(
            static fn ($http, $rl, $sl, $jt) => new OpenAI($http, 'oa-key', 'https://oa.invalid', onRateLimit: $rl, sleep: $sl, jitter: $jt),
            ['requestId' => 'req-oa-7', 'stream' => false, 'messages' => [['role' => 'user', 'content' => 'long']]],
            [['status' => 400, 'json' => ['error' => ['message' => 'maximum context length exceeded']]]],
            $c['err400Context'],
        );

        self::assertChatRun(
            static fn ($http, $rl, $sl, $jt) => new OpenAI($http, 'oa-key', 'https://oa.invalid', onRateLimit: $rl, sleep: $sl, jitter: $jt),
            ['requestId' => 'req-oa-8', 'stream' => false, 'messages' => [['role' => 'user', 'content' => 'net']]],
            [['transportError' => true]],
            $c['transportErr'],
        );
    }

    public function test_ai_google(): void
    {
        $c = self::reference()['google'];
        self::assertCtorError(static fn () => new Google(apiKey: ''), $c['missingKey']);

        $googleMessages = [
            ['role' => 'system', 'content' => [['type' => 'text', 'text' => 'extra-sys']]],
            ['role' => 'user', 'content' => [['type' => 'text', 'text' => 'look'], ['type' => 'image', 'mediaType' => 'image/png', 'data' => 'AQID']]],
            [
                'role' => 'assistant',
                'content' => [
                    ['type' => 'tool_use', 'id' => 'c1', 'name' => 'lookup', 'input' => ['id' => 1], 'signature' => 'YWJjZA=='],
                    ['type' => 'tool_use', 'id' => 'c2', 'name' => 'lookup', 'input' => ['id' => 2], 'signature' => 'not valid sig!'],
                ],
            ],
            ['role' => 'user', 'content' => [['type' => 'tool_result', 'tool_use_id' => 'c1', 'content' => 'ok']]],
        ];

        $googleNonStreamResp = [
            'candidates' => [[
                'content' => [
                    'parts' => [
                        ['text' => 'deep thought', 'thought' => true],
                        ['text' => 'answer text'],
                        ['toolCall' => ['toolType' => 'GOOGLE_SEARCH_WEB', 'args' => ['queries' => ['q1', 'q2']]]],
                        ['functionCall' => ['name' => 'lookup', 'args' => ['id' => 4]], 'thoughtSignature' => 'c2ln'],
                    ],
                ],
                'groundingMetadata' => ['webSearchQueries' => ['q1']],
            ]],
            'usageMetadata' => ['promptTokenCount' => 100, 'candidatesTokenCount' => 30, 'thoughtsTokenCount' => 12, 'cachedContentTokenCount' => 25],
        ];
        $googleStreamSse = self::sse([
            [
                'modelVersion' => 'gemini-4-hydrogen-001',
                'responseId' => 'gresp-1',
                'candidates' => [['content' => ['parts' => [['text' => 'think ', 'thought' => true], ['text' => 'hello']]]]],
                'usageMetadata' => ['promptTokenCount' => 50, 'candidatesTokenCount' => 10, 'thoughtsTokenCount' => 5],
            ],
            [
                'candidates' => [[
                    'content' => ['parts' => [['functionCall' => ['name' => 'lookup', 'args' => ['id' => 9]], 'thoughtSignature' => 'c2lnMg==']]],
                    'groundingMetadata' => ['webSearchQueries' => ['search1']],
                ]],
                'usageMetadata' => ['promptTokenCount' => 50, 'candidatesTokenCount' => 20, 'thoughtsTokenCount' => 5, 'cachedContentTokenCount' => 10],
            ],
        ]);

        self::assertChatRun(
            static fn ($http, $rl, $sl, $jt) => new Google($http, 'g-key', 'https://google.invalid/v1beta/', onRateLimit: $rl, sleep: $sl, jitter: $jt),
            [
                'requestId' => 'req-g-1',
                'model' => 'gemini-4-hydrogen',
                'stream' => false,
                'system' => 'be helpful',
                'messages' => $googleMessages,
                'tools' => self::commonTools(),
                'toolChoice' => ['type' => 'tool', 'name' => 'lookup'],
                'serverTools' => [['type' => 'google_search']],
                'temperature' => 0.4,
                'maxTokens' => 1024,
                'thinking' => ['effort' => 'high'],
            ],
            [['status' => 200, 'json' => $googleNonStreamResp]],
            $c['nonStream'],
        );

        self::assertChatRun(
            static fn ($http, $rl, $sl, $jt) => new Google($http, 'g-key', 'https://google.invalid/v1beta', onRateLimit: $rl, sleep: $sl, jitter: $jt),
            [
                'requestId' => 'req-g-2',
                'model' => 'gemini-2.5-pro',
                'stream' => true,
                'messages' => [['role' => 'user', 'content' => 'search']],
                'thinking' => ['budgetTokens' => 2048],
            ],
            [['status' => 200, 'headers' => ['x-request-id' => 'tr-g-2', 'content-type' => 'text/event-stream'], 'raw' => $googleStreamSse]],
            $c['stream'],
        );

        self::assertChatRun(
            static fn ($http, $rl, $sl, $jt) => new Google($http, 'g-key', 'https://google.invalid/v1beta', onRateLimit: $rl, sleep: $sl, jitter: $jt),
            ['requestId' => 'req-g-3', 'stream' => false, 'messages' => [['role' => 'user', 'content' => 'err']]],
            [
                ['status' => 429, 'headers' => ['retry-after' => '1'], 'json' => ['error' => ['status' => 'RESOURCE_EXHAUSTED', 'message' => 'quota']]],
                ['status' => 400, 'json' => ['error' => ['message' => 'input token count exceeds the maximum']]],
            ],
            $c['retryAnd400'],
        );
    }

    public function test_ai_deepseek(): void
    {
        $c = self::reference()['deepseek'];
        self::assertCtorError(static fn () => new DeepSeek(apiKey: ''), $c['missingKey']);

        $dsNative = new DeepSeek(apiKey: 'ds-key', modelMap: ['alias-v' => 'deepseek-flash']);
        $dsCustom = new DeepSeek(apiKey: 'ds-key', baseUrl: 'https://ds.invalid');
        self::assertSame($c['estimateImages'], [
            'nativeOk' => $dsNative->estimateImageInputTokens(['model' => 'alias-v', 'mediaType' => 'image/png', 'data' => 'AQID']),
            'nativeBadModel' => $dsNative->estimateImageInputTokens(['model' => 'other', 'mediaType' => 'image/png', 'data' => 'AQID']),
            'nativeBadMime' => $dsNative->estimateImageInputTokens(['model' => 'deepseek-flash', 'mediaType' => 'image/bmp', 'data' => 'AQID']),
            'customEndpoint' => $dsCustom->estimateImageInputTokens(['model' => 'deepseek-flash', 'mediaType' => 'image/png', 'data' => 'AQID']),
        ]);

        self::assertChatRun(
            static fn ($http, $rl, $sl, $jt) => new DeepSeek($http, 'ds-key', 'https://ds.invalid', modelMap: ['ds-alias' => 'deepseek-flash'], onRateLimit: $rl, sleep: $sl, jitter: $jt),
            [
                'requestId' => 'req-ds-1',
                'model' => 'ds-alias',
                'stream' => false,
                'system' => 'sys',
                'messages' => self::commonMessages(),
                'tools' => self::commonTools(),
                'toolChoice' => 'required',
                'serverTools' => [['type' => 'web_search', 'name' => 'ws']],
                'thinking' => ['budgetTokens' => 15000],
                'stop' => ['END', ''],
                'endUserId' => 'u-ds',
            ],
            [[
                'status' => 200,
                'headers' => ['x-ds-trace-id' => 'ds-tr-1'],
                'json' => self::chatNonStreamJson([
                    'usage' => ['prompt_tokens' => 100, 'completion_tokens' => 30, 'prompt_cache_hit_tokens' => 40, 'completion_tokens_details' => ['reasoning_tokens' => 10]],
                ]),
            ]],
            $c['nonStreamThinking'],
        );

        self::assertChatRun(
            static fn ($http, $rl, $sl, $jt) => new DeepSeek($http, 'ds-key', 'https://ds.invalid', onRateLimit: $rl, sleep: $sl, jitter: $jt),
            [
                'requestId' => 'req-ds-2',
                'stream' => true,
                'messages' => [['role' => 'user', 'content' => 'hi']],
                'tools' => self::commonTools(),
                'toolChoice' => 'required',
                'serverTools' => [['type' => 'web_search']],
                'temperature' => 0.5,
            ],
            [['status' => 200, 'headers' => ['x-ds-trace-id' => 'ds-tr-2', 'content-type' => 'text/event-stream'], 'raw' => self::chatStreamSse(['prompt_cache_hit_tokens' => 15])]],
            $c['streamNoThinking'],
        );

        $dsHttpErrors = [];
        self::assertChatRun(
            static fn ($http, $rl, $sl, $jt) => new DeepSeek($http, 'ds-key', 'https://ds.invalid', onRateLimit: $rl, sleep: $sl, jitter: $jt),
            [
                'requestId' => 'req-ds-3',
                'stream' => false,
                'messages' => [['role' => 'user', 'content' => 'pay']],
                'onProviderHttpError' => static function (int $st, string $detail) use (&$dsHttpErrors): void {
                    $dsHttpErrors[] = ['st' => $st, 'detail' => $detail];
                },
            ],
            [['status' => 402, 'json' => ['error' => ['message' => 'Insufficient Balance']]]],
            $c['err402'],
        );
        self::assertSame($c['dsHttpErrors'], $dsHttpErrors);
    }

    public function test_ai_xai(): void
    {
        $c = self::reference()['xai'];
        self::assertCtorError(static fn () => new XAI(apiKey: ''), $c['missingKey']);

        self::assertChatRun(
            static fn ($http, $rl, $sl, $jt) => new XAI($http, 'x-key', 'https://xai.invalid', onRateLimit: $rl, sleep: $sl, jitter: $jt),
            [
                'requestId' => 'req-x-1',
                'stream' => false,
                'system' => 'sys',
                'messages' => self::commonMessages(),
                'tools' => self::commonTools(),
                'toolChoice' => 'required',
                'thinking' => ['budgetTokens' => 9000],
                'endUserId' => 'u-x',
            ],
            [['status' => 200, 'json' => self::chatNonStreamJson()]],
            $c['chatNonStream'],
        );

        self::assertChatRun(
            static fn ($http, $rl, $sl, $jt) => new XAI($http, 'x-key', 'https://xai.invalid', onRateLimit: $rl, sleep: $sl, jitter: $jt),
            ['requestId' => 'req-x-2', 'stream' => true, 'messages' => [['role' => 'user', 'content' => 'hi']], 'temperature' => 0.6],
            [['status' => 200, 'headers' => ['x-request-id' => 'tr-x-2', 'content-type' => 'text/event-stream'], 'raw' => self::chatStreamSse()]],
            $c['chatStream'],
        );

        self::assertChatRun(
            static fn ($http, $rl, $sl, $jt) => new XAI($http, 'x-key', 'https://api.x.ai', onRateLimit: $rl, sleep: $sl, jitter: $jt),
            [
                'requestId' => 'req-x-3',
                'stream' => false,
                'system' => 'sys',
                'messages' => [['role' => 'user', 'content' => 'search web']],
                'serverTools' => [['type' => 'web_search']],
                'endUserId' => 'u-x3',
            ],
            [['status' => 200, 'json' => self::responsesNonStreamJson()]],
            $c['responsesOfficial'],
        );

        self::assertChatRun(
            static fn ($http, $rl, $sl, $jt) => new XAI($http, 'x-key', 'https://api.x.ai', onRateLimit: $rl, sleep: $sl, jitter: $jt),
            [
                'requestId' => 'req-x-3s',
                'stream' => true,
                'system' => 'sys',
                'messages' => [['role' => 'user', 'content' => 'stream search']],
                'serverTools' => [['type' => 'web_search']],
            ],
            [['status' => 200, 'headers' => ['x-request-id' => 'tr-x-3s', 'content-type' => 'text/event-stream'], 'raw' => self::responsesStreamSse()]],
            $c['responsesStreamOfficial'],
        );

        self::assertChatRun(
            static fn ($http, $rl, $sl, $jt) => new XAI($http, 'x-key', 'https://xai.invalid', onRateLimit: $rl, sleep: $sl, jitter: $jt),
            ['requestId' => 'req-x-4', 'stream' => false, 'messages' => [['role' => 'user', 'content' => 'img']]],
            [['status' => 400, 'json' => ['code' => 'invalid_image', 'error' => 'image dimensions too small']]],
            $c['errStringImage'],
        );
    }

    public function test_ai_alibaba(): void
    {
        $c = self::reference()['alibaba'];
        self::assertCtorError(static fn () => new Alibaba(apiKey: ''), $c['missingKey']);

        self::assertChatRun(
            static fn ($http, $rl, $sl, $jt) => new Alibaba($http, 'ali-key', 'https://ali.invalid', modelMap: ['q-alias' => 'qwen4-max'], onRateLimit: $rl, sleep: $sl, jitter: $jt),
            [
                'requestId' => 'req-ali-1',
                'model' => 'q-alias',
                'stream' => false,
                'system' => 'sys',
                'messages' => self::commonMessages(),
                'tools' => self::commonTools(),
                'toolChoice' => 'required',
                'cacheControl' => ['type' => 'ephemeral'],
                'temperature' => 0.2,
                'endUserId' => 'u-ali',
            ],
            [['status' => 200, 'json' => self::chatNonStreamJson()]],
            $c['chatNonStream'],
        );

        self::assertChatRun(
            static fn ($http, $rl, $sl, $jt) => new Alibaba($http, 'ali-key', 'https://ali.invalid', onRateLimit: $rl, sleep: $sl, jitter: $jt),
            ['requestId' => 'req-ali-2', 'stream' => true, 'messages' => [['role' => 'user', 'content' => 'think']], 'thinking' => ['budgetTokens' => 4096]],
            [['status' => 200, 'headers' => ['x-request-id' => 'tr-ali-2', 'content-type' => 'text/event-stream'], 'raw' => self::chatStreamSse()]],
            $c['chatStreamThinking'],
        );

        self::assertChatRun(
            static fn ($http, $rl, $sl, $jt) => new Alibaba($http, 'ali-key', 'https://dashscope-us.aliyuncs.com/compatible-mode', onRateLimit: $rl, sleep: $sl, jitter: $jt),
            ['requestId' => 'req-ali-3', 'stream' => true, 'system' => 'sys', 'messages' => [['role' => 'user', 'content' => 'search']], 'serverTools' => [['type' => 'web_search']]],
            [['status' => 200, 'headers' => ['x-request-id' => 'tr-ali-3', 'content-type' => 'text/event-stream'], 'raw' => self::responsesStreamSse()]],
            $c['responsesOfficial'],
        );

        self::assertChatRun(
            static fn ($http, $rl, $sl, $jt) => new Alibaba($http, 'ali-key', 'https://dashscope-us.aliyuncs.com/compatible-mode', onRateLimit: $rl, sleep: $sl, jitter: $jt),
            ['requestId' => 'req-ali-3n', 'stream' => false, 'system' => 'sys', 'messages' => [['role' => 'user', 'content' => 'search nonstream']], 'serverTools' => [['type' => 'web_search']]],
            [['status' => 200, 'json' => self::responsesNonStreamJson()]],
            $c['responsesNonStreamOfficial'],
        );

        self::assertChatRun(
            static fn ($http, $rl, $sl, $jt) => new Alibaba($http, 'ali-key', 'https://ali.invalid', onRateLimit: $rl, sleep: $sl, jitter: $jt),
            ['requestId' => 'req-ali-4', 'stream' => false, 'messages' => [['role' => 'user', 'content' => 'q']]],
            [['status' => 429, 'json' => ['error' => ['code' => 'BudgetLimitExceeded', 'message' => 'budget exceeded']]]],
            $c['quota429'],
        );
    }

    public function test_ai_minimax(): void
    {
        $c = self::reference()['minimax'];
        self::assertCtorError(static fn () => new MiniMax(apiKey: ''), $c['missingKey']);

        self::assertChatRun(
            static fn ($http, $rl, $sl, $jt) => new MiniMax($http, 'mm-key', 'https://mm.invalid', onRateLimit: $rl, sleep: $sl, jitter: $jt),
            [
                'requestId' => 'req-mm-1',
                'model' => 'minimax-m4',
                'stream' => false,
                'system' => 'sys',
                'messages' => self::commonMessages(),
                'tools' => self::commonTools(),
                'toolChoice' => 'required',
                'thinking' => ['effort' => 'high'],
                'endUserId' => 'u-mm',
            ],
            [['status' => 200, 'json' => self::chatNonStreamJson()]],
            $c['m4EffortNonStream'],
        );

        self::assertChatRun(
            static fn ($http, $rl, $sl, $jt) => new MiniMax($http, 'mm-key', 'https://mm.invalid', onRateLimit: $rl, sleep: $sl, jitter: $jt),
            ['requestId' => 'req-mm-2', 'model' => 'minimax-m3', 'stream' => true, 'messages' => [['role' => 'user', 'content' => 'hi']], 'temperature' => 0.5],
            [['status' => 200, 'headers' => ['x-request-id' => 'tr-mm-2', 'content-type' => 'text/event-stream'], 'raw' => self::chatStreamSse()]],
            $c['m3NoThinkingStream'],
        );

        self::assertChatRun(
            static fn ($http, $rl, $sl, $jt) => new MiniMax($http, 'mm-key', 'https://mm.invalid', onRateLimit: $rl, sleep: $sl, jitter: $jt),
            [
                'requestId' => 'req-mm-3',
                'model' => 'minimax-m2.5',
                'stream' => false,
                'messages' => [['role' => 'user', 'content' => [['type' => 'text', 'text' => 'pic'], ['type' => 'image', 'mediaType' => 'image/png', 'data' => 'AQID']]]],
            ],
            [['status' => 200, 'json' => self::chatNonStreamJson()]],
            $c['m2ImageStrip'],
        );

        self::assertChatRun(
            static fn ($http, $rl, $sl, $jt) => new MiniMax($http, 'mm-key', 'https://mm.invalid', onRateLimit: $rl, sleep: $sl, jitter: $jt),
            ['requestId' => 'req-mm-4', 'model' => 'minimax-m9', 'stream' => false, 'messages' => [['role' => 'user', 'content' => 'x']]],
            [],
            $c['unmappedModel'],
        );

        self::assertChatRun(
            static fn ($http, $rl, $sl, $jt) => new MiniMax($http, 'mm-key', 'https://api.minimax.io', onRateLimit: $rl, sleep: $sl, jitter: $jt),
            ['requestId' => 'req-mm-5', 'model' => 'minimax-m4', 'stream' => false, 'system' => 'sys', 'messages' => [['role' => 'user', 'content' => 'search']], 'serverTools' => [['type' => 'web_search']]],
            [['status' => 200, 'json' => self::responsesNonStreamJson()]],
            $c['responsesOfficial'],
        );
    }

    public function test_ai_moonshot(): void
    {
        $c = self::reference()['moonshot'];
        self::assertCtorError(static fn () => new Moonshot(apiKey: ''), $c['missingKey']);
        self::assertCtorError(static fn () => new Moonshot(apiKey: 'ms-key', rateLimitRetries: -1), $c['badRetries']);

        self::assertChatRun(
            static fn ($http, $rl, $sl, $jt) => new Moonshot($http, 'ms-key', 'https://ms.invalid', onRateLimit: $rl, sleep: $sl, jitter: $jt),
            [
                'requestId' => 'req-ms-1',
                'model' => 'kimi-k3.1-pro-highspeed',
                'stream' => false,
                'system' => 'sys',
                'messages' => self::commonMessages(),
                'tools' => self::commonTools(),
                'toolChoice' => 'required',
                'thinking' => ['effort' => 'max'],
                'temperature' => 0.7,
                'endUserId' => 'u-ms',
            ],
            [['status' => 200, 'json' => self::chatNonStreamJson()]],
            $c['k3NonStream'],
        );

        self::assertChatRun(
            static fn ($http, $rl, $sl, $jt) => new Moonshot($http, 'ms-key', 'https://ms.invalid', onRateLimit: $rl, sleep: $sl, jitter: $jt),
            ['requestId' => 'req-ms-2', 'model' => 'kimi-k2.5', 'stream' => true, 'messages' => [['role' => 'user', 'content' => 'hi']]],
            [['status' => 200, 'headers' => ['x-request-id' => 'tr-ms-2', 'content-type' => 'text/event-stream'], 'raw' => self::chatStreamSse()]],
            $c['k2DisabledStream'],
        );

        self::assertChatRun(
            static fn ($http, $rl, $sl, $jt) => new Moonshot($http, 'ms-key', 'https://api.moonshot.ai', onRateLimit: $rl, sleep: $sl, jitter: $jt),
            ['requestId' => 'req-ms-3', 'stream' => false, 'system' => 'sys', 'messages' => [['role' => 'user', 'content' => 'search']], 'serverTools' => [['type' => 'web_search']]],
            [['status' => 200, 'json' => self::responsesNonStreamJson()]],
            $c['responsesOfficial'],
        );

        self::assertChatRun(
            static fn ($http, $rl, $sl, $jt) => new Moonshot($http, 'ms-key', 'https://api.moonshot.ai', onRateLimit: $rl, sleep: $sl, jitter: $jt),
            ['requestId' => 'req-ms-3s', 'stream' => true, 'system' => 'sys', 'messages' => [['role' => 'user', 'content' => 'search stream']], 'serverTools' => [['type' => 'web_search']]],
            [['status' => 200, 'headers' => ['x-request-id' => 'tr-ms-3s', 'content-type' => 'text/event-stream'], 'raw' => self::responsesStreamSse()]],
            $c['responsesStreamOfficial'],
        );

        self::assertChatRun(
            static fn ($http, $rl, $sl, $jt) => new Moonshot($http, 'ms-key', 'https://ms.invalid', onRateLimit: $rl, sleep: $sl, jitter: $jt),
            ['requestId' => 'req-ms-4', 'stream' => false, 'messages' => [['role' => 'user', 'content' => 'q']]],
            [['status' => 429, 'json' => ['error' => ['type' => 'exceeded_current_quota_error', 'message' => 'quota reached']]]],
            $c['quota429'],
        );
    }

    public function test_ai_moonshot_k3_effort_levels(): void
    {
        // kimi-k3.2-flash adds medium and xhigh to the three levels of the other Kimi K3 ids. Only
        // a level the CATALOG model documents is sent: Moonshot answers an undocumented one with 200
        // and ignores it, so the turn would run at the upstream default, max. The allow-list is read
        // from the catalog id although the wire carries the mapped one.
        $cases = [
            ['kimi-k3.2-flash', 'low', 'low'],
            ['kimi-k3.2-flash', 'medium', 'medium'],
            ['kimi-k3.2-flash', 'high', 'high'],
            ['kimi-k3.2-flash', 'xhigh', 'xhigh'],
            ['kimi-k3.2-flash', 'max', 'max'],
            ['kimi-k3.1-pro', 'medium', null],
            ['kimi-k3.1-pro-highspeed', 'xhigh', null],
            ['kimi-k3', 'medium', null],
        ];
        foreach ($cases as [$model, $effort, $sent]) {
            $mock = new MockHandler([
                new Response(200, ['content-type' => 'application/json'], (string) json_encode(self::chatNonStreamJson(), JSON_THROW_ON_ERROR)),
            ]);
            $history = [];
            $stack = HandlerStack::create($mock);
            $stack->push(Middleware::history($history));
            $client = new Client(['handler' => $stack]);
            $provider = new Moonshot($client, 'ms-key', 'https://ms.invalid', modelMap: ['kimi-k3.2-flash' => 'ms-upstream']);

            iterator_to_array($provider->chat([
                'requestId' => 'req-ms-effort',
                'model' => $model,
                'stream' => false,
                'messages' => [['role' => 'user', 'content' => 'hi']],
                'thinking' => ['type' => 'enabled', 'budgetTokens' => 8000, 'effort' => $effort],
            ]), false);

            self::assertIsArray($history);
            self::assertCount(1, $history);
            $body = json_decode((string) $history[0]['request']->getBody(), true, flags: JSON_THROW_ON_ERROR);
            self::assertSame($model === 'kimi-k3.2-flash' ? 'ms-upstream' : $model, $body['model']);
            self::assertSame($sent, $body['reasoning_effort'] ?? null);
            self::assertArrayNotHasKey('thinking', $body);
        }
    }

    public function test_ai_zhipu(): void
    {
        $c = self::reference()['zhipu'];
        self::assertCtorError(static fn () => new Zhipu(apiKey: ''), $c['missingKey']);

        self::assertChatRun(
            static fn ($http, $rl, $sl, $jt) => new Zhipu($http, 'zp-key', 'https://zp.invalid/api/paas', modelMap: ['z-alias' => 'glm-5.4'], onRateLimit: $rl, sleep: $sl, jitter: $jt),
            [
                'requestId' => 'req-zp-1',
                'model' => 'z-alias',
                'stream' => false,
                'system' => 'sys',
                'messages' => self::commonMessages(),
                'tools' => self::commonTools(),
                'toolChoice' => 'required',
                'serverTools' => [['type' => 'web_search', 'name' => 'ws', 'search_engine' => 'search_pro']],
                'thinking' => ['budgetTokens' => 10000],
                'endUserId' => 'u-zp',
            ],
            [['status' => 200, 'json' => self::chatNonStreamJson(['web_search' => [['title' => 'r1'], ['title' => 'r2']]])]],
            $c['nonStream'],
        );

        self::assertChatRun(
            static fn ($http, $rl, $sl, $jt) => new Zhipu($http, 'zp-key', 'https://zp.invalid/api/paas', onRateLimit: $rl, sleep: $sl, jitter: $jt),
            ['requestId' => 'req-zp-2', 'stream' => true, 'messages' => [['role' => 'user', 'content' => 'hi']], 'temperature' => 0.3],
            [['status' => 200, 'headers' => ['x-request-id' => 'tr-zp-2', 'content-type' => 'text/event-stream'], 'raw' => self::chatStreamSse()]],
            $c['stream'],
        );

        self::assertChatRun(
            static fn ($http, $rl, $sl, $jt) => new Zhipu($http, 'zp-key', 'https://zp.invalid/api/paas', onRateLimit: $rl, sleep: $sl, jitter: $jt),
            ['requestId' => 'req-zp-3', 'stream' => false, 'messages' => [['role' => 'user', 'content' => 'q']]],
            [['status' => 429, 'json' => ['error' => ['code' => '1113', 'message' => 'insufficient balance']]]],
            $c['quota1113'],
        );
    }

    public function test_ai_local(): void
    {
        $c = self::reference()['local'];

        self::assertChatRun(
            static fn ($http, $rl, $sl, $jt) => new Local($http, baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen3:8b', onRateLimit: $rl, sleep: $sl, jitter: $jt),
            [
                'requestId' => 'req-loc-1',
                'stream' => false,
                'system' => 'sys',
                'messages' => self::commonMessages(),
                'tools' => self::commonTools(),
                'toolChoice' => 'required',
                'temperature' => 0.2,
                'stop' => ['a', 'b', 'c', 'd', 'e'],
                'thinking' => ['effort' => 'low'],
                'endUserId' => 'u-loc',
                'extraBody' => ['seed' => 42, 'tools' => ['ignored'], 'max_completion_tokens' => 999],
            ],
            [['status' => 200, 'headers' => ['x-request-id' => 'tr-loc-1'], 'json' => self::chatNonStreamJson()]],
            $c['nonStreamKeyless'],
        );

        self::assertChatRun(
            static fn ($http, $rl, $sl, $jt) => new Local($http, apiKey: 'loc-key', baseUrl: 'http://127.0.0.1:11434/v1', onRateLimit: $rl, sleep: $sl, jitter: $jt),
            ['requestId' => 'req-loc-2', 'stream' => true, 'messages' => [['role' => 'user', 'content' => 'hi']]],
            [['status' => 200, 'headers' => ['x-request-id' => 'tr-loc-2', 'content-type' => 'text/event-stream'], 'raw' => self::chatStreamSse()]],
            $c['streamWithKey'],
        );

        self::assertChatRun(
            static fn ($http, $rl, $sl, $jt) => new Local($http, baseUrl: 'http://127.0.0.1:11434/v1', onRateLimit: $rl, sleep: $sl, jitter: $jt),
            ['requestId' => 'req-loc-3', 'stream' => false, 'messages' => [['role' => 'user', 'content' => 'missing']]],
            [['status' => 404, 'json' => ['error' => ['message' => 'model not found']]]],
            $c['err404'],
        );
    }
}
