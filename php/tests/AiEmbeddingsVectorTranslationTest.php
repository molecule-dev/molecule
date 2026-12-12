<?php

declare(strict_types=1);

namespace Molecule\Tests;

use GuzzleHttp\Client;
use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\HandlerStack;
use GuzzleHttp\Middleware;
use GuzzleHttp\Psr7\Response;
use Molecule\Providers\BergamotTranslation;
use Molecule\Providers\EmbeddingGemma;
use Molecule\Providers\LocalEmbeddings;
use Molecule\Providers\MadladTranslation;
use Molecule\Providers\PineconeVectorStore;
use PHPUnit\Framework\TestCase;
use Psr\Http\Message\RequestInterface;
use Symfony\Component\Process\Process;
use Throwable;

final class AiEmbeddingsVectorTranslationTest extends TestCase
{
    /** @return array<string,mixed> */
    private static function reference(): array
    {
        static $ref;

        return $ref ??= json_decode(
            (new Process(['node', __DIR__.'/published/ai-embeddings-vector-translation.mjs'], null, [
                'PINECONE_API_KEY' => false,
                'MOL_EMBEDDINGS_LOCAL_MODEL' => false,
                'MOL_EMBEDDINGS_LOCAL_BATCH_SIZE' => false,
                'MOL_EMBEDDINGS_LOCAL_THREADS' => false,
                'MOL_EMBEDDINGS_LOCAL_TIMEOUT_MS' => false,
                'MOL_EMBEDDINGS_LOCAL_MODEL_PATH' => false,
                'MOL_EMBEDDINGS_LOCAL_CACHE_DIR' => false,
                'MOL_EMBEDDINGS_EMBEDDINGGEMMA_MODALITIES' => false,
                'MOL_EMBEDDINGS_EMBEDDINGGEMMA_TASK' => false,
                'MOL_EMBEDDINGS_EMBEDDINGGEMMA_MODEL' => false,
                'MOL_EMBEDDINGS_EMBEDDINGGEMMA_DTYPE' => false,
                'MOL_EMBEDDINGS_EMBEDDINGGEMMA_DEVICE' => false,
                'MOL_EMBEDDINGS_EMBEDDINGGEMMA_DIMENSIONS' => false,
                'MOL_EMBEDDINGS_EMBEDDINGGEMMA_BATCH_SIZE' => false,
                'MADLAD_BASE_URL' => false,
                'MADLAD_API_KEY' => false,
            ]))->mustRun()->getOutput(),
            true,
            flags: JSON_THROW_ON_ERROR,
        );
    }

    /** @return array{ok:bool,value:mixed,message:string,status:?int} */
    private static function runCatch(callable $fn): array
    {
        try {
            return ['ok' => true, 'value' => $fn(), 'message' => '', 'status' => null];
        } catch (Throwable $e) {
            $code = (int) $e->getCode();

            return ['ok' => false, 'value' => null, 'message' => $e->getMessage(), 'status' => $code > 0 ? $code : null];
        }
    }

    public function test_ai_vector_store_pinecone(): void
    {
        $ref = self::reference()['pinecone'];
        $host = 'mol-docs.svc.pinecone.invalid';
        $history = [];

        $handler = static function (RequestInterface $req) use ($host): Response {
            $url = (string) $req->getUri();
            $method = $req->getMethod();
            $rawBody = (string) $req->getBody();
            $body = $rawBody !== '' ? json_decode($rawBody, true, flags: JSON_THROW_ON_ERROR) : null;

            if ($method === 'POST' && str_ends_with($url, '/indexes')) {
                return new Response(201, ['content-type' => 'application/json'], json_encode([
                    'name' => $body['name'],
                    'dimension' => $body['dimension'],
                    'metric' => $body['metric'],
                    'host' => $host,
                    'status' => ['ready' => true, 'state' => 'Ready'],
                ], JSON_THROW_ON_ERROR));
            }
            if ($method === 'GET' && str_ends_with($url, '/indexes')) {
                return new Response(200, ['content-type' => 'application/json'], json_encode([
                    'indexes' => [['name' => 'mol-zebra'], ['name' => 'other-ignore'], ['name' => 'mol-alpha']],
                ], JSON_THROW_ON_ERROR));
            }
            if ($method === 'GET' && str_contains($url, '/indexes/mol-')) {
                return new Response(200, ['content-type' => 'application/json'], json_encode([
                    'name' => 'mol-docs',
                    'dimension' => 3,
                    'metric' => 'euclidean',
                    'host' => $host,
                    'status' => ['ready' => true, 'state' => 'Ready'],
                ], JSON_THROW_ON_ERROR));
            }
            if ($method === 'DELETE' && str_contains($url, '/indexes/mol-')) {
                return new Response(202, [], '');
            }
            if ($method === 'POST' && str_ends_with($url, '/vectors/upsert')) {
                return new Response(200, ['content-type' => 'application/json'], json_encode(['upsertedCount' => count($body['vectors'])], JSON_THROW_ON_ERROR));
            }
            if ($method === 'POST' && str_ends_with($url, '/query')) {
                return new Response(200, ['content-type' => 'application/json'], json_encode([
                    'matches' => [
                        ['id' => 'r1', 'score' => 0.25, 'values' => [1, 0, 0], 'metadata' => ['_content' => 'hello', 'tag' => 'a']],
                        ['id' => 'r2', 'score' => 3.0, 'values' => [0, 1, 0], 'metadata' => ['tag' => 'b']],
                    ],
                ], JSON_THROW_ON_ERROR));
            }
            if ($method === 'GET' && str_contains($url, '/vectors/fetch')) {
                return new Response(200, ['content-type' => 'application/json'], json_encode([
                    'vectors' => [
                        'r1' => ['id' => 'r1', 'values' => [1, 0, 0], 'metadata' => ['_content' => 'hello', 'tag' => 'a']],
                    ],
                ], JSON_THROW_ON_ERROR));
            }
            if ($method === 'POST' && str_ends_with($url, '/vectors/delete')) {
                return new Response(200, ['content-type' => 'application/json'], '{}');
            }

            return new Response(404, [], 'not found');
        };

        $stack = HandlerStack::create(new MockHandler(array_fill(0, 10, $handler)));
        $stack->push(Middleware::history($history));
        $p = new PineconeVectorStore([
            'apiKey' => 'pc-key',
            'cloud' => 'gcp',
            'region' => 'us-central1',
            'indexPrefix' => 'mol-',
            'waitUntilReady' => false,
        ], new Client(['handler' => $stack]));

        self::assertSame($ref['name'], $p->name);
        $p->createCollection(['name' => 'docs', 'dimension' => 3, 'metric' => 'euclidean']);
        $listed = $p->listCollections();
        $p->upsert([
            'collection' => 'docs',
            'records' => [
                ['id' => 'r1', 'embedding' => [1, 0, 0], 'content' => 'hello', 'metadata' => ['tag' => 'a']],
                ['id' => 'r2', 'embedding' => [0, 1, 0], 'metadata' => ['tag' => 'b']],
            ],
        ]);
        $queried = $p->query([
            'collection' => 'docs',
            'embedding' => [1, 0, 0],
            'topK' => 5,
            'minScore' => 0.5,
            'filter' => [
                ['field' => 'tag', 'operator' => 'eq', 'value' => 'a'],
                ['field' => 'rank', 'operator' => 'gte', 'value' => 1],
            ],
        ]);
        $fetched = $p->fetch(['collection' => 'docs', 'ids' => ['r1']]);
        $p->delete(['collection' => 'docs', 'ids' => ['r1']]);
        $p->deleteCollection('docs');

        self::assertSame($ref['listed'], $listed);
        self::assertEquals($ref['queried'], $queried);
        self::assertEquals($ref['fetched'], $fetched);

        // Compare every outbound data/control request (excluding extra SDK describeIndex calls)
        self::assertIsArray($history);
        $actualOps = [];
        foreach ($history as $item) {
            $req = $item['request'];
            $raw = (string) $req->getBody();
            $actualOps[] = [
                'url' => (string) $req->getUri(),
                'method' => $req->getMethod(),
                'body' => $raw !== '' ? json_decode($raw, true, flags: JSON_THROW_ON_ERROR) : null,
                'apiKey' => $req->getHeaderLine('Api-Key'),
            ];
        }
        $refOps = array_values(array_filter(
            $ref['requests'],
            static fn (array $r): bool => ! ($r['method'] === 'GET' && str_contains($r['url'], '/indexes/mol-')),
        ));
        self::assertEquals($refOps, $actualOps);
    }

    public function test_ai_embeddings_local(): void
    {
        $ref = self::reference()['localEmb'];
        $batches = [];
        $p = new LocalEmbeddings(
            ['model' => 'custom/mini', 'pooling' => 'mean', 'normalize' => false, 'batchSize' => 2],
            static function (array $chunk, array $opts) use (&$batches): array {
                $batches[] = [
                    'chunk' => $chunk,
                    'model' => $opts['model'],
                    'pooling' => $opts['pooling'],
                    'normalize' => $opts['normalize'],
                ];
                $out = [];
                foreach ($chunk as $t) {
                    $out[] = [(float) strlen($t), $opts['normalize'] ? 1.0 : 0.0];
                }

                return $out;
            },
        );

        self::assertSame($ref['name'], $p->name);
        self::assertSame($ref['emptyEmbed'], $p->embed(['input' => []]));
        self::assertSame($ref['emptyDocs'], $p->embedDocuments([]));
        self::assertEquals($ref['embSingle'], $p->embed(['input' => 'hello']));
        self::assertEquals($ref['embBatch'], $p->embed(['input' => ['a', 'bb', 'ccc']]));
        self::assertEquals($ref['q'], $p->embedQuery('query'));
        self::assertEquals($ref['docs'], $p->embedDocuments(['d1', 'd22', 'd333']));
        $p->close();
        $afterClose = self::runCatch(static fn () => $p->embed(['input' => 'fail']));
        self::assertFalse($afterClose['ok']);
        self::assertSame($ref['afterClose']['message'], $afterClose['message']);
        self::assertSame($ref['batches'], $batches);
    }

    public function test_ai_embeddings_embeddinggemma(): void
    {
        $ref = self::reference()['embeddingGemma'];
        $wavBytes = base64_decode((string) $ref['wavB64'], true);
        self::assertIsString($wavBytes);

        $decodedWav = EmbeddingGemma::decodeWav($wavBytes);
        $resampled = EmbeddingGemma::resample($decodedWav, 16000);
        self::assertEquals($ref['helpers'], [
            'isTaskOk' => EmbeddingGemma::isEmbeddingTask('code-retrieval'),
            'isTaskBad' => EmbeddingGemma::isEmbeddingTask('unknown'),
            'prefixQuery' => EmbeddingGemma::applyTaskPrefix('hello', 'search', 'query'),
            'prefixDoc' => EmbeddingGemma::applyTaskPrefix('hello', 'search', 'document'),
            'prefixSym' => EmbeddingGemma::applyTaskPrefix('hello', 'clustering', 'document'),
            'prefixAlready' => EmbeddingGemma::applyTaskPrefix('task: custom | query: hi', 'search', 'query'),
            'truncated' => EmbeddingGemma::truncateEmbedding([3.0, 4.0, 5.0, 6.0], 2),
            'decodedWav' => ['sampleRate' => $decodedWav['sampleRate'], 'samples' => $decodedWav['samples']],
            'resampled' => $resampled,
        ]);

        foreach ([
            'videoModality' => ['modalities' => ['video']],
            'badModality' => ['modalities' => ['pdf']],
            'badTask' => ['task' => 'nope'],
            'badDtype' => ['dtype' => 'int2'],
            'badDevice' => ['device' => 'tpu'],
            'badDims' => ['dimensions' => 100],
        ] as $key => $cfg) {
            $res = self::runCatch(static fn () => new EmbeddingGemma($cfg));
            self::assertFalse($res['ok']);
            self::assertSame($ref['ctorErrors'][$key]['message'], $res['message']);
        }

        $textCalls = [];
        $processorCalls = [];
        $makeVec = static function (string $t): array {
            $v = [];
            $len = max(1, strlen($t));
            for ($i = 0; $i < 768; $i++) {
                $code = $t !== '' ? ord($t[$i % $len]) : 0;
                $v[] = (float) ((($code + $i) % 17) + 1);
            }

            return $v;
        };
        $textEmbedder = static function (array $batch) use (&$textCalls, $makeVec): array {
            $textCalls[] = $batch;

            return array_values(array_map($makeVec, $batch));
        };
        $multiEmbedder = static function (array $inp) use (&$processorCalls, $makeVec): array {
            $processorCalls[] = [
                'texts' => $inp['text'] !== null ? [$inp['text']] : null,
                'hasImage' => $inp['image'] !== null,
                'audioLen' => is_array($inp['audio']) ? count($inp['audio']) : null,
            ];
            $label = ((string) ($inp['text'] ?? ''))
                .($inp['image'] !== null ? '|img' : '')
                .(is_array($inp['audio']) ? '|aud:'.count($inp['audio']) : '');

            return $makeVec($label);
        };

        $pText = new EmbeddingGemma(['dimensions' => 128, 'task' => 'search', 'batchSize' => 2], $textEmbedder);
        $pMulti = new EmbeddingGemma(['modalities' => ['text', 'image', 'audio'], 'dimensions' => 128], $textEmbedder, $multiEmbedder);

        self::assertSame($ref['name'], $pText->name);
        self::assertSame($ref['modalitiesText'], $pText->modalities);
        self::assertSame($ref['modalitiesMulti'], $pMulti->modalities);
        self::assertSame($ref['embedEmpty'], $pText->embed(['input' => []]));
        self::assertEqualsWithDelta($ref['embedTexts'], $pText->embed(['input' => ['alpha', 'beta', 'gamma'], 'inputType' => 'query', 'dimensions' => 256]), 1e-12);
        self::assertEqualsWithDelta($ref['embedQuery'], $pText->embedQuery('find me'), 1e-12);
        self::assertEqualsWithDelta($ref['embedDocs'], $pText->embedDocuments(['doc a', 'doc b']), 1e-12);

        self::assertSame($ref['contentErrors']['emptyInput']['message'], self::runCatch(static fn () => $pText->embedContent(['inputs' => [[]]]))['message']);
        self::assertSame($ref['contentErrors']['videoInput']['message'], self::runCatch(static fn () => $pText->embedContent(['inputs' => [['video' => 'x']]]))['message']);
        self::assertSame($ref['contentErrors']['unconfiguredImg']['message'], self::runCatch(static fn () => $pText->embedContent(['inputs' => [['image' => 'x']]]))['message']);
        self::assertSame($ref['contentErrors']['badAudioMime']['message'], self::runCatch(static fn () => $pMulti->embedContent(['inputs' => [['audio' => ['data' => $wavBytes, 'mimeType' => 'audio/mp3']]]]))['message']);

        $contentOk = $pMulti->embedContent([
            'inputs' => [
                ['text' => 'plain text only'],
                ['text' => 'caption', 'image' => ['data' => "\x01\x02\x03", 'mimeType' => 'image/png'], 'audio' => ['data' => $wavBytes, 'mimeType' => 'audio/wav']],
            ],
        ]);
        self::assertEqualsWithDelta($ref['contentOk'], $contentOk, 1e-12);
        self::assertSame($ref['textCalls'], $textCalls);
        self::assertSame($ref['processorCalls'], $processorCalls);
    }

    public function test_ai_translation_bergamot(): void
    {
        $ref = self::reference()['bergamot'];
        $found = BergamotTranslation::findProtected('Hello {{name}} & API!', ['{{name}}', 'API']);
        self::assertSame($ref['helpers'], [
            'langZhCn' => BergamotTranslation::toBergamotLanguage('zh-CN'),
            'langZhTw' => BergamotTranslation::toBergamotLanguage('zh_TW'),
            'langNo' => BergamotTranslation::toBergamotLanguage('no-NO'),
            'langFr' => BergamotTranslation::toBergamotLanguage('fr-CA'),
            'found' => $found,
            'maskedTok' => BergamotTranslation::maskTokens('Hello {{name}} & API!', ['{{name}}', 'API']),
            'intactYes' => BergamotTranslation::tokensIntact('Hallo ⟦0⟧ & ⟦ 1 ⟧!', 2),
            'intactNo' => BergamotTranslation::tokensIntact('Hallo ⟦0⟧!', 2),
            'unmaskedTok' => BergamotTranslation::unmaskTokens('Hallo ⟦0⟧ & ⟦ 1 ⟧!', $found),
            'maskedHtml' => BergamotTranslation::maskHtml('A < B & {{name}}', ['{{name}}'], false),
            'unmaskedHtml' => BergamotTranslation::unmaskHtml('A &lt; B &amp; <x id="0"></x>!', BergamotTranslation::findProtected('A < B & {{name}}!', ['{{name}}']), 'A < B & {{name}}!', false),
        ]);

        $engineCalls = [];
        $state = new \stdClass;
        $state->dropTokenOnce = false;
        $records = [
            ['fromLang' => 'en', 'toLang' => 'de', 'version' => '2.0', 'fileType' => 'model'],
            ['fromLang' => 'fr', 'toLang' => 'en', 'version' => '2.0', 'fileType' => 'model'],
        ];
        $p = new BergamotTranslation(
            ['records' => $records],
            static function (array $req) use (&$engineCalls, $state): array {
                $engineCalls[] = [
                    'pairs' => array_map(static fn (array $m): string => $m['fromLang'].'->'.$m['toLang'], $req['models']),
                    'texts' => $req['texts'],
                    'html' => $req['html'],
                ];
                if ($state->dropTokenOnce && ! $req['html']) {
                    $state->dropTokenOnce = false;

                    return array_map(static fn (string $t): string => (string) preg_replace('/⟦\d+⟧/u', 'DROPPED', $t), $req['texts']);
                }

                return array_map(static fn (string $t): string => '[tr:'.($req['html'] ? 'html' : 'txt').'] '.$t, $req['texts']);
            },
        );

        self::assertSame($ref['name'], $p->name);
        self::assertSame($ref['sameLang'], $p->translate(['text' => 'same', 'sourceLang' => 'en', 'targetLang' => 'en']));
        self::assertSame($ref['directProtected'], $p->translate(['text' => 'Hello {{user}}!', 'sourceLang' => 'en', 'targetLang' => 'de', 'protect' => ['{{user}}']]));
        $state->dropTokenOnce = true;
        self::assertSame($ref['htmlFallback'], $p->translate(['text' => 'Hi {{user}} & friends', 'sourceLang' => 'en', 'targetLang' => 'de', 'protect' => ['{{user}}']]));
        self::assertSame($ref['pivotRoute'], $p->translate(['text' => ['Bonjour'], 'sourceLang' => 'fr', 'targetLang' => 'de']));
        self::assertSame($ref['markupMode'], $p->translate(['text' => '<b>Hello</b> {{x}}', 'sourceLang' => 'en', 'targetLang' => 'de', 'tagHandling' => 'html', 'protect' => ['{{x}}']]));

        $missing = self::runCatch(static fn () => $p->translate(['text' => 'hola', 'sourceLang' => 'es', 'targetLang' => 'de']));
        self::assertFalse($missing['ok']);
        self::assertSame($ref['missingPair']['message'], $missing['message']);

        self::assertSame($ref['srcLangs'], array_column($p->getSupportedLanguages('source'), 'language'));
        self::assertSame($ref['tgtLangs'], array_column($p->getSupportedLanguages('target'), 'language'));
        $usage = $p->getUsage();
        self::assertSame($ref['usage'], ['characterCount' => $usage['characterCount'], 'infinite' => $usage['characterLimit'] === INF]);
        self::assertSame($ref['engineCalls'], $engineCalls);
    }

    public function test_ai_translation_madlad(): void
    {
        $ref = self::reference()['madlad'];
        self::assertSame($ref['helpers'], [
            'langZhTw' => MadladTranslation::toMadladLanguage('zh-TW', ['en', 'fr', 'zh', 'zh_Hant']),
            'langNb' => MadladTranslation::toMadladLanguage('nb-NO', ['en', 'no']),
            'langExact' => MadladTranslation::toMadladLanguage('zh_Hant', ['zh_Hant']),
            'split' => MadladTranslation::splitProtected('Hi {{name}} from ACME!', ['{{name}}', 'ACME']),
        ]);

        $fail503Once = true;
        $handler = static function (RequestInterface $req) use (&$fail503Once): Response {
            $url = (string) $req->getUri();
            $raw = (string) $req->getBody();
            $body = $raw !== '' ? json_decode($raw, true, flags: JSON_THROW_ON_ERROR) : null;
            if (str_ends_with($url, '/languages')) {
                if ($fail503Once) {
                    $fail503Once = false;

                    return new Response(503, ['content-type' => 'application/json'], json_encode(['error' => 'starting up'], JSON_THROW_ON_ERROR));
                }

                return new Response(200, ['content-type' => 'application/json'], json_encode(['languages' => ['en', 'fr', 'de', 'zh_Hant']], JSON_THROW_ON_ERROR));
            }
            if (str_ends_with($url, '/translate')) {
                if (($body['texts'][0] ?? '') === 'TRIGGER_400') {
                    return new Response(400, ['content-type' => 'application/json'], json_encode(['error' => 'bad input'], JSON_THROW_ON_ERROR));
                }
                $translations = array_map(static function (string $t): string {
                    if (str_contains($t, 'ESCALATE') && (str_contains($t, '[0]') || str_contains($t, '<x0/>') || str_contains($t, '⟦0⟧'))) {
                        return 'BROKEN_MARKER';
                    }

                    return "FR({$t})";
                }, $body['texts']);

                return new Response(200, ['content-type' => 'application/json'], json_encode(['translations' => $translations], JSON_THROW_ON_ERROR));
            }

            return new Response(404, [], 'not found');
        };

        $history = [];
        $delays = [];
        $stack = HandlerStack::create(new MockHandler(array_fill(0, 12, $handler)));
        $stack->push(Middleware::history($history));
        $p = new MadladTranslation([
            'baseUrl' => 'https://madlad.invalid/',
            'apiKey' => 'ml-key',
            'batchSize' => 2,
            'beamSize' => 4,
            'maxLength' => 512,
            'sleepMs' => static function (int $ms) use (&$delays): void {
                $delays[] = $ms;
            },
        ], new Client(['handler' => $stack]));

        self::assertSame($ref['name'], $p->name);
        self::assertSame($ref['langs'], array_column($p->getSupportedLanguages(), 'language'));
        self::assertSame($ref['tr'], $p->translate([
            'text' => ['Hello {{user}}!', 'ESCALATE {{tok}} end'],
            'sourceLang' => 'en',
            'targetLang' => 'fr',
            'protect' => ['{{user}}', '{{tok}}'],
        ]));
        $badLang = self::runCatch(static fn () => $p->translate(['text' => 'hi', 'targetLang' => 'xx']));
        self::assertFalse($badLang['ok']);
        self::assertSame($ref['badLang']['message'], $badLang['message']);

        $err400 = self::runCatch(static fn () => $p->translate(['text' => 'TRIGGER_400', 'targetLang' => 'fr']));
        self::assertFalse($err400['ok']);
        self::assertSame($ref['err400']['message'], $err400['message']);
        self::assertSame($ref['err400']['status'], $err400['status']);

        $usage = $p->getUsage();
        self::assertSame($ref['usage'], ['characterCount' => $usage['characterCount'], 'infinite' => $usage['characterLimit'] === INF]);
        self::assertSame($ref['delays'], $delays);

        self::assertIsArray($history);
        self::assertCount(count($ref['requests']), $history);
        foreach ($ref['requests'] as $i => $wanted) {
            $req = $history[$i]['request'];
            self::assertSame($wanted['url'], (string) $req->getUri());
            self::assertSame($wanted['method'], $req->getMethod());
            $raw = (string) $req->getBody();
            self::assertSame($wanted['body'], $raw !== '' ? json_decode($raw, true, flags: JSON_THROW_ON_ERROR) : null);
            foreach ($wanted['headers'] as $name => $val) {
                self::assertSame($val, $req->getHeaderLine((string) $name));
            }
        }
    }
}
