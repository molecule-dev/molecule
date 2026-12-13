<?php

declare(strict_types=1);

namespace Molecule\Core;

use Closure;
use DateTimeImmutable;
use DateTimeInterface;
use DateTimeZone;
use LogicException;
use Molecule\Bonds;
use Molecule\Contracts\ValidationSchema;
use Molecule\Utilities\Validation;
use Ramsey\Uuid\Uuid;
use RuntimeException;
use Throwable;

/**
 * Base resource CRUD factories, request adapters, tagged error responder,
 * route helpers, and route rate-limiting middleware (`@molecule/api-resource`).
 */
final readonly class ResourceManager
{
    public const int DEFAULT_MAX_LIST_LIMIT = 100;

    private I18n $i18n;

    public function __construct(private Bonds $bonds, ?I18n $i18n = null)
    {
        $this->i18n = $i18n ?? new I18n($bonds);
    }

    /**
     * @param  array{name:string,tableName:string,schema:ValidationSchema}  $resource
     * @return Closure(array{props:array<string,mixed>,id?:?string}):array{statusCode:int,body:array<string,mixed>}
     */
    public function create(array $resource): Closure
    {
        $name = $resource['name'];
        $tableName = $resource['tableName'];
        $schema = $resource['schema'];

        return function (array $input) use ($name, $tableName, $schema): array {
            $createProps = $input['props'];
            $id = $input['id'] ?? null;

            try {
                $now = self::isoNow();
                $metadata = [
                    'id' => is_string($id) && $id !== '' ? $id : Uuid::uuid4()->toString(),
                    'createdAt' => $now,
                    'updatedAt' => $now,
                ];
                /** @var array<string,mixed> $validated */
                $validated = Validation::getValidProps($name, $schema, array_merge($createProps, $metadata));
                $props = array_merge($validated, $metadata);
            } catch (Throwable $error) {
                $msg = $error->getMessage();

                return [
                    'statusCode' => 400,
                    'body' => [
                        'error' => $msg !== ''
                            ? 'Error: '.$msg
                            : $this->i18n->t('resource.error.unknownError', null, ['defaultValue' => 'Unknown error.']),
                        'errorKey' => 'resource.error.unknownError',
                    ],
                ];
            }

            try {
                $store = $this->datastore();
                $fn = [$store, 'create'];
                if (! is_callable($fn)) {
                    throw new LogicException('DataStore does not implement create.');
                }
                /** @var array{affected?:int,data?:mixed} $result */
                $result = $fn($tableName, $props);
                if (empty($result['affected'])) {
                    throw new RuntimeException("Failed to insert data into {$tableName}.");
                }

                return ['statusCode' => 201, 'body' => ['props' => $props]];
            } catch (Throwable $error) {
                $this->bonds->getLogger()->error($error->getMessage(), ['error' => $error]);

                return [
                    'statusCode' => self::extractStatusCode($error) ?? 400,
                    'body' => [
                        'error' => $this->i18n->t(
                            'resource.error.unableToCreate',
                            ['name' => $name],
                            ['defaultValue' => 'Unable to create {{name}}.'],
                        ),
                        'errorKey' => 'resource.error.unableToCreate',
                    ],
                ];
            }
        };
    }

    /**
     * @param  array{name?:string,tableName:string,schema?:ValidationSchema}  $resource
     * @return Closure(array{id:string,props?:?array<string,mixed>}):array{statusCode:int,body:array<string,mixed>}
     */
    public function read(array $resource): Closure
    {
        $tableName = $resource['tableName'];

        return function (array $input) use ($tableName): array {
            $id = $input['id'];
            $props = $input['props'] ?? null;

            try {
                if (! is_array($props) || ($props['id'] ?? null) !== $id) {
                    $store = $this->datastore();
                    $fn = [$store, 'findById'];
                    if (! is_callable($fn)) {
                        throw new LogicException('DataStore does not implement findById.');
                    }
                    /** @var array<string,mixed>|null $found */
                    $found = $fn($tableName, $id);
                    $props = $found;
                }

                if (is_array($props) && ($props['id'] ?? null) === $id) {
                    return ['statusCode' => 200, 'body' => ['props' => $props]];
                }
            } catch (Throwable $error) {
                $this->bonds->getLogger()->error($error->getMessage(), ['error' => $error]);
            }

            return [
                'statusCode' => 404,
                'body' => [
                    'error' => $this->i18n->t('resource.error.notFound', null, ['defaultValue' => 'Not found.']),
                    'errorKey' => 'resource.error.notFound',
                ],
            ];
        };
    }

    /**
     * @param  array{name:string,tableName:string,schema:ValidationSchema}  $resource
     * @return Closure(array{id:string,props:array<string,mixed>}):array{statusCode:int,body:array<string,mixed>}
     */
    public function update(array $resource): Closure
    {
        $name = $resource['name'];
        $tableName = $resource['tableName'];
        $schema = $resource['schema'];

        return function (array $input) use ($name, $tableName, $schema): array {
            $id = $input['id'];
            $updateProps = $input['props'];

            try {
                $updatedAt = self::isoNow();
                /** @var array<string,mixed> $validated */
                $validated = Validation::getValidProps($name, $schema, array_merge($updateProps, ['updatedAt' => $updatedAt]));
                $props = array_merge($validated, ['updatedAt' => $updatedAt]);
            } catch (Throwable $error) {
                $msg = $error->getMessage();

                return [
                    'statusCode' => 400,
                    'body' => [
                        'error' => $msg !== ''
                            ? 'Error: '.$msg
                            : $this->i18n->t('resource.error.unknownError', null, ['defaultValue' => 'Unknown error.']),
                        'errorKey' => 'resource.error.unknownError',
                    ],
                ];
            }

            try {
                $store = $this->datastore();
                $fn = [$store, 'updateById'];
                if (! is_callable($fn)) {
                    throw new LogicException('DataStore does not implement updateById.');
                }
                /** @var array{affected?:int,data?:mixed} $result */
                $result = $fn($tableName, $id, $props);
                if (empty($result['affected'])) {
                    throw new RuntimeException("Unable to update {$tableName} by id: {$id}");
                }

                return ['statusCode' => 200, 'body' => ['props' => $props]];
            } catch (Throwable $error) {
                $this->bonds->getLogger()->error($error->getMessage(), ['error' => $error]);

                return [
                    'statusCode' => self::extractStatusCode($error) ?? 400,
                    'body' => [
                        'error' => $this->i18n->t(
                            'resource.error.unableToUpdate',
                            ['name' => $name],
                            ['defaultValue' => 'Unable to update {{name}}.'],
                        ),
                        'errorKey' => 'resource.error.unableToUpdate',
                    ],
                ];
            }
        };
    }

    /**
     * @param  array{name:string,tableName:string,schema?:ValidationSchema}  $resource
     * @return Closure(array{id:string}):array{statusCode:int,body:array<string,mixed>}
     */
    public function del(array $resource): Closure
    {
        $name = $resource['name'];
        $tableName = $resource['tableName'];

        return function (array $input) use ($name, $tableName): array {
            $id = $input['id'];

            try {
                $store = $this->datastore();
                $fn = [$store, 'deleteById'];
                if (! is_callable($fn)) {
                    throw new LogicException('DataStore does not implement deleteById.');
                }
                /** @var array{affected?:int}|null $result */
                $result = $fn($tableName, $id);
                if (! is_array($result) || empty($result['affected'])) {
                    return [
                        'statusCode' => 404,
                        'body' => [
                            'error' => $this->i18n->t('resource.error.notFound', null, ['defaultValue' => 'Not found.']),
                            'errorKey' => 'resource.error.notFound',
                        ],
                    ];
                }

                return ['statusCode' => 200, 'body' => ['props' => ['id' => $id]]];
            } catch (Throwable $error) {
                $this->bonds->getLogger()->error($error->getMessage(), ['error' => $error]);

                return [
                    'statusCode' => self::extractStatusCode($error) ?? 400,
                    'body' => [
                        'error' => $this->i18n->t(
                            'resource.error.unableToDelete',
                            ['name' => $name],
                            ['defaultValue' => 'Unable to delete {{name}}.'],
                        ),
                        'errorKey' => 'resource.error.unableToDelete',
                    ],
                ];
            }
        };
    }

    /**
     * @param  array{name?:string,tableName:string,schema?:ValidationSchema}  $resource
     * @return Closure(array<string,mixed>|object):array{statusCode:int,body:mixed}
     */
    public function query(array $resource): Closure
    {
        $tableName = $resource['tableName'];

        return function (array|object $req) use ($tableName): array {
            try {
                $rawQuery = is_array($req) ? ($req['query'] ?? []) : (property_exists($req, 'query') ? $req->query : []);
                $result = ResourceSchema::querySchema()->safeParse($rawQuery);
                if (! $result['success']) {
                    $errors = implode(
                        ', ',
                        array_map(
                            static fn (array $e): string => 'Query.'.implode('.', $e['path']).': '.$e['message'],
                            $result['error']['issues'],
                        ),
                    );

                    return ['statusCode' => 400, 'body' => ['error' => $errors, 'errorKey' => 'resource.error.badRequest']];
                }

                /** @var array<string,mixed> $parsed */
                $parsed = $result['data'];
                $where = [];
                if (isset($parsed['before']) && is_array($parsed['before'])) {
                    foreach ($parsed['before'] as $key => $value) {
                        if ($value !== null && $value !== '') {
                            $where[] = ['field' => (string) $key, 'operator' => '<', 'value' => $value];
                        }
                    }
                }
                if (isset($parsed['after']) && is_array($parsed['after'])) {
                    foreach ($parsed['after'] as $key => $value) {
                        if ($value !== null && $value !== '') {
                            $where[] = ['field' => (string) $key, 'operator' => '>', 'value' => $value];
                        }
                    }
                }

                $options = [];
                if ($where !== []) {
                    $options['where'] = $where;
                }
                $options['orderBy'] = [['field' => $parsed['orderBy'], 'direction' => $parsed['orderDirection']]];
                $options['limit'] = $parsed['limit'];

                $store = $this->datastore();
                $fn = [$store, 'findMany'];
                if (! is_callable($fn)) {
                    throw new LogicException('DataStore does not implement findMany.');
                }
                $resources = $fn($tableName, $options);
                if (is_array($resources) && array_is_list($resources)) {
                    return ['statusCode' => 200, 'body' => $resources];
                }
            } catch (Throwable $error) {
                $this->bonds->getLogger()->error($error->getMessage(), ['error' => $error]);
            }

            return [
                'statusCode' => 400,
                'body' => [
                    'error' => $this->i18n->t('resource.error.badRequest', null, ['defaultValue' => 'Bad request.']),
                    'errorKey' => 'resource.error.badRequest',
                ],
            ];
        };
    }

    /**
     * @param  callable(object,object):(?array{statusCode:int,headers?:array<string,string>,body:mixed})  $handler
     * @param  array{
     *   mapRequest?:callable(object,object):array<string,mixed>,
     *   mapResponse?:callable(array{statusCode:int,headers?:array<string,string>,body:mixed},object,object):array{statusCode:int,headers?:array<string,string>,body:mixed}
     * }  $options
     * @return Closure(object,object):(?array{statusCode:int,headers?:array<string,string>,body:mixed})
     */
    public function adaptHandler(callable $handler, array $options = []): Closure
    {
        return static function (object $req, object $res) use ($handler, $options): ?array {
            $overrides = isset($options['mapRequest']) ? ($options['mapRequest'])($req, $res) : null;
            $earlyResponse = is_array($overrides) && array_key_exists('response', $overrides)
                ? $overrides['response']
                : null;

            $request = $req;
            if (is_array($overrides) && $earlyResponse === null) {
                $request = clone $req;
                foreach ($overrides as $key => $value) {
                    $request->$key = $value;
                }
            }

            /** @var array{statusCode:int,headers?:array<string,string>,body:mixed}|null $response */
            $response = $earlyResponse ?? $handler($request, $res);

            if ($response !== null && isset($options['mapResponse'])) {
                return ($options['mapResponse'])($response, $request, $res);
            }

            return $response;
        };
    }

    /**
     * @param  callable(object,object):(?array{statusCode:int,headers?:array<string,string>,body:mixed})  $handler
     * @param  array{
     *   mapRequest?:callable(object,object):array<string,mixed>,
     *   mapResponse?:callable(array{statusCode:int,headers?:array<string,string>,body:mixed},object,object):array{statusCode:int,headers?:array<string,string>,body:mixed}
     * }  $options
     * @return Closure(object,object,callable(mixed=):void):void
     */
    public function createRequestHandler(callable $handler, array $options = []): Closure
    {
        $adapted = $this->adaptHandler($handler, $options);

        return function (object $req, object $res, callable $next) use ($adapted): void {
            try {
                $response = $adapted($req, $res);
                if ($response !== null) {
                    if (isset($response['headers']) && is_callable([$res, 'set'])) {
                        $res->set($response['headers']);
                    }
                    if (is_callable([$res, 'status'])) {
                        $res->status($response['statusCode']);
                    }
                    if (is_callable([$res, 'send'])) {
                        $res->send($response['body']);
                    }
                } else {
                    $next();
                }
            } catch (Throwable $error) {
                $this->bonds->getLogger()->error($error->getMessage(), ['error' => $error]);
                $next($this->i18n->t('resource.error.unknownError', null, ['defaultValue' => 'Unknown error.']));
            }
        };
    }

    /** @param array{status:int,message:string,errorKey:string} $fallback */
    public function respondError(object $res, mixed $error, array $fallback): void
    {
        $fields = is_object($error) ? get_object_vars($error) : (is_array($error) ? $error : null);
        $statusCode = is_array($fields) ? ($fields['statusCode'] ?? null) : null;
        $errorKey = is_array($fields) ? ($fields['errorKey'] ?? null) : null;

        if ((is_int($statusCode) || is_float($statusCode)) && is_string($errorKey)) {
            $message = null;
            if ($error instanceof Throwable) {
                $message = $error->getMessage();
            } elseif (isset($fields['message']) && is_string($fields['message'])) {
                $message = $fields['message'];
            }
            $message ??= $fallback['message'];

            $this->bonds->getLogger()->warn($message, ['errorKey' => $errorKey]);
            self::writeJson($res, (int) $statusCode, ['error' => $message, 'errorKey' => $errorKey]);

            return;
        }

        $this->bonds->getLogger()->error($fallback['message'], ['error' => $error]);
        self::writeJson($res, $fallback['status'], ['error' => $fallback['message'], 'errorKey' => $fallback['errorKey']]);
    }

    public static function getUserId(object $res): ?string
    {
        $locals = property_exists($res, 'locals') ? $res->locals : null;
        $session = is_array($locals) ? ($locals['session'] ?? null) : (is_object($locals) && property_exists($locals, 'session') ? $locals->session : null);
        $userId = is_array($session) ? ($session['userId'] ?? null) : (is_object($session) && property_exists($session, 'userId') ? $session->userId : null);

        return is_string($userId) && $userId !== '' ? $userId : null;
    }

    public function requireUser(object $res): ?string
    {
        $id = self::getUserId($res);
        if ($id === null) {
            self::writeJson($res, 401, [
                'error' => $this->i18n->t('resource.error.unauthorized', null, ['defaultValue' => 'Unauthorized.']),
            ]);

            return null;
        }

        return $id;
    }

    /** @return Closure(object,object,callable(mixed=):void):void */
    public function authenticateResourceRoute(): Closure
    {
        return function (object $req, object $res, callable $next): void {
            if (self::getUserId($res) === null) {
                $this->sendUnauthorized($res);

                return;
            }
            $next();
        };
    }

    /** @param array<string,mixed>|object $req */
    public static function getParamId(object|array $req, string $name = 'id'): mixed
    {
        $params = is_array($req) ? ($req['params'] ?? []) : (property_exists($req, 'params') ? $req->params : []);
        $value = is_array($params) ? ($params[$name] ?? null) : null;

        return is_array($value) && array_is_list($value) ? ($value[0] ?? null) : $value;
    }

    public static function queryString(mixed $value): ?string
    {
        if (! is_string($value)) {
            return null;
        }
        $trimmed = trim($value);

        return $trimmed === '' ? null : $trimmed;
    }

    public static function queryLimit(mixed $value, int $max = self::DEFAULT_MAX_LIST_LIMIT): ?int
    {
        $parsed = self::jsParseInt($value);

        return $parsed !== null ? min($max, max(1, $parsed)) : null;
    }

    public static function queryOffset(mixed $value): ?int
    {
        $parsed = self::jsParseInt($value);

        return $parsed !== null ? max(0, $parsed) : null;
    }

    public function sendError(object $res, int $status, string $key, string $fallback): void
    {
        self::writeJson($res, $status, [
            'error' => $this->i18n->t($key, null, ['defaultValue' => $fallback]),
            'errorKey' => $key,
        ]);
    }

    public function sendUnauthorized(object $res): void
    {
        $this->sendError($res, 401, 'resource.error.unauthorized', 'Unauthorized.');
    }

    public function sendNotFound(object $res, string $key = 'resource.error.notFound', string $fallback = 'Not found.'): void
    {
        $this->sendError($res, 404, $key, $fallback);
    }

    public function sendForbidden(object $res, string $key = 'resource.error.forbidden', string $fallback = 'Forbidden.'): void
    {
        $this->sendError($res, 403, $key, $fallback);
    }

    /** @param list<array{path:list<int|string>,message:string}> $issues */
    public static function sendValidationError(object $res, string $key, array $issues): void
    {
        $message = implode(
            ', ',
            array_map(
                static fn (array $issue): string => implode('.', array_map(strval(...), $issue['path'])).': '.$issue['message'],
                $issues,
            ),
        );
        self::writeJson($res, 400, ['error' => $message, 'errorKey' => $key]);
    }

    /** @param array<string,mixed> $context */
    public function sendServerError(object $res, string $key, string $message, mixed $error, array $context = []): void
    {
        $this->bonds->getLogger()->error($message, array_merge($context, ['error' => $error]));
        $this->sendError($res, 500, $key, $message);
    }

    /**
     * @param  (callable(object):?string)|null  $actor
     * @param  array{windowMs?:int,max?:int,cost?:int|float}|null  $limits
     * @return Closure(object,object,callable(mixed=):void):void
     */
    public function rateLimitResourceRoute(string $scope, ?callable $actor = null, ?array $limits = null): Closure
    {
        $warnedMissingProvider = false;

        return function (object $req, object $res, callable $next) use ($scope, $actor, $limits, &$warnedMissingProvider): void {
            $limiter = $this->bonds->get('rate-limit');
            if (! is_object($limiter) || ! is_callable([$limiter, 'consume'])) {
                if (! $warnedMissingProvider) {
                    $this->bonds->getLogger()->warn('Rate-limit provider is unavailable for resource route', ['scope' => $scope]);
                    $warnedMissingProvider = true;
                }
                $next();

                return;
            }

            $actorId = $actor !== null ? $actor($res) : null;
            $ip = property_exists($req, 'ip') && is_string($req->ip) && $req->ip !== '' ? $req->ip : 'unknown';
            $client = is_string($actorId) && $actorId !== '' ? "actor:{$actorId}" : "ip:{$ip}";
            $bucketKey = "resource:{$scope}:{$client}";

            try {
                if ($limits !== null && (isset($limits['cost']) || isset($limits['windowMs']) || isset($limits['max']))) {
                    $consumeOptions = [];
                    if (isset($limits['windowMs'])) {
                        $consumeOptions['windowMs'] = $limits['windowMs'];
                    }
                    if (isset($limits['max'])) {
                        $consumeOptions['max'] = $limits['max'];
                    }
                    /** @var array{allowed:bool,total:int,remaining:int,resetAt:int|DateTimeInterface,retryAfter?:int} $result */
                    $result = $consumeOptions !== []
                        ? $limiter->consume($bucketKey, $limits['cost'] ?? 1, $consumeOptions)
                        : $limiter->consume($bucketKey, $limits['cost'] ?? 1);
                } else {
                    /** @var array{allowed:bool,total:int,remaining:int,resetAt:int|DateTimeInterface,retryAfter?:int} $result */
                    $result = $limiter->consume($bucketKey);
                }
            } catch (Throwable $error) {
                $this->bonds->getLogger()->error('Rate limit could not be checked for resource route', ['scope' => $scope, 'error' => $error]);
                $next();

                return;
            }

            $resetMs = $result['resetAt'] instanceof DateTimeInterface
                ? ((int) $result['resetAt']->format('U')) * 1000 + (int) $result['resetAt']->format('v')
                : $result['resetAt'];

            if (is_callable([$res, 'setHeader'])) {
                $res->setHeader('RateLimit-Limit', (string) $result['total']);
                $res->setHeader('RateLimit-Remaining', (string) $result['remaining']);
                $res->setHeader('RateLimit-Reset', (string) (int) ceil($resetMs / 1000));
            }

            if ($result['allowed']) {
                $next();

                return;
            }

            if (is_callable([$res, 'setHeader'])) {
                $res->setHeader('Retry-After', (string) ($result['retryAfter'] ?? 1));
            }
            $this->sendError($res, 429, 'rateLimit.error.tooManyRequests', 'Too many requests. Please try again later.');
        };
    }

    private function datastore(): object
    {
        $store = $this->bonds->get('datastore');
        if (! is_object($store)) {
            throw new LogicException('DataStore not configured. Call setStore() first.');
        }

        return $store;
    }

    /** @param array<string,mixed> $body */
    private static function writeJson(object $res, int $status, array $body): void
    {
        $target = is_callable([$res, 'status']) ? ($res->status($status) ?? $res) : $res;
        if (is_object($target) && is_callable([$target, 'json'])) {
            $target->json($body);
        } elseif (is_callable([$res, 'json'])) {
            $res->json($body);
        }
    }

    private static function extractStatusCode(Throwable $error): ?int
    {
        $vars = get_object_vars($error);
        $status = $vars['statusCode'] ?? null;

        return (is_int($status) || is_float($status)) && $status > 0 ? (int) $status : null;
    }

    private static function jsParseInt(mixed $value): ?int
    {
        if ($value === null || is_array($value) || is_object($value)) {
            return null;
        }
        $str = is_bool($value) ? ($value ? 'true' : 'false') : (string) $value;
        if (preg_match('/^\s*([+-]?\d+)/', $str, $m) === 1) {
            return (int) $m[1];
        }

        return null;
    }

    private static function isoNow(): string
    {
        return (new DateTimeImmutable('now', new DateTimeZone('UTC')))->format('Y-m-d\TH:i:s.v\Z');
    }
}
