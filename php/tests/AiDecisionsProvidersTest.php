<?php

declare(strict_types=1);

namespace Molecule\Tests;

use GuzzleHttp\Client;
use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\HandlerStack;
use GuzzleHttp\Middleware;
use GuzzleHttp\Psr7\Response;
use Molecule\AI\ChatProvider;
use Molecule\Bonds;
use Molecule\Providers\InternDecisions;
use Molecule\Providers\JeffDecisions;
use Molecule\Providers\JevDecisions;
use Molecule\Providers\KevDecisions;
use Molecule\Providers\LayaDecisions;
use Molecule\Providers\LiquidD1Decisions;
use Molecule\Providers\LlmDecisions;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;
use Throwable;

final class AiDecisionsProvidersTest extends TestCase
{
    /** @return array<string,mixed> */
    private static function reference(): array
    {
        static $ref;

        return $ref ??= json_decode(
            (new Process(['node', __DIR__.'/published/ai-decisions-providers.mjs'], null, [
                'INTERN_DECISION_URL' => false,
                'INTERN_DECISION_API_KEY' => false,
                'JEFF_URL' => false,
                'JEFF_API_KEY' => false,
                'TYPESAFE_BASE_URL' => false,
                'TYPESAFE_API_KEY' => false,
                'KEV_URL' => false,
                'KEV_API_KEY' => false,
                'LAYA_URL' => false,
                'LAYA_API_KEY' => false,
                'LIQUID_BASE_URL' => false,
                'LIQUID_DECISIONS_URL' => false,
                'LIQUID_API_KEY' => false,
            ]))->mustRun()->getOutput(),
            true,
            flags: JSON_THROW_ON_ERROR,
        );
    }

    /** @return array<string,array<string,mixed>> */
    private static function sampleQuestions(): array
    {
        return [
            'urgent' => ['type' => 'yesNo', 'instructions' => 'Is this urgent?', 'criteria' => ['yes' => 'Needs immediate action', 'no' => 'Can wait']],
            'route' => ['type' => 'choice', 'instructions' => 'Pick queue', 'criteria' => ['billing' => 'Payment issue', 'tech' => 'Bug report']],
            'quality' => ['type' => 'score', 'instructions' => 'Rate clarity', 'criteria' => ['Poor', 'Fair', 'Great']],
        ];
    }

    /** @return array<string,mixed> */
    private static function sampleWireResponse(): array
    {
        return [
            'model' => 'wire-model-1',
            'answers' => [
                'urgent' => ['noul' => 0.85],
                'route' => ['choice' => 'tech', 'probabilities' => ['billing' => 0.2, 'tech' => 0.8]],
                'quality' => ['score' => 1.7, 'probabilities' => ['0' => 0.1, '1' => 0.2, '2' => 0.7]],
            ],
            'usage' => ['input_tokens' => 42, 'output_tokens' => 11],
        ];
    }

    /** @return array{ok:bool,value?:mixed,message?:string,status?:?int} */
    private static function runCatch(callable $fn): array
    {
        try {
            return ['ok' => true, 'value' => $fn()];
        } catch (Throwable $e) {
            $code = (int) $e->getCode();

            return ['ok' => false, 'message' => $e->getMessage(), 'status' => $code > 0 ? $code : null];
        }
    }

    /**
     * @param  array<string,mixed>  $expected
     * @param  array<string,mixed>  $actual
     */
    private static function assertOutcome(array $expected, array $actual): void
    {
        self::assertSame($expected['ok'], $actual['ok']);
        if ($expected['ok']) {
            self::assertEquals($expected['value'], $actual['value']);
        } else {
            self::assertSame($expected['message'], $actual['message']);
            self::assertSame($expected['status'], $actual['status']);
        }
    }

    /**
     * @param  list<array{status?:int,headers?:array<string,string>,json?:mixed,raw?:string}>  $replies
     * @param  callable(Client,callable(int):void):mixed  $run
     * @param  array<string,mixed>  $expected
     */
    private static function assertHttpRun(array $replies, callable $run, array $expected): void
    {
        $mock = new MockHandler;
        foreach ($replies as $rep) {
            $body = array_key_exists('raw', $rep) ? $rep['raw'] : json_encode($rep['json'] ?? [], JSON_THROW_ON_ERROR);
            $mock->append(new Response($rep['status'] ?? 200, $rep['headers'] ?? ['content-type' => 'application/json'], $body));
        }
        $history = [];
        $delays = [];
        $stack = HandlerStack::create($mock);
        $stack->push(Middleware::history($history));
        $client = new Client(['handler' => $stack]);
        $sleep = static function (int $ms) use (&$delays): void {
            $delays[] = $ms;
        };

        $actual = self::runCatch(static fn () => $run($client, $sleep));
        self::assertOutcome($expected['result'], $actual);
        self::assertSame($expected['delays'], $delays);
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
        }
    }

    public function test_ai_decisions_llm(): void
    {
        $ref = self::reference()['llm'];

        self::assertSame($ref['extracted'], [
            'plain' => LlmDecisions::extractJsonObject('{"a":1}'),
            'fenced' => LlmDecisions::extractJsonObject("Here you go:\n```json\n{\"x\":\"a\\\"b{c}\"}\n```\nThanks"),
            'nested' => LlmDecisions::extractJsonObject('prefix {"a":{"b":2}} suffix'),
            'none' => LlmDecisions::extractJsonObject('no json here'),
        ]);

        $chatCalls = [];
        $nextReply = ['text' => '{}', 'usage' => null, 'error' => null];
        $makeAi = static function (string $tag) use (&$chatCalls, &$nextReply): ChatProvider {
            return new class($tag, $chatCalls, $nextReply) implements ChatProvider
            {
                /**
                 * @param  list<array<string,mixed>>  $chatCalls
                 * @param  array{text:string,usage:?array<string,int>,error:?string}  $nextReply
                 */
                public function __construct(private string $tag, private array &$chatCalls, private array &$nextReply) {}

                public function chat(array $params): iterable
                {
                    $this->chatCalls[] = ['tag' => $this->tag, 'params' => $params];
                    if ($this->nextReply['error'] !== null) {
                        yield ['type' => 'error', 'message' => $this->nextReply['error']];

                        return;
                    }
                    if ($this->nextReply['text'] !== '') {
                        yield ['type' => 'text', 'content' => $this->nextReply['text']];
                    }
                    if ($this->nextReply['usage'] !== null) {
                        yield ['type' => 'done', 'usage' => $this->nextReply['usage']];
                    }
                }
            };
        };

        $bonds = new Bonds;
        $bonds->bond('ai', $makeAi('default-ai'));
        $bonds->bond('ai', 'named-ai', $makeAi('named-ai'));

        $llmDefault = new LlmDecisions($bonds, ['model' => 'cfg-model', 'temperature' => 0]);
        $llmNamed = new LlmDecisions($bonds, ['aiProvider' => 'named-ai']);
        $llmMissing = new LlmDecisions($bonds, ['aiProvider' => 'absent-ai']);
        $llmDirect = new LlmDecisions($bonds, ['aiProvider' => $makeAi('direct-ai')]);

        $c = $ref['cases'];
        self::assertSame($c['name'], $llmDefault->name);
        self::assertOutcome($c['noState'], self::runCatch(static fn () => $llmDefault->decide(['questions' => self::sampleQuestions()])));
        self::assertOutcome($c['noQuestions'], self::runCatch(static fn () => $llmDefault->decide(['state' => 'hello', 'questions' => []])));
        self::assertOutcome($c['missingNamedAi'], self::runCatch(static fn () => $llmMissing->decide(['state' => 'hello', 'questions' => self::sampleQuestions()])));

        $nextReply = [
            'text' => "```json\n{\"urgent\":{\"probability\":0.8},\"route\":{\"probabilities\":{\"billing\":0.1,\"tech\":0.3}},\"quality\":{\"probabilities\":[0,0,0]}}\n```",
            'usage' => ['inputTokens' => 100, 'outputTokens' => 25],
            'error' => null,
        ];
        self::assertOutcome($c['fullWithImages'], self::runCatch(static fn () => $llmDefault->decide([
            'state' => ['ticket' => 'broken button'],
            'images' => [['mimeType' => 'image/png', 'data' => 'AQID']],
            'questions' => self::sampleQuestions(),
            'minConfidence' => 0.78,
        ])));

        $nextReply = ['text' => '{"urgent":{"probability":0.2}}', 'usage' => null, 'error' => null];
        self::assertOutcome($c['namedAiOverrideModel'], self::runCatch(static fn () => $llmNamed->decide([
            'state' => 'plain string state',
            'model' => 'override-model',
            'questions' => ['urgent' => ['type' => 'yesNo', 'instructions' => 'Urgent?']],
        ])));

        $nextReply = ['text' => '{"urgent":{"probability":0.9}}', 'usage' => null, 'error' => null];
        self::assertOutcome($c['directAi'], self::runCatch(static fn () => $llmDirect->decide([
            'state' => 'direct state',
            'questions' => ['urgent' => ['type' => 'yesNo', 'instructions' => 'Urgent?']],
        ])));

        $nextReply = ['text' => 'not valid json at all', 'usage' => null, 'error' => null];
        self::assertOutcome($c['badJson'], self::runCatch(static fn () => $llmDefault->decide(['state' => 'x', 'questions' => ['q' => ['type' => 'yesNo', 'instructions' => 'y?']]])));

        $nextReply = ['text' => '{}', 'usage' => null, 'error' => null];
        self::assertOutcome($c['missingAnswer'], self::runCatch(static fn () => $llmDefault->decide(['state' => 'x', 'questions' => ['q' => ['type' => 'yesNo', 'instructions' => 'y?']]])));

        $nextReply = ['text' => '{"q":{}}', 'usage' => null, 'error' => null];
        self::assertOutcome($c['missingProb'], self::runCatch(static fn () => $llmDefault->decide(['state' => 'x', 'questions' => ['q' => ['type' => 'yesNo', 'instructions' => 'y?']]])));

        $nextReply = ['text' => '', 'usage' => null, 'error' => 'upstream 500'];
        self::assertOutcome($c['providerError'], self::runCatch(static fn () => $llmDefault->decide(['state' => 'x', 'questions' => ['q' => ['type' => 'yesNo', 'instructions' => 'y?']]])));

        self::assertEquals($ref['chatCalls'], $chatCalls);
    }

    public function test_ai_decisions_intern_decision(): void
    {
        $c = self::reference()['internDecision'];
        $p = new InternDecisions(['baseUrl' => 'https://intern.invalid/', 'apiKey' => 'int-key']);
        self::assertSame($c['name'], $p->name);
        self::assertOutcome($c['noState'], self::runCatch(static fn () => $p->decide(['questions' => self::sampleQuestions()])));
        self::assertOutcome($c['noQuestions'], self::runCatch(static fn () => $p->decide(['state' => 'x', 'questions' => []])));
        $tooManyQ = [];
        for ($i = 0; $i < 17; $i++) {
            $tooManyQ['q'.$i] = ['type' => 'yesNo', 'instructions' => 'ok?'];
        }
        self::assertOutcome($c['tooManyQuestions'], self::runCatch(static fn () => $p->decide(['state' => 'x', 'questions' => $tooManyQ])));
        self::assertOutcome($c['zeroOptions'], self::runCatch(static fn () => $p->decide(['state' => 'x', 'questions' => ['c' => ['type' => 'choice', 'instructions' => 'pick', 'criteria' => []]]])));
        self::assertOutcome($c['tooManyImages'], self::runCatch(static fn () => $p->decide([
            'state' => 'x',
            'questions' => ['q' => ['type' => 'yesNo', 'instructions' => '?']],
            'images' => array_fill(0, 9, ['mimeType' => 'image/png', 'data' => 'AQID']),
        ])));
        self::assertOutcome($c['badMime'], self::runCatch(static fn () => $p->decide([
            'state' => 'x',
            'questions' => ['q' => ['type' => 'yesNo', 'instructions' => '?']],
            'images' => [['mimeType' => 'image/bmp', 'data' => 'AQID']],
        ])));
        self::assertOutcome($c['emptyImg'], self::runCatch(static fn () => $p->decide([
            'state' => 'x',
            'questions' => ['q' => ['type' => 'yesNo', 'instructions' => '?']],
            'images' => [['mimeType' => 'image/png', 'data' => '']],
        ])));

        self::assertHttpRun(
            [
                ['status' => 429, 'headers' => ['retry-after' => '1'], 'json' => ['detail' => 'slow down']],
                ['status' => 200, 'json' => self::sampleWireResponse()],
            ],
            static fn (Client $client, callable $sleep): array => (new InternDecisions([
                'baseUrl' => 'https://intern.invalid/',
                'apiKey' => 'int-key',
                'headers' => static fn (): array => ['x-trace' => 't1'],
                'sleepMs' => $sleep,
            ], $client))->decide([
                'state' => 'refund please',
                'questions' => self::sampleQuestions(),
                'images' => [['mimeType' => 'image/png', 'data' => 'AQID']],
                'minConfidence' => 0.82,
            ]),
            $c['successWithRetry'],
        );

        self::assertHttpRun(
            [['status' => 422, 'json' => ['detail' => 'invalid schema']]],
            static fn (Client $client, callable $sleep): array => (new InternDecisions([
                'baseUrl' => 'https://intern.invalid/',
                'apiKey' => 'int-key',
                'headers' => static fn (): array => ['x-trace' => 't1'],
                'sleepMs' => $sleep,
            ], $client))->decide(['state' => 'x', 'questions' => ['q' => ['type' => 'yesNo', 'instructions' => '?']]]),
            $c['errorDetail'],
        );
    }

    public function test_ai_decisions_jeff(): void
    {
        $c = self::reference()['jeff'];
        $p = new JeffDecisions(['baseUrl' => 'https://jeff.invalid/', 'apiKey' => 'jeff-key', 'maxOptions' => 2]);
        self::assertSame($c['name'], $p->name);
        self::assertOutcome($c['tooManyChoices'], self::runCatch(static fn () => $p->decide(['state' => 'x', 'questions' => ['c' => ['type' => 'choice', 'instructions' => 'p', 'criteria' => ['a' => '1', 'b' => '2', 'c' => '3']]]])));
        self::assertOutcome($c['tooFewScores'], self::runCatch(static fn () => $p->decide(['state' => 'x', 'questions' => ['s' => ['type' => 'score', 'instructions' => 'r', 'criteria' => ['only one']]]])));
        self::assertOutcome($c['tooManyImages'], self::runCatch(static fn () => $p->decide([
            'state' => 'x',
            'questions' => ['q' => ['type' => 'yesNo', 'instructions' => '?']],
            'images' => array_fill(0, 5, ['mimeType' => 'image/png', 'data' => 'AQID']),
        ])));
        self::assertOutcome($c['badMime'], self::runCatch(static fn () => $p->decide([
            'state' => 'x',
            'questions' => ['q' => ['type' => 'yesNo', 'instructions' => '?']],
            'images' => [['mimeType' => 'image/gif', 'data' => 'AQID']],
        ])));

        self::assertHttpRun(
            [
                ['status' => 503, 'json' => ['error' => ['message' => 'busy']]],
                ['status' => 200, 'json' => self::sampleWireResponse()],
            ],
            static fn (Client $client, callable $sleep): array => (new JeffDecisions([
                'baseUrl' => 'https://jeff.invalid/',
                'apiKey' => 'jeff-key',
                'maxOptions' => 2,
                'headers' => static fn (): array => ['x-env' => 'test'],
                'sleepMs' => $sleep,
            ], $client))->decide([
                'state' => ['text' => 'invoice'],
                'questions' => self::sampleQuestions(),
                'images' => [['mimeType' => 'image/webp', 'data' => 'AQID']],
                'model' => 'jeff-custom',
            ]),
            $c['successWithImages'],
        );

        self::assertHttpRun(
            [['status' => 400, 'json' => ['error' => ['message' => 'bad model']]]],
            static fn (Client $client, callable $sleep): array => (new JeffDecisions([
                'baseUrl' => 'https://jeff.invalid/',
                'apiKey' => 'jeff-key',
                'maxOptions' => 2,
                'headers' => static fn (): array => ['x-env' => 'test'],
                'sleepMs' => $sleep,
            ], $client))->decide(['state' => 'x', 'questions' => ['q' => ['type' => 'yesNo', 'instructions' => '?']]]),
            $c['errorResp'],
        );
    }

    public function test_ai_decisions_jev(): void
    {
        $c = self::reference()['jev'];
        $noKey = new JevDecisions(['baseUrl' => 'https://jev.invalid', 'apiKey' => '']);
        $p = new JevDecisions(['baseUrl' => 'https://jev.invalid/', 'apiKey' => 'jev-key', 'model' => 'jev-2']);
        self::assertSame($c['name'], $p->name);
        self::assertOutcome($c['noKey'], self::runCatch(static fn () => $noKey->decide(['state' => 'x', 'questions' => ['q' => ['type' => 'yesNo', 'instructions' => '?']]])));
        self::assertOutcome($c['imagesRejected'], self::runCatch(static fn () => $p->decide([
            'state' => 'x',
            'questions' => ['q' => ['type' => 'yesNo', 'instructions' => '?']],
            'images' => [['mimeType' => 'image/png', 'data' => 'AQID']],
        ])));

        self::assertHttpRun(
            [['status' => 200, 'json' => self::sampleWireResponse()]],
            static fn (Client $client, callable $sleep): array => (new JevDecisions([
                'baseUrl' => 'https://jev.invalid/',
                'apiKey' => 'jev-key',
                'model' => 'jev-2',
                'headers' => static fn (): array => ['x-client' => 'mol'],
                'sleepMs' => $sleep,
            ], $client))->decide(['state' => 'jev state', 'questions' => self::sampleQuestions(), 'minConfidence' => 0.75]),
            $c['success'],
        );

        self::assertHttpRun(
            [['status' => 401, 'json' => ['detail' => 'bad token']]],
            static fn (Client $client, callable $sleep): array => (new JevDecisions([
                'baseUrl' => 'https://jev.invalid/',
                'apiKey' => 'jev-key',
                'model' => 'jev-2',
                'headers' => static fn (): array => ['x-client' => 'mol'],
                'sleepMs' => $sleep,
            ], $client))->decide(['state' => 'x', 'questions' => ['q' => ['type' => 'yesNo', 'instructions' => '?']]]),
            $c['errorResp'],
        );
    }

    public function test_ai_decisions_kev(): void
    {
        $c = self::reference()['kev'];
        $p = new KevDecisions(['baseUrl' => 'https://kev.invalid/', 'apiKey' => 'kev-key', 'maxOptions' => 3]);
        self::assertSame($c['name'], $p->name);
        self::assertOutcome($c['imagesRejected'], self::runCatch(static fn () => $p->decide([
            'state' => 'x',
            'questions' => ['q' => ['type' => 'yesNo', 'instructions' => '?']],
            'images' => [['mimeType' => 'image/png', 'data' => 'AQID']],
        ])));
        self::assertOutcome($c['tooManyChoices'], self::runCatch(static fn () => $p->decide(['state' => 'x', 'questions' => ['c' => ['type' => 'choice', 'instructions' => 'p', 'criteria' => ['a' => '1', 'b' => '2', 'c' => '3', 'd' => '4']]]])));
        self::assertOutcome($c['tooManyScores'], self::runCatch(static fn () => $p->decide(['state' => 'x', 'questions' => ['s' => ['type' => 'score', 'instructions' => 'r', 'criteria' => ['0', '1', '2', '3']]]])));

        self::assertHttpRun(
            [['status' => 200, 'json' => self::sampleWireResponse()]],
            static fn (Client $client, callable $sleep): array => (new KevDecisions([
                'baseUrl' => 'https://kev.invalid/',
                'apiKey' => 'kev-key',
                'maxOptions' => 3,
                'headers' => static fn (): array => ['x-k' => '1'],
                'sleepMs' => $sleep,
            ], $client))->decide(['state' => 'kev state', 'questions' => self::sampleQuestions()]),
            $c['success'],
        );
    }

    public function test_ai_decisions_laya(): void
    {
        $c = self::reference()['laya'];
        $pNoModel = new LayaDecisions(['baseUrl' => 'https://laya.invalid/', 'apiKey' => 'laya-key']);
        self::assertSame($c['name'], $pNoModel->name);
        self::assertOutcome($c['imagesRejected'], self::runCatch(static fn () => $pNoModel->decide([
            'state' => 'x',
            'questions' => ['q' => ['type' => 'yesNo', 'instructions' => '?']],
            'images' => [['mimeType' => 'image/png', 'data' => 'AQID']],
        ])));

        self::assertHttpRun(
            [['status' => 200, 'json' => self::sampleWireResponse()]],
            static fn (Client $client, callable $sleep): array => (new LayaDecisions([
                'baseUrl' => 'https://laya.invalid/',
                'apiKey' => 'laya-key',
                'sleepMs' => $sleep,
            ], $client))->decide(['state' => 'laya state', 'questions' => self::sampleQuestions()]),
            $c['noModelSuccess'],
        );

        self::assertHttpRun(
            [['status' => 200, 'json' => self::sampleWireResponse()]],
            static fn (Client $client, callable $sleep): array => (new LayaDecisions([
                'baseUrl' => 'https://laya.invalid/',
                'model' => 'laya-v1',
                'headers' => static fn (): array => ['x-laya' => 'ok'],
                'sleepMs' => $sleep,
            ], $client))->decide(['state' => 'laya state 2', 'questions' => self::sampleQuestions()]),
            $c['withModelSuccess'],
        );
    }

    public function test_ai_decisions_liquid_d1(): void
    {
        $c = self::reference()['liquidD1'];
        $noKeyHosted = new LiquidD1Decisions(['baseUrl' => 'https://liquid.invalid', 'apiKey' => '']);
        $hosted = new LiquidD1Decisions(['baseUrl' => 'https://liquid.invalid/', 'apiKey' => 'liq-key']);
        self::assertSame($c['name'], $hosted->name);
        self::assertOutcome($c['noKeyHosted'], self::runCatch(static fn () => $noKeyHosted->decide(['state' => 'x', 'questions' => ['q' => ['type' => 'yesNo', 'instructions' => '?']]])));
        self::assertOutcome($c['freeModelWithImages'], self::runCatch(static fn () => $hosted->decide([
            'state' => 'x',
            'model' => 'd1:free',
            'questions' => ['q' => ['type' => 'yesNo', 'instructions' => '?']],
            'images' => [['mimeType' => 'image/png', 'data' => 'AQID']],
        ])));
        self::assertOutcome($c['scoreTooFew'], self::runCatch(static fn () => $hosted->decide(['state' => 'x', 'questions' => ['s' => ['type' => 'score', 'instructions' => 'r', 'criteria' => ['one']]]])));
        self::assertOutcome($c['tooManyImages'], self::runCatch(static fn () => $hosted->decide([
            'state' => 'x',
            'questions' => ['q' => ['type' => 'yesNo', 'instructions' => '?']],
            'images' => array_fill(0, 9, ['mimeType' => 'image/png', 'data' => 'AQID']),
        ])));
        self::assertOutcome($c['badMime'], self::runCatch(static fn () => $hosted->decide([
            'state' => 'x',
            'questions' => ['q' => ['type' => 'yesNo', 'instructions' => '?']],
            'images' => [['mimeType' => 'image/svg+xml', 'data' => 'AQID']],
        ])));
        self::assertOutcome($c['emptyImgData'], self::runCatch(static fn () => $hosted->decide([
            'state' => 'x',
            'questions' => ['q' => ['type' => 'yesNo', 'instructions' => '?']],
            'images' => [['mimeType' => 'image/png', 'data' => '']],
        ])));

        self::assertHttpRun(
            [['status' => 200, 'json' => self::sampleWireResponse()]],
            static fn (Client $client, callable $sleep): array => (new LiquidD1Decisions([
                'baseUrl' => 'https://liquid.invalid/',
                'apiKey' => 'liq-key',
                'headers' => static fn (): array => ['x-liq' => '1'],
                'sleepMs' => $sleep,
            ], $client))->decide([
                'state' => 'hosted state',
                'questions' => self::sampleQuestions(),
                'images' => [['mimeType' => 'image/jpeg', 'data' => 'AQID']],
                'minConfidence' => 0.8,
            ]),
            $c['hostedWithImages'],
        );

        self::assertHttpRun(
            [
                ['status' => 502, 'raw' => 'bad gateway'],
                ['status' => 200, 'json' => self::sampleWireResponse()],
            ],
            static fn (Client $client, callable $sleep): array => (new LiquidD1Decisions([
                'decisionsUrl' => 'http://127.0.0.1:8081/',
                'model' => 'd1-3b',
                'sleepMs' => $sleep,
            ], $client))->decide(['state' => 'local state', 'questions' => self::sampleQuestions()]),
            $c['selfHostedNoKey'],
        );
    }
}
