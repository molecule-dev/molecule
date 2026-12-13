<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Molecule\AI\ChatProvider;
use Molecule\AI\RagQa;
use Molecule\AI\SafeConditionEvaluator;
use Molecule\AI\WorkflowEngine;
use Molecule\Bonds;
use Molecule\Core\ClientContract;
use Molecule\Providers\AgentRunError;
use Molecule\Providers\LlmAgents;
use PHPUnit\Framework\TestCase;
use RuntimeException;
use Symfony\Component\Process\Process;
use Throwable;

final class AiPipelinesAgentsTest extends TestCase
{
    /** @return array<string,mixed> */
    private static function reference(): array
    {
        static $ref;

        return $ref ??= json_decode(
            (new Process(['node', __DIR__.'/published/ai-pipelines-agents.mjs']))->mustRun()->getOutput(),
            true,
            flags: JSON_THROW_ON_ERROR,
        );
    }

    public function test_ai_rag_qa(): void
    {
        $ref = self::reference()['ragQa'];

        $chunks = [
            'short' => RagQa::chunkText('short text', ['maxChars' => 50]),
            'para' => RagQa::chunkText("First paragraph here.\n\nSecond paragraph has more words to split nicely.\n\nThird paragraph ends.", ['maxChars' => 55, 'overlap' => 10]),
            'sentence' => RagQa::chunkText('Alpha one. Beta two! Gamma three? Delta four and five and six.', ['maxChars' => 35, 'overlap' => 5, 'preferParagraphs' => false]),
            'hardCut' => RagQa::chunkText('abcdefghijklmnopqrstuvwxyz0123456789', ['maxChars' => 12, 'overlap' => 4]),
            'boundaryPara' => RagQa::chunkText("1234567890\n\nabcdefghij", ['maxChars' => 11, 'overlap' => 2]),
        ];
        self::assertSame($ref['chunks'], $chunks);

        $calls = ['embedDocuments' => [], 'embedQuery' => [], 'upsert' => [], 'delete' => [], 'query' => [], 'chat' => []];
        $nextHits = [];
        $nextChatEvents = [];

        $bonds = new Bonds;
        $bonds->bond('ai-embeddings', new class($calls)
        {
            /** @param array<string,list<mixed>> $calls */
            public function __construct(private array &$calls) {}

            /** @return list<float|int> */
            public function embedQuery(string $q): array
            {
                $this->calls['embedQuery'][] = $q;

                return [strlen($q), 0.5];
            }

            /**
             * @param  list<string>  $texts
             * @return list<list<int>>
             */
            public function embedDocuments(array $texts): array
            {
                $this->calls['embedDocuments'][] = $texts;
                $out = [];
                foreach ($texts as $i => $t) {
                    $out[] = [$i + 1, strlen($t)];
                }

                return $out;
            }
        });

        $bonds->bond('ai-vector-store', new class($calls, $nextHits)
        {
            /**
             * @param  array<string,list<mixed>>  $calls
             * @param  list<array<string,mixed>>  $nextHits
             */
            public function __construct(private array &$calls, private array &$nextHits) {}

            /** @param array<string,mixed> $p */
            public function upsert(array $p): void
            {
                $this->calls['upsert'][] = $p;
            }

            /**
             * @param  array<string,mixed>  $p
             * @return list<array<string,mixed>>
             */
            public function query(array $p): array
            {
                $this->calls['query'][] = $p;

                return $this->nextHits;
            }

            /** @param array<string,mixed> $p */
            public function delete(array $p): void
            {
                $this->calls['delete'][] = $p;
            }
        });

        $bonds->bond('ai', new class($calls, $nextChatEvents) implements ChatProvider
        {
            /**
             * @param  array<string,list<mixed>>  $calls
             * @param  list<array<string,mixed>>  $nextChatEvents
             */
            public function __construct(private array &$calls, private array &$nextChatEvents) {}

            public function chat(array $params): iterable
            {
                $this->calls['chat'][] = $params;
                foreach ($this->nextChatEvents as $ev) {
                    yield $ev;
                }
            }
        });

        $rag = new RagQa($bonds);

        $indexedIds = $rag->indexDocument([
            'collection' => 'kb',
            'documentId' => 'doc-1',
            'text' => "Alpha paragraph.\n\nBeta paragraph with extra words for chunking.",
            'metadata' => ['source' => 'guide.md'],
            'chunking' => ['maxChars' => 35, 'overlap' => 5],
        ]);
        self::assertSame($ref['indexedIds'], $indexedIds);

        $nextHits = [
            ['record' => ['id' => 'doc-1::0', 'content' => 'Alpha paragraph.', 'metadata' => ['source' => 'guide.md', 'chunk_index' => 0]], 'score' => 0.92],
            ['record' => ['id' => 'doc-1::1'], 'score' => 0.71],
        ];
        $retrieved = $rag->retrieve([
            'collection' => 'kb',
            'query' => 'what is alpha?',
            'topK' => 3,
            'filter' => ['source' => 'guide.md'],
        ]);
        self::assertSame($ref['retrieved'], $retrieved);

        $nextHits = [];
        $emptyAnswer = $rag->answerQuestion([
            'collection' => 'kb',
            'question' => 'missing topic?',
        ]);
        self::assertSame($ref['emptyAnswer'], $emptyAnswer);

        $nextHits = [
            ['record' => ['id' => 'doc-1::0', 'content' => 'Alpha is 42.', 'metadata' => ['source' => 'guide.md']], 'score' => 0.95],
            ['record' => ['id' => 'doc-1::1', 'content' => 'Beta is 99.', 'metadata' => ['source' => 'guide.md']], 'score' => 0.8],
        ];
        $nextChatEvents = [
            ['type' => 'thinking', 'content' => 'hmm'],
            ['type' => 'text', 'content' => 'Alpha is '],
            ['type' => 'text', 'content' => '42 [1].'],
            ['type' => 'done', 'usage' => ['inputTokens' => 10, 'outputTokens' => 5]],
        ];
        $groundedDefault = $rag->answerQuestion([
            'collection' => 'kb',
            'question' => 'What is Alpha?',
        ]);
        self::assertSame($ref['groundedDefault'], $groundedDefault);

        $nextChatEvents = [['type' => 'text', 'content' => 'Custom: 42']];
        $groundedCustom = $rag->answerQuestion([
            'collection' => 'kb',
            'question' => 'Value?',
            'topK' => 2,
            'filter' => ['source' => 'guide.md'],
            'model' => 'test-model',
            'temperature' => 0.7,
            'promptTemplate' => 'CTX={{CONTEXT}} Q={{QUESTION}}',
        ]);
        self::assertSame($ref['groundedCustom'], $groundedCustom);

        $rag->deleteDocument(['collection' => 'kb', 'documentId' => 'doc-1', 'maxChunks' => 4]);

        self::assertEquals($ref['calls'], $calls);
    }

    public function test_ai_workflow_engine(): void
    {
        $ref = self::reference()['workflowEngine'];

        $condCtx = [
            'event' => 'purchase',
            'amount' => 150,
            'discount' => -10,
            'active' => true,
            'empty' => '',
            'zero' => 0,
            'nil' => null,
            'items' => ['a', 'b', 'c'],
            'nested' => ['label' => "it's\nok"],
        ];
        $condActual = [];
        foreach (array_keys($ref['conditionResults']) as $expr) {
            $condActual[$expr] = SafeConditionEvaluator::evaluate((string) $expr, $condCtx);
        }
        self::assertSame($ref['conditionResults'], $condActual);

        $httpCalls = [];
        $httpShouldFail = false;
        $wfAiCalls = [];
        $actionCalls = [];

        $bonds = new Bonds;
        $bonds->bond('http-client', new class($httpCalls, $httpShouldFail) implements ClientContract
        {
            /** @param list<array<string,mixed>> $httpCalls */
            public function __construct(private array &$httpCalls, private bool &$shouldFail) {}

            public function request(string $url, array $options = []): array
            {
                $this->httpCalls[] = ['url' => $url, 'options' => $options];
                if ($this->shouldFail) {
                    throw new RuntimeException('HTTP 502 Bad Gateway');
                }

                return ['status' => 201, 'statusText' => 'Created', 'headers' => ['x-id' => '7'], 'data' => ['ok' => true, 'id' => 7]];
            }

            public function get(string $url, array $options = []): array
            {
                throw new RuntimeException('unused');
            }

            public function post(string $url, mixed $body = null, array $options = []): array
            {
                throw new RuntimeException('unused');
            }

            public function patch(string $url, mixed $body = null, array $options = []): array
            {
                throw new RuntimeException('unused');
            }

            public function put(string $url, mixed $body = null, array $options = []): array
            {
                throw new RuntimeException('unused');
            }

            public function delete(string $url, array $options = []): array
            {
                throw new RuntimeException('unused');
            }
        });

        $bonds->bond('ai', new class($wfAiCalls) implements ChatProvider
        {
            /** @param list<array<string,mixed>> $calls */
            public function __construct(private array &$calls) {}

            public function chat(array $params): iterable
            {
                $this->calls[] = $params;
                yield ['type' => 'text', 'content' => 'Summary: '];
                yield ['type' => 'text', 'content' => 'great'];
            }
        });

        $engine = new WorkflowEngine($bonds, [
            'triggers' => [
                'order.created' => static fn (array $ctx): array => ['total' => $ctx['amount'] * 2, 'flag' => true],
                'boom.trigger' => static function (): never {
                    throw new RuntimeException('trigger exploded');
                },
            ],
            'actions' => [
                'notify' => static function (array $params) use (&$actionCalls): array {
                    $actionCalls[] = $params;

                    return ['sent' => true, 'to' => $params['channel']];
                },
                'fail' => static function (): never {
                    throw new RuntimeException('action boom');
                },
            ],
        ]);

        $runs = [];
        $runs['unknownTrigger'] = $engine->execute(['trigger' => 'nope', 'steps' => []]);
        $runs['throwingTrigger'] = $engine->execute(['trigger' => 'boom.trigger', 'triggerInput' => ['id' => 1], 'steps' => []]);
        $runs['conditionSkipped'] = $engine->execute([
            'trigger' => 'order.created',
            'triggerInput' => ['amount' => 10],
            'steps' => [
                ['type' => 'condition', 'expression' => '$.total > 100'],
                ['type' => 'action', 'action' => 'notify', 'params' => ['channel' => '#never']],
            ],
        ]);
        $runs['fullPipeline'] = $engine->execute([
            'trigger' => 'order.created',
            'triggerInput' => ['amount' => 60, 'user' => ['name' => 'Ada']],
            'steps' => [
                ['type' => 'condition', 'expression' => '$.total === 120 && $.flag'],
                ['type' => 'delay', 'ms' => 0],
                [
                    'type' => 'http',
                    'method' => 'POST',
                    'url' => 'https://hooks.invalid/orders/${$.user.name}',
                    'headers' => ['x-total' => '${$.total}'],
                    'params' => ['missing' => '${$.missing.deep}'],
                    'body' => ['flag' => '${$.flag}', 'list' => ['${$.amount}', 5]],
                    'output' => 'hook.res',
                ],
                [
                    'type' => 'action',
                    'action' => 'notify',
                    'params' => ['channel' => '#sales', 'text' => 'Order ${$.hook.res.data.id} for ${$.user.name}'],
                    'output' => 'alert',
                ],
                [
                    'type' => 'ai_prompt',
                    'prompt' => 'Summarize ${$.user.name} total=${$.total}',
                    'output' => 'ai.summary',
                ],
            ],
        ]);
        $runs['unknownAction'] = $engine->execute([
            'trigger' => 'order.created',
            'triggerInput' => ['amount' => 5],
            'steps' => [['type' => 'action', 'action' => 'missing.act']],
        ]);
        $runs['throwingAction'] = $engine->execute([
            'trigger' => 'order.created',
            'triggerInput' => ['amount' => 5],
            'steps' => [['type' => 'action', 'action' => 'fail']],
        ]);
        $httpShouldFail = true;
        $runs['httpError'] = $engine->execute([
            'trigger' => 'order.created',
            'triggerInput' => ['amount' => 5],
            'steps' => [['type' => 'http', 'url' => 'https://hooks.invalid/fail']],
        ]);
        $httpShouldFail = false;
        $runs['unsupportedStep'] = $engine->execute([
            'trigger' => 'order.created',
            'triggerInput' => ['amount' => 5],
            'steps' => [['type' => 'bogus_step']],
        ]);

        $customEngine = new WorkflowEngine(new Bonds, [
            'triggers' => ['go' => static fn (): array => []],
            'actions' => [],
            'conditionEvaluator' => static fn (string $expr, array $ctx): bool => $expr === 'ALLOW' && ($ctx['ok'] ?? false) === true,
        ]);
        $runs['customEvaluator'] = $customEngine->execute([
            'trigger' => 'go',
            'triggerInput' => ['ok' => true],
            'steps' => [['type' => 'condition', 'expression' => 'ALLOW']],
        ]);

        self::assertSame($ref['runs'], $runs);
        self::assertSame($ref['httpCalls'], $httpCalls);
        self::assertSame($ref['actionCalls'], $actionCalls);
        self::assertSame($ref['wfAiCalls'], $wfAiCalls);

        // Also confirm unbonded AI provider errors cleanly on ai_prompt step
        $noAiEngine = new WorkflowEngine(new Bonds, [
            'triggers' => ['go' => static fn (): array => []],
            'actions' => [],
        ]);
        $noAiRun = $noAiEngine->execute([
            'trigger' => 'go',
            'steps' => [['type' => 'ai_prompt', 'prompt' => 'hi', 'output' => 'ans']],
        ]);
        self::assertFalse($noAiRun['ok']);
        self::assertSame('No AI provider bonded — ai_prompt step requires one', $noAiRun['trace'][0]['error']);
    }

    public function test_ai_agents_llm(): void
    {
        $ref = self::reference()['agentsLlm'];

        $bonds = new Bonds;
        $agents = new LlmAgents($bonds);
        self::assertSame($ref['name'], $agents->name);

        $runCase = static function (callable $fn): array {
            try {
                return ['ok' => true, 'value' => $fn()];
            } catch (Throwable $e) {
                return [
                    'ok' => false,
                    'isAgentRunError' => $e instanceof AgentRunError,
                    'message' => $e->getMessage(),
                    'usage' => $e instanceof AgentRunError ? $e->usage : null,
                    'steps' => $e instanceof AgentRunError ? $e->steps : null,
                ];
            }
        };

        $assertRunCase = static function (array $expected, array $actual): void {
            if ($expected['ok']) {
                self::assertTrue($actual['ok']);
                self::assertSame($expected['value'], $actual['value']);
            } else {
                self::assertFalse($actual['ok']);
                self::assertSame($expected['isAgentRunError'], $actual['isAgentRunError']);
                self::assertSame($expected['message'], $actual['message']);
                self::assertSame($expected['usage'], $actual['usage']);
                self::assertSame($expected['steps'], $actual['steps']);
            }
        };

        $recorded = [];
        /** @param list<array<string,mixed>> $turns */
        $bindScripted = static function (array $turns, ?string $name = null) use ($bonds, &$recorded): void {
            $recorded = [];
            $prov = new class(array_values($turns), $recorded) implements ChatProvider
            {
                /**
                 * @param  list<array<string,mixed>>  $turns
                 * @param  list<array<string,mixed>>  $recorded
                 */
                public function __construct(private array $turns, private array &$recorded) {}

                public function chat(array $params): iterable
                {
                    $snap = $params;
                    if (isset($snap['tools']) && is_array($snap['tools'])) {
                        $snap['tools'] = array_map(static fn (array $t): string => (string) $t['name'], $snap['tools']);
                    }
                    if (isset($snap['signal'])) {
                        $snap['signal'] = ['aborted' => ! empty($snap['signal']['aborted'])];
                    }
                    $this->recorded[] = $snap;
                    $next = array_shift($this->turns);
                    if ($next === null) {
                        throw new RuntimeException('No scripted turn left');
                    }
                    foreach ($next['events'] as $ev) {
                        yield $ev;
                    }
                }
            };
            if ($name !== null) {
                $bonds->bond('ai', $name, $prov);
            } else {
                $bonds->bond('ai', $prov);
            }
        };

        $bindScripted([]);
        $assertRunCase($ref['noTaskOrMessages'], $runCase(static fn () => $agents->run([])));
        $assertRunCase($ref['bothTaskAndMessages'], $runCase(static fn () => $agents->run(['task' => 'hi', 'messages' => [['role' => 'user', 'content' => 'hi']]])));
        $assertRunCase($ref['badToolLimitZero'], $runCase(static fn () => $agents->run(['task' => 'hi', 'maxToolResultChars' => 0])));
        $assertRunCase($ref['badToolLimitFrac'], $runCase(static fn () => $agents->run(['task' => 'hi', 'maxToolResultChars' => 0.9])));
        $assertRunCase($ref['badMaxSteps'], $runCase(static fn () => $agents->run(['task' => 'hi', 'maxSteps' => INF])));
        $assertRunCase($ref['missingNamedProvider'], $runCase(static fn () => $agents->run(['task' => 'hi', 'provider' => 'no-such-ai'])));

        // Multi-turn with tools, thinking, cacheControl, onEvent, truncation with surrogate pair
        $bindScripted([
            [
                'events' => [
                    ['type' => 'thinking', 'content' => 'Plan step 1.'],
                    ['type' => 'text', 'content' => 'Calling tools.'],
                    ['type' => 'tool_use', 'id' => 'c1', 'name' => 'echo', 'input' => ['text' => '1234😀567890']],
                    ['type' => 'tool_use', 'id' => 'c2', 'name' => 'missing_tool', 'input' => []],
                    ['type' => 'tool_use', 'id' => 'c3', 'name' => 'boom', 'input' => ['x' => 1]],
                    ['type' => 'done', 'usage' => ['inputTokens' => 10, 'outputTokens' => 20, 'cacheCreationInputTokens' => 3, 'cacheReadInputTokens' => 4]],
                ],
            ],
            [
                'events' => [
                    ['type' => 'text', 'content' => 'Final answer.'],
                    ['type' => 'done', 'usage' => ['inputTokens' => 15, 'outputTokens' => 8, 'cacheReadInputTokens' => 6]],
                ],
            ],
        ]);
        $seenEvents = [];
        $multiRes = $runCase(static function () use ($agents, &$seenEvents): array {
            return $agents->run([
                'task' => 'Run tools',
                'system' => 'Be crisp.',
                'model' => 'm-1',
                'maxTokens' => 512,
                'temperature' => 0.1,
                'thinking' => ['budgetTokens' => 1024],
                'cacheControl' => ['type' => 'ephemeral'],
                'maxToolResultChars' => 5.9,
                'tools' => [
                    ['name' => 'echo', 'description' => 'Echo', 'parameters' => ['type' => 'object'], 'execute' => static fn (array $inp): string => (string) $inp['text']],
                    ['name' => 'boom', 'description' => 'Boom', 'parameters' => ['type' => 'object'], 'execute' => static function (): never {
                        throw new RuntimeException('tool exploded');
                    }],
                ],
                'onEvent' => static function (array $ev) use (&$seenEvents): void {
                    $seenEvents[] = $ev;
                },
            ]);
        });
        $assertRunCase($ref['multiTurn']['result'], $multiRes);
        self::assertEquals($ref['multiTurn']['requests'], $recorded);
        self::assertSame($ref['multiTurn']['seenEvents'], $seenEvents);

        // Named provider + messages + stream: false + object tool result
        $bindScripted([
            [
                'events' => [
                    ['type' => 'tool_use', 'id' => 'o1', 'name' => 'obj', 'input' => []],
                    ['type' => 'done', 'usage' => ['inputTokens' => 3, 'outputTokens' => 4]],
                ],
            ],
            [
                'events' => [
                    ['type' => 'text', 'content' => 'Done via named.'],
                    ['type' => 'done', 'usage' => ['inputTokens' => 5, 'outputTokens' => 6]],
                ],
            ],
        ], 'named-ai');
        $namedRes = $runCase(static fn () => $agents->run([
            'provider' => 'named-ai',
            'messages' => [['role' => 'user', 'content' => 'from history']],
            'stream' => false,
            'tools' => [['name' => 'obj', 'description' => 'Obj', 'parameters' => ['type' => 'object'], 'execute' => static fn (): array => ['a' => 1, 'b' => 'ok']]],
        ]));
        $assertRunCase($ref['namedMessages']['result'], $namedRes);
        self::assertEquals($ref['namedMessages']['requests'], $recorded);

        // Provider error mid-run with usage snapshot
        $bindScripted([
            ['events' => [['type' => 'tool_use', 'id' => 't1', 'name' => 'noop', 'input' => []], ['type' => 'done', 'usage' => ['inputTokens' => 7, 'outputTokens' => 3]]]],
            ['events' => [['type' => 'usage', 'usage' => ['inputTokens' => 11, 'outputTokens' => 2]], ['type' => 'error', 'message' => 'rate limited'], ['type' => 'error', 'message' => 'second ignored']]],
        ]);
        $assertRunCase($ref['providerErrorMidRun'], $runCase(static fn () => $agents->run([
            'task' => 'fail mid run',
            'tools' => [['name' => 'noop', 'description' => 'Noop', 'parameters' => ['type' => 'object'], 'execute' => static fn (): string => 'ok']],
        ])));

        // Abort signal before tool execution
        $bindScripted([
            ['events' => [['type' => 'tool_use', 'id' => 'a1', 'name' => 'noop', 'input' => []], ['type' => 'done', 'usage' => ['inputTokens' => 4, 'outputTokens' => 2]]]],
        ]);
        $assertRunCase($ref['abortedBeforeTool'], $runCase(static fn () => $agents->run([
            'task' => 'abort me',
            'signal' => ['aborted' => true],
            'tools' => [['name' => 'noop', 'description' => 'Noop', 'parameters' => ['type' => 'object'], 'execute' => static fn (): string => 'never']],
        ])));

        // Step budget exhausted: with & without lastText
        $bindScripted([
            ['events' => [['type' => 'text', 'content' => 'Partial progress.'], ['type' => 'tool_use', 'id' => 'b1', 'name' => 'noop', 'input' => []], ['type' => 'done', 'usage' => ['inputTokens' => 2, 'outputTokens' => 2]]]],
        ]);
        $assertRunCase($ref['budgetWithLastText'], $runCase(static fn () => $agents->run([
            'task' => 'loop',
            'maxSteps' => 1,
            'tools' => [['name' => 'noop', 'description' => 'Noop', 'parameters' => ['type' => 'object'], 'execute' => static fn (): string => 'ok']],
        ])));

        $bindScripted([
            ['events' => [['type' => 'tool_use', 'id' => 'b2', 'name' => 'noop', 'input' => []], ['type' => 'done', 'usage' => ['inputTokens' => 2, 'outputTokens' => 2]]]],
        ]);
        $assertRunCase($ref['budgetNoText'], $runCase(static fn () => $agents->run([
            'task' => 'loop',
            'maxSteps' => 1,
            'tools' => [['name' => 'noop', 'description' => 'Noop', 'parameters' => ['type' => 'object'], 'execute' => static fn (): string => 'ok']],
        ])));

        // finalSynthesisOnBudgetExhaustion: ok, tool request, reasoning-only, empty
        $bindScripted([
            ['events' => [['type' => 'tool_use', 'id' => 's1', 'name' => 'noop', 'input' => []], ['type' => 'done', 'usage' => ['inputTokens' => 5, 'outputTokens' => 3]]]],
            ['events' => [['type' => 'text', 'content' => 'Synthesized final answer.'], ['type' => 'done', 'usage' => ['inputTokens' => 9, 'outputTokens' => 4]]]],
        ]);
        $synthOk = $runCase(static fn () => $agents->run([
            'task' => 'synth ok',
            'maxSteps' => 1,
            'finalSynthesisOnBudgetExhaustion' => true,
            'tools' => [['name' => 'noop', 'description' => 'Noop', 'parameters' => ['type' => 'object'], 'execute' => static fn (): string => 'evidence']],
        ]));
        $assertRunCase($ref['synthOk']['result'], $synthOk);
        self::assertEquals($ref['synthOk']['requests'], $recorded);

        $bindScripted([
            ['events' => [['type' => 'tool_use', 'id' => 's2', 'name' => 'noop', 'input' => []], ['type' => 'done', 'usage' => ['inputTokens' => 1, 'outputTokens' => 1]]]],
            ['events' => [['type' => 'text', 'content' => 'want tool'], ['type' => 'tool_use', 'id' => 's3', 'name' => 'noop', 'input' => []], ['type' => 'done', 'usage' => ['inputTokens' => 2, 'outputTokens' => 2]]]],
        ]);
        $assertRunCase($ref['synthToolReq'], $runCase(static fn () => $agents->run([
            'task' => 'synth tool',
            'maxSteps' => 1,
            'finalSynthesisOnBudgetExhaustion' => true,
            'tools' => [['name' => 'noop', 'description' => 'Noop', 'parameters' => ['type' => 'object'], 'execute' => static fn (): string => 'ok']],
        ])));

        $bindScripted([
            ['events' => [['type' => 'tool_use', 'id' => 's4', 'name' => 'noop', 'input' => []], ['type' => 'done', 'usage' => ['inputTokens' => 1, 'outputTokens' => 1]]]],
            ['events' => [['type' => 'thinking', 'content' => 'still thinking'], ['type' => 'done', 'usage' => ['inputTokens' => 2, 'outputTokens' => 2]]]],
        ]);
        $assertRunCase($ref['synthReasoningOnly'], $runCase(static fn () => $agents->run([
            'task' => 'synth reasoning',
            'maxSteps' => 1,
            'finalSynthesisOnBudgetExhaustion' => true,
            'tools' => [['name' => 'noop', 'description' => 'Noop', 'parameters' => ['type' => 'object'], 'execute' => static fn (): string => 'ok']],
        ])));

        $bindScripted([
            ['events' => [['type' => 'tool_use', 'id' => 's5', 'name' => 'noop', 'input' => []], ['type' => 'done', 'usage' => ['inputTokens' => 1, 'outputTokens' => 1]]]],
            ['events' => [['type' => 'done', 'usage' => ['inputTokens' => 2, 'outputTokens' => 2]]]],
        ]);
        $assertRunCase($ref['synthEmpty'], $runCase(static fn () => $agents->run([
            'task' => 'synth empty',
            'maxSteps' => 1,
            'finalSynthesisOnBudgetExhaustion' => true,
            'tools' => [['name' => 'noop', 'description' => 'Noop', 'parameters' => ['type' => 'object'], 'execute' => static fn (): string => 'ok']],
        ])));
    }
}
