<?php

declare(strict_types=1);

namespace Molecule\Tests;

use GuzzleHttp\Client;
use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\HandlerStack;
use GuzzleHttp\Middleware;
use GuzzleHttp\Psr7\Response;
use Molecule\Bonds;
use Molecule\Contracts\LogWriter;
use Molecule\Providers\BullMQCron;
use Molecule\Providers\Elasticsearch;
use Molecule\Providers\NodeCron;
use Molecule\Realtime\SocketIoProvider;
use Molecule\Realtime\YjsProvider;
use PHPUnit\Framework\TestCase;
use Psr\Http\Message\RequestInterface;
use RangeException;
use RuntimeException;
use Symfony\Component\Process\Process;

final class CronRealtimeSearchProvidersTest extends TestCase
{
    /** @return array<string,mixed> */
    private function reference(string $kind): array
    {
        $node = new Process(['node', __DIR__.'/published/cron-realtime-search-providers.mjs', $kind]);

        return json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
    }

    private function silentBonds(): Bonds
    {
        $bonds = new Bonds;
        $bonds->bond('logger', new class implements LogWriter
        {
            public function trace(mixed ...$args): void {}

            public function debug(mixed ...$args): void {}

            public function info(mixed ...$args): void {}

            public function warn(mixed ...$args): void {}

            public function error(mixed ...$args): void {}
        });

        return $bonds;
    }

    public function test_cron_bullmq(): void
    {
        $ref = $this->reference('cron-bullmq');

        $badUrlErr = '';
        try {
            new BullMQCron(['connection' => ['url' => 'http://user:secret@bad-host/0']], $this->silentBonds());
        } catch (RuntimeException $e) {
            $badUrlErr = $e->getMessage();
        }
        self::assertSame($ref['badUrlErr'], $badUrlErr);
        self::assertStringNotContainsString('secret', $badUrlErr);

        $store = BullMQCron::memoryStore();
        $cron = new BullMQCron([
            'connection' => ['url' => 'rediss://alice:p%40ss@redis.internal:6380/2'],
            'queueName' => 'php-cron-ref',
            'timezone' => 'UTC',
            'store' => $store,
        ], $this->silentBonds());

        $conn = $cron->connectionOptions();
        self::assertSame($ref['capturedConnection'], [
            'host' => $conn['host'],
            'port' => $conn['port'],
            'username' => $conn['username'],
            'password' => $conn['password'],
            'db' => $conn['db'],
            'hasTls' => $conn['tls'] !== null,
        ]);

        $ran = 0;
        try {
            $id = $cron->schedule('nightly-sync', '0 3 * * *', static function () use (&$ran): void {
                $ran++;
            }, ['runOnInit' => true]);

            $stripTimes = static fn (array $jobs): array => array_map(static fn (array $j): array => [
                'id' => $j['id'],
                'name' => $j['name'],
                'cron' => $j['cron'],
                'status' => $j['status'],
                'runCount' => $j['runCount'],
                'hasLastRun' => array_key_exists('lastRun', $j),
                'hasNextRun' => array_key_exists('nextRun', $j),
            ], $jobs);

            $list1 = $stripTimes($cron->list());
            $cron->pause($id);
            $pausedKeys = [$cron->pauseKey($id)];
            $listPaused = $stripTimes($cron->list());
            $cron->tick($id);
            $cron->resume($id);
            $listResumed = $stripTimes($cron->list());
            $cron->tick($id);
            $cron->runNow($id);
            $listAfterRun = $stripTimes($cron->list());

            $failId = $cron->schedule('failing-job', '0 4 * * *', static function (): void {
                throw new RuntimeException('private db password');
            });
            $tickFailErr = '';
            try {
                $cron->tick($failId);
            } catch (RuntimeException $e) {
                $tickFailErr = $e->getMessage();
            }
            $cron->cancel($failId);

            $cron->cancel($id);
            $listAfterCancel = $cron->list();

            $missingCancelErr = '';
            try {
                $cron->cancel('does-not-exist');
            } catch (RuntimeException $e) {
                $missingCancelErr = $e->getMessage();
            }
            $missingPauseErr = '';
            try {
                $cron->pause('does-not-exist');
            } catch (RuntimeException $e) {
                $missingPauseErr = $e->getMessage();
            }
            $missingRunErr = '';
            try {
                $cron->runNow('does-not-exist');
            } catch (RuntimeException $e) {
                $missingRunErr = $e->getMessage();
            }

            self::assertSame($ref['id'], $id);
            self::assertSame($ref['ran'], $ran);
            self::assertSame($ref['pausedKeys'], $pausedKeys);
            self::assertSame($ref['list1'], $list1);
            self::assertSame($ref['listPaused'], $listPaused);
            self::assertSame($ref['listResumed'], $listResumed);
            self::assertSame($ref['listAfterRun'], $listAfterRun);
            self::assertSame($ref['tickFailErr'], $tickFailErr);
            self::assertSame($ref['listAfterCancel'], $listAfterCancel);
            self::assertSame($ref['missingCancelErr'], $missingCancelErr);
            self::assertSame($ref['missingPauseErr'], $missingPauseErr);
            self::assertSame($ref['missingRunErr'], $missingRunErr);
        } finally {
            $cron->close();
        }
    }

    public function test_cron_node_cron(): void
    {
        $ref = $this->reference('cron-node-cron');
        $cron = new NodeCron(['timezone' => 'UTC'], $this->silentBonds());

        $invalidErr = '';
        try {
            $cron->schedule('bad-job', 'not a cron', static function (): void {});
        } catch (RuntimeException $e) {
            $invalidErr = $e->getMessage();
        }

        $ran = 0;
        $id = $cron->schedule('sync-job', '0 3 * * *', static function () use (&$ran): void {
            $ran++;
        }, ['runOnInit' => true, 'maxRuns' => 2]);

        $stripJob = static fn (array $jobs): array => array_map(static fn (array $j): array => [
            'name' => $j['name'],
            'cron' => $j['cron'],
            'status' => $j['status'],
            'runCount' => $j['runCount'],
            'hasLastRun' => array_key_exists('lastRun', $j),
            'hasNextRun' => array_key_exists('nextRun', $j),
        ], $jobs);

        $list1 = $stripJob($cron->list());
        $cron->pause($id);
        $listPaused = $stripJob($cron->list());
        $cron->resume($id);
        $listResumed = $stripJob($cron->list());
        $cron->runNow($id);
        $listCompleted = $stripJob($cron->list());

        $limitErr = '';
        try {
            $cron->runNow($id);
        } catch (RuntimeException $e) {
            $limitErr = str_replace($id, '<ID>', $e->getMessage());
        }

        $cron->resume($id);
        $listStillCompleted = $stripJob($cron->list());

        $cron->cancel($id);
        $missingErr = '';
        try {
            $cron->cancel('missing-id');
        } catch (RuntimeException $e) {
            $missingErr = $e->getMessage();
        }

        $cron->schedule('six-field', '*/10 * * * * *', static function (): void {});
        $list6 = $cron->list();
        $cron->close();
        $listAfterClose = $cron->list();

        self::assertSame($ref['invalidErr'], $invalidErr);
        self::assertSame($ref['ran'], $ran);
        self::assertSame($ref['list1'], $list1);
        self::assertSame($ref['listPaused'], $listPaused);
        self::assertSame($ref['listResumed'], $listResumed);
        self::assertSame($ref['listCompleted'], $listCompleted);
        self::assertSame($ref['limitErr'], $limitErr);
        self::assertSame($ref['listStillCompleted'], $listStillCompleted);
        self::assertSame($ref['missingErr'], $missingErr);
        self::assertSame($ref['list6Count'], count($list6));
        self::assertSame($ref['list6Name'], $list6[0]['name']);
        self::assertSame($ref['listAfterClose'], $listAfterClose);
    }

    public function test_realtime_socketio(): void
    {
        $ref = $this->reference('realtime-socketio');
        $provider = new SocketIoProvider(['deferAttach' => true, 'namespace' => '/'], $this->silentBonds());

        $r1 = $provider->createRoom('lobby', ['metadata' => ['topic' => 'general'], 'maxClients' => 2]);
        $r2 = $provider->createRoom('persist', ['persistent' => true]);
        $provider->joinRoom($r1['id'], 'u1');
        $provider->joinRoom($r1['id'], 'u1');
        $provider->joinRoom($r1['id'], 'u2');

        $fullErr = '';
        try {
            $provider->joinRoom($r1['id'], 'u3');
        } catch (RuntimeException $e) {
            $fullErr = $e->getMessage();
        }
        $roomsBefore = $provider->getRooms();
        $presenceBefore = array_map(static fn (array $p): string => $p['clientId'], $provider->getPresence($r1['id']));

        $provider->broadcast('unknown-room', 'ping', ['ok' => true]);

        $sendMissingErr = '';
        try {
            $provider->sendTo('ghost', 'hi', []);
        } catch (RuntimeException $e) {
            $sendMissingErr = $e->getMessage();
        }

        $provider->leaveRoom($r1['id'], 'u1');
        $provider->leaveRoom($r1['id'], 'u2');
        $provider->joinRoom($r2['id'], 'u1');
        $provider->leaveRoom($r2['id'], 'u1');
        $roomsAfterLeave = $provider->getRooms();

        $missingPresenceErr = '';
        try {
            $provider->getPresence($r1['id']);
        } catch (RuntimeException $e) {
            $missingPresenceErr = $e->getMessage();
        }

        $receivedMessages = [];
        $provider->onJoinRequest(static function (array $req): bool {
            if ($req['room'] === 'crash') {
                throw new RuntimeException('boom');
            }

            return $req['room'] === 'allowed';
        });
        $provider->onMessage(static function (string $room, string $clientId, string $event, mixed $data) use (&$receivedMessages): void {
            $receivedMessages[] = ['room' => $room, 'event' => $event, 'data' => $data];
        });

        $emitted = [];
        $provider->connectClient('sock-1', static function (string $event, mixed $data) use (&$emitted): void {
            $emitted[] = [$event, $data];
        });

        $collect = static function (callable $fn) use (&$emitted): array {
            $emitted = [];
            $fn();

            return array_map(static function (array $pair): array {
                if ($pair[0] === 'molecule:presence' && is_array($pair[1])) {
                    return [$pair[0], ['room' => $pair[1]['room'], 'count' => count($pair[1]['presence'])]];
                }

                return $pair;
            }, $emitted);
        };

        $invalidJoin = $collect(static fn () => $provider->handleClientEvent('sock-1', 'molecule:join', ['room' => '']));
        $deniedJoin = $collect(static fn () => $provider->handleClientEvent('sock-1', 'molecule:join', ['room' => 'secret']));
        $errorJoin = $collect(static fn () => $provider->handleClientEvent('sock-1', 'molecule:join', ['room' => 'crash']));
        $okJoin = $collect(static fn () => $provider->handleClientEvent('sock-1', 'molecule:join', ['room' => 'allowed']));
        $provider->handleClientEvent('sock-1', 'molecule:room-send', ['room' => 'allowed', 'event' => 'chat', 'data' => ['text' => 'hi']]);
        $leftRes = $collect(static fn () => $provider->handleClientEvent('sock-1', 'molecule:leave', ['room' => 'allowed']));
        $provider->close();

        self::assertSame($ref['r1'], $r1);
        self::assertSame($ref['r2'], $r2);
        self::assertSame($ref['fullErr'], $fullErr);
        self::assertSame($ref['roomsBefore'], $roomsBefore);
        self::assertSame($ref['presenceBefore'], $presenceBefore);
        self::assertSame($ref['sendMissingErr'], $sendMissingErr);
        self::assertSame($ref['roomsAfterLeave'], $roomsAfterLeave);
        self::assertSame($ref['missingPresenceErr'], $missingPresenceErr);
        self::assertSame($ref['invalidJoin'], $invalidJoin);
        self::assertSame($ref['deniedJoin'], $deniedJoin);
        self::assertSame($ref['errorJoin'], $errorJoin);
        self::assertSame($ref['okJoin'], $okJoin);
        self::assertSame($ref['receivedMessages'], $receivedMessages);
        self::assertSame($ref['leftRes'], $leftRes);
    }

    public function test_realtime_yjs(): void
    {
        $ref = $this->reference('realtime-yjs');

        $hashChecks = array_map(
            static fn (string $s): array => [$s, YjsProvider::clientIdToAwarenessId($s)],
            ['alice', 'bob-123', 'user:café', ''],
        );
        self::assertSame($ref['hashChecks'], $hashChecks);

        $updateA = base64_decode((string) $ref['updateAB64'], true);
        $updateB = base64_decode((string) $ref['updateBB64'], true);
        $awUpdate = base64_decode((string) $ref['awUpdateB64'], true);
        self::assertIsString($updateA);
        self::assertIsString($updateB);
        self::assertIsString($awUpdate);

        $delivered = [];
        $provider = new YjsProvider([
            'transport' => [
                'send' => static function (array $msg) use (&$delivered): void {
                    $delivered[] = $msg;
                },
            ],
        ]);
        $appMessages = [];
        $connected = [];
        $disconnected = [];
        $provider->onConnection(static function (string $cid) use (&$connected): void {
            $connected[] = $cid;
        });
        $provider->onDisconnection(static function (string $cid, string $reason) use (&$disconnected): void {
            $disconnected[] = [$cid, $reason];
        });
        $provider->onMessage(static function (string $room, string $cid, string $event, mixed $data) use (&$appMessages): void {
            $appMessages[] = ['room' => $room, 'cid' => $cid, 'event' => $event, 'data' => $data];
        });

        $room = $provider->createRoom('doc-1', ['metadata' => ['kind' => 'notes'], 'maxClients' => 2]);
        $provider->joinRoom($room['id'], 'alice');
        $provider->applyInbound(['roomId' => $room['id'], 'clientId' => 'alice', 'event' => YjsProvider::YJS_UPDATE_EVENT, 'data' => $updateA]);
        $provider->applyInbound(['roomId' => $room['id'], 'clientId' => 'alice', 'event' => YjsProvider::YJS_AWARENESS_EVENT, 'data' => $awUpdate]);
        $provider->applyInbound(['roomId' => $room['id'], 'clientId' => 'alice', 'event' => 'chat', 'data' => ['text' => 'hey']]);

        $presenceAlice = array_map(static fn (array $p): array => [
            'clientId' => $p['clientId'],
            'awareness' => $p['metadata']['awareness'] ?? null,
        ], $provider->getPresence($room['id']));

        $provider->joinRoom($room['id'], 'bob');
        $provider->applyInbound(['roomId' => $room['id'], 'clientId' => 'bob', 'event' => YjsProvider::YJS_UPDATE_EVENT, 'data' => $updateB]);

        $badUpdateErr = '';
        try {
            $provider->broadcast($room['id'], YjsProvider::YJS_UPDATE_EVENT, ['not' => 'bytes']);
        } catch (RuntimeException $e) {
            $badUpdateErr = $e->getMessage();
        }

        $fullErr = '';
        try {
            $provider->joinRoom($room['id'], 'charlie');
        } catch (RuntimeException $e) {
            $fullErr = $e->getMessage();
        }

        $provider->sendTo('bob', 'ping', ['n' => 1]);
        $provider->leaveRoom($room['id'], 'alice');
        $presenceAfterLeave = array_map(static fn (array $p): array => [
            'clientId' => $p['clientId'],
            'awareness' => $p['metadata']['awareness'] ?? null,
        ], $provider->getPresence($room['id']));

        $provider->close();

        $deliveredEvents = array_map(static fn (array $m): array => [
            'roomId' => $m['roomId'],
            'clientId' => $m['clientId'] ?? null,
            'event' => $m['event'],
            'isBinary' => is_string($m['data']),
        ], $delivered);

        self::assertSame($ref['room'], $room);
        self::assertSame($ref['connected'], $connected);
        self::assertSame($ref['disconnected'], $disconnected);
        self::assertSame($ref['appMessages'], $appMessages);
        self::assertSame($ref['presenceAlice'], $presenceAlice);
        self::assertSame($ref['presenceAfterLeave'], $presenceAfterLeave);
        self::assertSame($ref['badUpdateErr'], $badUpdateErr);
        self::assertSame($ref['fullErr'], $fullErr);
        self::assertSame($ref['deliveredEvents'], $deliveredEvents);
        self::assertSame($ref['firstSnapshotB64'], base64_encode((string) $delivered[0]['data']));
        self::assertSame($ref['bobSnapshotEventCount'], count(array_filter($delivered, static fn (array $m): bool => ($m['clientId'] ?? null) === 'bob')));
    }

    public function test_search_elasticsearch(): void
    {
        $ref = $this->reference('search-elasticsearch');
        $recorded = [];
        $stack = HandlerStack::create(new MockHandler([
            new Response(200, ['Content-Type' => 'application/json'], '{"acknowledged":true,"index":"app-articles"}'),
            new Response(400, ['Content-Type' => 'application/json'], '{"error":{"type":"resource_already_exists_exception","reason":"already exists"}}'),
            new Response(201, ['Content-Type' => 'application/json'], '{"_id":"doc-1","result":"created"}'),
            new Response(200, ['Content-Type' => 'application/json'], json_encode([
                'errors' => true,
                'items' => [
                    ['index' => ['_id' => 'doc-2', 'status' => 201]],
                    ['index' => ['_id' => 'doc-3', 'status' => 400, 'error' => ['type' => 'mapper_parsing_exception', 'reason' => 'bad field']]],
                ],
            ], JSON_THROW_ON_ERROR)),
            new Response(200, ['Content-Type' => 'application/json'], json_encode([
                'hits' => [
                    'total' => ['value' => 2, 'relation' => 'eq'],
                    'hits' => [[
                        '_id' => 'doc-1', '_score' => 1.5,
                        '_source' => ['title' => 'Hello Molecule', 'category' => 'news'],
                        'highlight' => ['title' => ['<em>Hello</em> Molecule']],
                    ]],
                ],
                'aggregations' => [
                    'category' => ['buckets' => [['key' => 'news', 'doc_count' => 2]]],
                ],
            ], JSON_THROW_ON_ERROR)),
            new Response(200, ['Content-Type' => 'application/json'], json_encode([
                'hits' => [
                    'total' => 1,
                    'hits' => [['_id' => 'doc-2', '_score' => 1.0, '_source' => ['title' => 'Browse Item', 'category' => 'docs']]],
                ],
            ], JSON_THROW_ON_ERROR)),
            new Response(200, ['Content-Type' => 'application/json'], json_encode([
                'hits' => [
                    'hits' => [['_id' => 'doc-1', '_score' => 2.25, '_source' => ['count' => 5, 'title' => 'Hello Molecule']]],
                ],
            ], JSON_THROW_ON_ERROR)),
            new Response(200, ['Content-Type' => 'application/json'], '{"_id":"doc-1","found":true,"_source":{"title":"Hello Molecule","category":"news"}}'),
            new Response(404, ['Content-Type' => 'application/json'], '{"_id":"missing","found":false}'),
            new Response(200, ['Content-Type' => 'application/json'], '{"_id":"doc-1","result":"deleted"}'),
            new Response(200, ['Content-Type' => 'application/json'], '{"acknowledged":true}'),
            new Response(401, ['Content-Type' => 'application/json'], '{"error":"unauthorized"}'),
        ]));
        $stack->push(Middleware::tap(static function (RequestInterface $req) use (&$recorded): void {
            $uri = $req->getUri();
            $path = $uri->getPath().($uri->getQuery() !== '' ? '?'.$uri->getQuery() : '');
            $body = (string) $req->getBody();
            $recorded[] = [
                'method' => $req->getMethod(),
                'url' => $path,
                'authorization' => $req->getHeaderLine('Authorization') ?: null,
                'contentType' => $req->getHeaderLine('Content-Type') ?: null,
                'body' => $body !== '' ? $body : null,
            ];
        }));
        $client = new Client(['handler' => $stack]);

        $es = new Elasticsearch([
            'node' => 'http://es.local:9200',
            'apiKey' => 'es_secret_key',
            'indexPrefix' => 'app',
            'maxRetries' => 0,
        ], $client);

        $textFilterErr = '';
        try {
            $es->createIndex('articles', ['fields' => ['title' => 'text'], 'filterableFields' => ['title']]);
        } catch (RuntimeException $e) {
            $textFilterErr = $e->getMessage();
        }

        $es->createIndex('articles', [
            'fields' => ['title' => 'text', 'category' => 'keyword', 'views' => 'number', 'published' => 'boolean', 'createdAt' => 'date', 'loc' => 'geo'],
            'filterableFields' => ['category'],
        ]);
        $es->createIndex('articles');
        $es->index('articles', 'doc-1', ['title' => 'Hello Molecule', 'category' => 'news']);
        $bulkRes = $es->bulkIndex('articles', [
            ['id' => 'doc-2', 'document' => ['title' => 'Second']],
            ['id' => 'doc-3', 'document' => ['title' => 'Bad']],
        ]);
        $searchRes = $es->search('articles', [
            'text' => 'Hello',
            'filters' => ['category' => 'news'],
            'sort' => [['field' => 'views', 'direction' => 'desc']],
            'page' => 2,
            'perPage' => 5,
            'highlight' => true,
            'facets' => ['category'],
        ]);
        $browseRes = $es->search('articles', ['text' => '   ', 'highlight' => true]);
        $suggestRes = $es->suggest('articles', 'Hel', ['limit' => 3, 'fuzzy' => true, 'fields' => ['title']]);
        $docFound = $es->getDocument('articles', 'doc-1');
        $docMissing = $es->getDocument('articles', 'missing');
        $es->delete('articles', 'doc-1');
        $es->deleteIndex('articles');

        $authErr = '';
        try {
            $es->getDocument('articles', 'doc-1');
        } catch (RuntimeException $e) {
            $authErr = $e->getMessage();
        }

        $rangeErr = '';
        try {
            $es->search('articles', ['text' => 'hi', 'page' => 0]);
        } catch (RangeException $e) {
            $rangeErr = $e->getMessage();
        }

        unset($searchRes['processingTimeMs'], $browseRes['processingTimeMs']);

        self::assertSame($ref['textFilterErr'], $textFilterErr);
        self::assertSame($ref['bulkRes'], $bulkRes);
        self::assertEquals($ref['searchRes'], $searchRes);
        self::assertEquals($ref['browseRes'], $browseRes);
        self::assertEquals($ref['suggestRes'], $suggestRes);
        self::assertSame($ref['docFound'], $docFound);
        self::assertSame($ref['docMissing'], $docMissing);
        self::assertSame($ref['authErr'], $authErr);
        self::assertSame($ref['rangeErr'], $rangeErr);

        self::assertCount(count($ref['calls']), $recorded);
        foreach ($ref['calls'] as $i => $expectedCall) {
            self::assertSame($expectedCall['method'], $recorded[$i]['method']);
            self::assertSame($expectedCall['url'], $recorded[$i]['url']);
            self::assertSame($expectedCall['authorization'], $recorded[$i]['authorization']);
            if ($expectedCall['contentType'] === 'application/x-ndjson') {
                self::assertSame('application/x-ndjson', $recorded[$i]['contentType']);
                self::assertSame($expectedCall['body'], $recorded[$i]['body']);
            } elseif ($expectedCall['body'] !== null) {
                self::assertEquals(json_decode($expectedCall['body'], true), json_decode((string) $recorded[$i]['body'], true));
            }
        }
    }
}
