<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Molecule\Bonds;
use Molecule\Core\ResourceManager;
use Molecule\Core\ResourceSchema;
use PHPUnit\Framework\TestCase;
use RuntimeException;
use Symfony\Component\Process\Process;

final class ResourceContractTest extends TestCase
{
    public function test_resource_contract(): void
    {
        $process = new Process(['node', __DIR__.'/published/resource-contract.mjs']);
        $ref = json_decode($process->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);

        $bonds = new Bonds;
        $bonds->bond('logger', new class
        {
            public function trace(string $m, mixed ...$a): void {}

            public function debug(string $m, mixed ...$a): void {}

            public function info(string $m, mixed ...$a): void {}

            public function warn(string $m, mixed ...$a): void {}

            public function error(string $m, mixed ...$a): void {}
        });
        $resource = new ResourceManager($bonds);

        // 1. Schema helpers
        $noteSchema = ResourceSchema::basePropsSchema()->extend([
            'title' => ['type' => 'string', 'min' => 1],
        ]);
        $partialNote = ResourceSchema::makePartial($noteSchema);
        $pickedNote = ResourceSchema::pickKeys($noteSchema, ['title']);

        $pickedBadThrew = false;
        try {
            ResourceSchema::validate($pickedNote, ['title' => '']);
        } catch (RuntimeException) {
            $pickedBadThrew = true;
        }

        self::assertSame($ref['schema'], [
            'baseValid' => ResourceSchema::safeParseSchema(ResourceSchema::basePropsSchema(), [
                'id' => '550e8400-e29b-41d4-a716-446655440000',
                'createdAt' => '2026-01-01T00:00:00.000Z',
                'updatedAt' => '2026-01-01T00:00:00.000Z',
            ])['success'],
            'baseBadUuid' => ResourceSchema::safeParseSchema(ResourceSchema::basePropsSchema(), [
                'id' => 'not-a-uuid',
                'createdAt' => '2026-01-01T00:00:00.000Z',
                'updatedAt' => '2026-01-01T00:00:00.000Z',
            ])['success'],
            'partialEmpty' => ResourceSchema::safeParseSchema($partialNote, [])['success'],
            'pickedOk' => ResourceSchema::validate($pickedNote, ['title' => 'Hello']),
            'pickedBad' => $pickedBadThrew,
            'idParamOk' => ResourceSchema::safeParseSchema(ResourceSchema::idParamSchema(), ['id' => 'abc'])['success'],
            'idParamEmpty' => ResourceSchema::safeParseSchema(ResourceSchema::idParamSchema(), ['id' => ''])['success'],
            'responseOk' => ResourceSchema::safeParseSchema(ResourceSchema::responseSchema($pickedNote), [
                'statusCode' => 200,
                'body' => ['props' => ['title' => 'Hi']],
            ])['success'],
            'responseListOk' => ResourceSchema::safeParseSchema(ResourceSchema::responseSchema($pickedNote), [
                'statusCode' => 200,
                'body' => [['title' => 'A'], ['title' => 'B']],
            ])['success'],
            'resourceDescOk' => ResourceSchema::safeParseSchema(ResourceSchema::resourceSchema(), [
                'name' => 'Note',
                'tableName' => 'notes',
                'schema' => $pickedNote,
            ])['success'],
            'queryDefaults' => ResourceSchema::querySchema()->parse([]),
            'queryParsed' => ResourceSchema::querySchema()->parse([
                'limit' => '25',
                'orderBy' => 'createdAt',
                'orderDirection' => 'asc',
                'before' => ['updatedAt' => '2026-05-01T00:00:00.000Z'],
            ]),
        ]);

        // 2. CRUD factories
        $rows = [];
        $storeCalls = [];
        $failNext = null;
        $bonds->bond('datastore', new class($rows, $storeCalls, $failNext)
        {
            /**
             * @param  array<string,array<string,mixed>>  $rows
             * @param  list<mixed>  $calls
             */
            public function __construct(private array &$rows, private array &$calls, private mixed &$failNext) {}

            /** @param array<string,mixed> $data
             * @return array{data:array<string,mixed>|null,affected:int} */
            public function create(string $table, array $data): array
            {
                $keys = array_keys($data);
                sort($keys);
                $this->calls[] = ['create', $table, $keys];
                if ($this->failNext !== null) {
                    $e = $this->failNext;
                    $this->failNext = null;
                    if ($e === 'affected0') {
                        return ['data' => null, 'affected' => 0];
                    }
                    throw $e;
                }
                $this->rows[$data['id']] = $data;

                return ['data' => $data, 'affected' => 1];
            }

            /** @return array<string,mixed>|null */
            public function findById(string $table, string $id): ?array
            {
                $this->calls[] = ['findById', $table, $id];
                if ($this->failNext !== null) {
                    $e = $this->failNext;
                    $this->failNext = null;
                    throw $e;
                }

                return $this->rows[$id] ?? null;
            }

            /** @param array<string,mixed> $data
             * @return array{data:array<string,mixed>|null,affected:int} */
            public function updateById(string $table, string $id, array $data): array
            {
                $keys = array_keys($data);
                sort($keys);
                $this->calls[] = ['updateById', $table, $id, $keys];
                if ($this->failNext !== null) {
                    $e = $this->failNext;
                    $this->failNext = null;
                    if ($e === 'affected0') {
                        return ['data' => null, 'affected' => 0];
                    }
                    throw $e;
                }
                if (! isset($this->rows[$id])) {
                    return ['data' => null, 'affected' => 0];
                }
                $merged = array_merge($this->rows[$id], $data);
                $this->rows[$id] = $merged;

                return ['data' => $merged, 'affected' => 1];
            }

            /** @return array{data:null,affected:int} */
            public function deleteById(string $table, string $id): array
            {
                $this->calls[] = ['deleteById', $table, $id];
                if ($this->failNext !== null) {
                    $e = $this->failNext;
                    $this->failNext = null;
                    throw $e;
                }
                $existed = isset($this->rows[$id]);
                unset($this->rows[$id]);

                return ['data' => null, 'affected' => $existed ? 1 : 0];
            }

            /** @param array<string,mixed> $opts
             * @return list<array<string,mixed>> */
            public function findMany(string $table, array $opts = []): array
            {
                $this->calls[] = ['findMany', $table, $opts];
                if ($this->failNext !== null) {
                    $e = $this->failNext;
                    $this->failNext = null;
                    throw $e;
                }

                return array_values($this->rows);
            }
        });

        $noteDesc = [
            'name' => 'Note',
            'tableName' => 'notes',
            'schema' => ResourceSchema::object(['title' => ['type' => 'string', 'min' => 1]]),
        ];
        $createNote = $resource->create($noteDesc);
        $readNote = $resource->read($noteDesc);
        $updateNote = $resource->update($noteDesc);
        $delNote = $resource->del($noteDesc);
        $queryNote = $resource->query($noteDesc);

        $fixedId = '550e8400-e29b-41d4-a716-446655440000';
        $created = $createNote([
            'id' => $fixedId,
            'props' => ['title' => 'First', 'createdAt' => '2020-01-01T00:00:00.000Z'],
        ]);
        $createInvalid = $createNote(['props' => ['title' => '']]);
        $failNext = new class('dup') extends RuntimeException
        {
            public int $statusCode = 409;
        };
        $createConflict = $createNote(['props' => ['title' => 'Dup']]);

        $readHit = $readNote(['id' => $fixedId]);
        $readPassthrough = $readNote(['id' => $fixedId, 'props' => ['id' => $fixedId, 'title' => 'Cached', 'createdAt' => 'c', 'updatedAt' => 'u']]);
        $readMiss = $readNote(['id' => 'missing-id']);

        $updated = $updateNote(['id' => $fixedId, 'props' => ['title' => 'Edited']]);
        $failNext = new class('lock') extends RuntimeException
        {
            public int $statusCode = 409;
        };
        $updateConflict = $updateNote(['id' => $fixedId, 'props' => ['title' => 'Edited2']]);

        $queried = $queryNote([
            'query' => [
                'limit' => '10',
                'orderBy' => 'createdAt',
                'orderDirection' => 'asc',
                'before' => ['updatedAt' => '2030-01-01T00:00:00.000Z'],
                'after' => ['createdAt' => '2020-01-01T00:00:00.000Z'],
            ],
        ]);
        $queryInvalid = $queryNote(['query' => ['limit' => '0']]);

        $deleted = $delNote(['id' => $fixedId]);
        $deleteMiss = $delNote(['id' => $fixedId]);
        $failNext = new class('denied') extends RuntimeException
        {
            public int $statusCode = 403;
        };
        $deleteErr = $delNote(['id' => $fixedId]);

        self::assertSame($ref['crud'], [
            'createStatus' => $created['statusCode'],
            'createId' => $created['body']['props']['id'],
            'createTitle' => $created['body']['props']['title'],
            'createServerOverrodeTs' => $created['body']['props']['createdAt'] !== '2020-01-01T00:00:00.000Z',
            'createInvalidStatus' => $createInvalid['statusCode'],
            'createInvalidKey' => $createInvalid['body']['errorKey'],
            'createConflict' => $createConflict,
            'readHitStatus' => $readHit['statusCode'],
            'readHitTitle' => $readHit['body']['props']['title'],
            'readPassthrough' => $readPassthrough,
            'readMiss' => $readMiss,
            'updateStatus' => $updated['statusCode'],
            'updateTitle' => $updated['body']['props']['title'],
            'updateConflict' => $updateConflict,
            'queryStatus' => $queried['statusCode'],
            'queryCount' => count($queried['body']),
            'queryInvalidStatus' => $queryInvalid['statusCode'],
            'queryInvalidKey' => $queryInvalid['body']['errorKey'],
            'deleted' => $deleted,
            'deleteMiss' => $deleteMiss,
            'deleteErr' => $deleteErr,
            'storeCalls' => $storeCalls,
        ]);

        // 3. Wire adapters & createRequestHandler
        $makeRes = static function (array $locals = []): array {
            $rec = new \stdClass;
            $rec->status = null;
            $rec->headers = [];
            $rec->body = null;
            $rec->nextArgs = [];
            $res = new class($locals, $rec)
            {
                /** @param array<string,mixed> $locals */
                public function __construct(public array $locals, private readonly \stdClass $rec) {}

                /** @param array<string,string> $h */
                public function set(array $h): void
                {
                    $this->rec->headers = array_merge($this->rec->headers, $h);
                }

                public function setHeader(string $k, string $v): void
                {
                    $this->rec->headers[$k] = $v;
                }

                public function status(int $c): self
                {
                    $this->rec->status = $c;

                    return $this;
                }

                public function send(mixed $b): void
                {
                    $this->rec->body = $b;
                }

                public function json(mixed $b): void
                {
                    $this->rec->body = $b;
                }
            };
            $next = static function (mixed ...$args) use ($rec): void {
                $rec->nextArgs[] = $args;
            };

            return ['res' => $res, 'next' => $next, 'rec' => $rec];
        };

        $toArr = static fn (\stdClass $rec): array => [
            'status' => $rec->status,
            'headers' => $rec->headers,
            'body' => $rec->body,
            'nextArgs' => $rec->nextArgs,
        ];

        $r1 = $makeRes(['session' => ['userId' => 'u1']]);
        $req1 = new \stdClass;
        $req1->body = ['account' => ['email' => 'a@b.test']];
        $req1->params = [];
        $req1->query = [];
        $req1->headers = [];
        $resource->createRequestHandler(
            static function (object $request): array {
                /** @var \stdClass $request */
                return ['statusCode' => 201, 'headers' => ['Location' => '/u1'], 'body' => ['email' => $request->body['email']]];
            },
            [
                'mapRequest' => static function (object $r): array {
                    /** @var \stdClass $r */
                    return ['body' => $r->body['account']];
                },
                'mapResponse' => static function (array $resp, object $request): array {
                    /** @var \stdClass $request */
                    return array_merge($resp, [
                        'body' => ['wrapped' => $resp['body'], 'fromAdapted' => $request->body['email']],
                    ]);
                },
            ],
        )($req1, $r1['res'], $r1['next']);

        $r2 = $makeRes();
        $handlerCalled = false;
        $resource->createRequestHandler(
            static function () use (&$handlerCalled): array {
                $handlerCalled = true;

                return ['statusCode' => 201, 'body' => 'nope'];
            },
            [
                'mapRequest' => static fn (): array => ['response' => ['statusCode' => 422, 'headers' => ['X-Early' => '1'], 'body' => ['reason' => 'early']]],
                'mapResponse' => static fn (array $resp): array => array_merge($resp, ['body' => ['mapped' => $resp['body']]]),
            ],
        )((object) ['body' => [], 'params' => [], 'query' => [], 'headers' => []], $r2['res'], $r2['next']);

        $r3 = $makeRes();
        $resource->createRequestHandler(static fn (): ?array => null)(
            (object) ['body' => [], 'params' => [], 'query' => [], 'headers' => []],
            $r3['res'],
            $r3['next'],
        );

        $r4 = $makeRes();
        $resource->createRequestHandler(static function (): never {
            throw new RuntimeException('explode');
        })((object) ['body' => [], 'params' => [], 'query' => [], 'headers' => []], $r4['res'], $r4['next']);

        $origBody = get_object_vars($req1)['body'];
        self::assertSame($ref['adapters'], [
            'adapted' => $toArr($r1['rec']),
            'origUnmutated' => is_array($origBody) && ($origBody['account']['email'] ?? null) === 'a@b.test',
            'early' => $toArr($r2['rec']),
            'earlySkippedHandler' => ! $handlerCalled,
            'fallthrough' => $toArr($r3['rec']),
            'caught' => $toArr($r4['rec']),
        ]);

        // 4. respondError + route helpers
        $re1 = $makeRes();
        $resource->respondError(
            $re1['res'],
            new class('Stripe missing') extends RuntimeException
            {
                public int $statusCode = 503;

                public string $errorKey = 'config.notConfigured';
            },
            ['status' => 500, 'message' => 'Fallback', 'errorKey' => 'err.internal'],
        );
        $re2 = $makeRes();
        $resource->respondError(
            $re2['res'],
            new class('AWS 403') extends RuntimeException
            {
                public int $statusCode = 403;
            },
            ['status' => 500, 'message' => 'Fallback', 'errorKey' => 'err.internal'],
        );

        $rhUnauth = $makeRes();
        $reqUserNone = $resource->requireUser($rhUnauth['res']);
        $rhAuthMw = $makeRes();
        $resource->authenticateResourceRoute()((object) [], $rhAuthMw['res'], $rhAuthMw['next']);
        $rhVal = $makeRes();
        ResourceManager::sendValidationError($rhVal['res'], 'item.error.validationFailed', [
            ['path' => ['a', 'b'], 'message' => 'bad'],
        ]);
        $rhNotFound = $makeRes();
        $resource->sendNotFound($rhNotFound['res']);
        $rhForbidden = $makeRes();
        $resource->sendForbidden($rhForbidden['res']);
        $rhServer = $makeRes();
        $resource->sendServerError($rhServer['res'], 'item.error.failed', 'Failed.', new RuntimeException('db'));

        self::assertSame($ref['helpers'], [
            'taggedErr' => $toArr($re1['rec']),
            'untaggedErr' => $toArr($re2['rec']),
            'getUserIdPresent' => ResourceManager::getUserId((object) ['locals' => ['session' => ['userId' => 'u9']]]),
            'getUserIdAbsent' => ResourceManager::getUserId((object) ['locals' => []]),
            'requireUserNone' => $reqUserNone,
            'requireUserResp' => $toArr($rhUnauth['rec']),
            'authMwResp' => $toArr($rhAuthMw['rec']),
            'paramStr' => ResourceManager::getParamId(['params' => ['id' => 'p1']]),
            'paramArr' => ResourceManager::getParamId(['params' => ['id' => ['p2', 'p3']]]),
            'queryString' => [ResourceManager::queryString('  hi  '), ResourceManager::queryString('   '), ResourceManager::queryString(42)],
            'queryLimit' => [ResourceManager::queryLimit('50'), ResourceManager::queryLimit('999'), ResourceManager::queryLimit('0'), ResourceManager::queryLimit('abc')],
            'queryOffset' => [ResourceManager::queryOffset('10'), ResourceManager::queryOffset('-5'), ResourceManager::queryOffset('abc')],
            'validationResp' => $toArr($rhVal['rec']),
            'notFoundResp' => $toArr($rhNotFound['rec']),
            'forbiddenResp' => $toArr($rhForbidden['rec']),
            'serverErrResp' => $toArr($rhServer['rec']),
        ]);

        // 5. rateLimitResourceRoute
        $bonds->unbond('rate-limit');
        $rlNoProv = $makeRes();
        $rlMw = $resource->rateLimitResourceRoute('items:create', static fn (object $res): ?string => ResourceManager::getUserId($res), [
            'windowMs' => 60000,
            'max' => 1,
            'cost' => 1,
        ]);
        $rlMw((object) ['ip' => '1.2.3.4'], $rlNoProv['res'], $rlNoProv['next']);

        $consumeCalls = [];
        $remaining = 1;
        $bonds->bond('rate-limit', new class($consumeCalls, $remaining)
        {
            /** @param list<array<string,mixed>> $calls */
            public function __construct(private array &$calls, private int &$remaining) {}

            /** @param array<string,mixed>|null $opts
             * @return array<string,mixed> */
            public function consume(string $key, int|float $cost = 1, ?array $opts = null): array
            {
                $this->calls[] = ['key' => $key, 'cost' => $cost, 'opts' => $opts];
                if ($this->remaining > 0) {
                    $this->remaining--;

                    return ['allowed' => true, 'total' => 1, 'remaining' => 0, 'resetAt' => 1700000000500];
                }

                return ['allowed' => false, 'total' => 1, 'remaining' => 0, 'resetAt' => 1700000000500, 'retryAfter' => 12];
            }
        });
        $rlAllow = $makeRes(['session' => ['userId' => 'u7']]);
        $rlMw((object) ['ip' => '1.2.3.4'], $rlAllow['res'], $rlAllow['next']);
        $rlBlock = $makeRes(['session' => ['userId' => 'u7']]);
        $rlMw((object) ['ip' => '1.2.3.4'], $rlBlock['res'], $rlBlock['next']);

        self::assertSame($ref['rateLimit'], [
            'noProviderNext' => count($rlNoProv['rec']->nextArgs),
            'allowed' => $toArr($rlAllow['rec']),
            'blocked' => $toArr($rlBlock['rec']),
            'consumeCalls' => $consumeCalls,
        ]);
    }
}
