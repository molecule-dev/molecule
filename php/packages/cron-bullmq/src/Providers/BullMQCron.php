<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Cron\CronExpression;
use DateTimeImmutable;
use DateTimeZone;
use Molecule\Bonds;
use Molecule\Contracts\LogWriter;
use Redis;
use RuntimeException;
use Throwable;

/**
 * BullMQ-compatible Redis-backed CronProvider.
 *
 * Persists repeatable job scheduler metadata and cluster-wide pause flags in Redis
 * using the same pause-key convention (`{queueName}:cron-paused:{jobId}`) as the
 * TypeScript `@molecule/api-cron-bullmq` bond.
 */
final class BullMQCron
{
    private const string DEFAULT_QUEUE_NAME = 'molecule-cron';

    private readonly string $queueName;

    private readonly ?string $timezone;

    /** @var callable(Throwable):void|null */
    private readonly mixed $onError;

    /** @var array{host:string,port:int,username:?string,password:?string,db:?int,tls:array<string,mixed>|null} */
    private readonly array $connection;

    /** @var array<string,array{name:string,cron:string,handler:callable,status:string,lastRun:?string,runCount:int,noOverlap:bool,running:int,timezone:?string,maxRuns:?int,startDate:?DateTimeImmutable,endDate:?DateTimeImmutable}> */
    private array $handlers = [];

    private ?Redis $redis = null;

    private bool $ownsRedis = false;

    /** @var array{get:callable(string):?string,set:callable(string,string):void,del:callable(string):int,hMSet:callable(string,array<string,string>):void,hGet:callable(string,string):?string,close?:callable():void}|null */
    private readonly ?array $store;

    private readonly ?LogWriter $logger;

    /**
     * @param  array{
     *   connection?:array{host?:string,port?:int,username?:string,password?:string,db?:int,url?:string,tls?:bool|array<string,mixed>},
     *   queueName?:string,
     *   timezone?:string,
     *   onError?:callable(Throwable):void,
     *   store?:array{get:callable(string):?string,set:callable(string,string):void,del:callable(string):int,hMSet:callable(string,array<string,string>):void,hGet:callable(string,string):?string,close?:callable():void}
     * }  $config
     */
    public function __construct(array $config = [], ?Bonds $bonds = null, ?Redis $redis = null)
    {
        $this->queueName = $config['queueName'] ?? self::DEFAULT_QUEUE_NAME;
        $this->timezone = $config['timezone'] ?? null;
        $this->onError = $config['onError'] ?? null;
        $this->store = $config['store'] ?? null;
        $this->logger = $bonds?->getLogger();

        $connCfg = $config['connection'] ?? [];
        if ($connCfg === [] && ($envUrl = getenv('REDIS_URL')) !== false && $envUrl !== '') {
            $connCfg = ['url' => $envUrl];
        }

        $host = $connCfg['host'] ?? 'localhost';
        $port = $connCfg['port'] ?? 6379;
        $username = $connCfg['username'] ?? null;
        $password = $connCfg['password'] ?? null;
        $db = $connCfg['db'] ?? null;
        $urlScheme = null;

        if (isset($connCfg['url']) && $connCfg['url'] !== '') {
            $parsed = self::parseRedisUrl($connCfg['url']);
            $urlScheme = $parsed['scheme'];
            $host = $parsed['host'];
            if ($parsed['port'] !== null) {
                $port = $parsed['port'];
            }
            if ($parsed['username'] !== null) {
                $username = $parsed['username'];
            }
            if ($parsed['password'] !== null) {
                $password = $parsed['password'];
            }
            if ($parsed['db'] !== null) {
                $db = $parsed['db'];
            }
        }

        $tlsOpt = $connCfg['tls'] ?? null;
        $tls = null;
        if ($tlsOpt === true) {
            $tls = [];
        } elseif (is_array($tlsOpt)) {
            $tls = $tlsOpt;
        } elseif ($tlsOpt === null && $urlScheme === 'rediss') {
            $tls = [];
        }

        $this->connection = [
            'host' => $host,
            'port' => $port,
            'username' => $username,
            'password' => $password,
            'db' => $db,
            'tls' => $tls,
        ];

        if ($redis !== null) {
            $this->redis = $redis;
            $this->ownsRedis = false;
        }
    }

    /**
     * Creates a lightweight in-memory store compatible with the `store` config option.
     *
     * @return array{get:callable(string):?string,set:callable(string,string):void,del:callable(string):int,hMSet:callable(string,array<string,string>):void,hGet:callable(string,string):?string,close:callable():void}
     */
    public static function memoryStore(): array
    {
        /** @var array<string,string> $kv */
        $kv = [];
        /** @var array<string,array<string,string>> $hashes */
        $hashes = [];

        return [
            'get' => static function (string $key) use (&$kv): ?string {
                return $kv[$key] ?? null;
            },
            'set' => static function (string $key, string $val) use (&$kv): void {
                $kv[$key] = $val;
            },
            'del' => static function (string $key) use (&$kv, &$hashes): int {
                $removed = 0;
                if (array_key_exists($key, $kv)) {
                    unset($kv[$key]);
                    $removed++;
                }
                if (array_key_exists($key, $hashes)) {
                    unset($hashes[$key]);
                    $removed++;
                }

                return $removed;
            },
            'hMSet' => static function (string $key, array $data) use (&$hashes): void {
                $hashes[$key] = array_merge($hashes[$key] ?? [], $data);
            },
            'hGet' => static function (string $key, string $field) use (&$hashes): ?string {
                return $hashes[$key][$field] ?? null;
            },
            'close' => static function (): void {},
        ];
    }

    /**
     * @return array{host:string,port:int,username:?string,password:?string,db:?int,tls:array<string,mixed>|null}
     */
    public function connectionOptions(): array
    {
        return $this->connection;
    }

    public function pauseKey(string $jobId): string
    {
        return "{$this->queueName}:cron-paused:{$jobId}";
    }

    private function schedulerKey(string $jobId): string
    {
        return "bull:{$this->queueName}:repeat:{$jobId}";
    }

    private function kvGet(string $key): ?string
    {
        if ($this->store !== null) {
            return ($this->store['get'])($key);
        }
        $val = $this->client()->get($key);

        return is_string($val) ? $val : null;
    }

    private function kvSet(string $key, string $value): void
    {
        if ($this->store !== null) {
            ($this->store['set'])($key, $value);

            return;
        }
        $this->client()->set($key, $value);
    }

    private function kvDel(string $key): int
    {
        if ($this->store !== null) {
            return ($this->store['del'])($key);
        }

        return (int) $this->client()->del($key);
    }

    /** @param array<string,string> $data */
    private function hashSet(string $key, array $data): void
    {
        if ($this->store !== null) {
            ($this->store['hMSet'])($key, $data);

            return;
        }
        $this->client()->hMSet($key, $data);
    }

    private function hashGet(string $key, string $field): ?string
    {
        if ($this->store !== null) {
            return ($this->store['hGet'])($key, $field);
        }
        $val = $this->client()->hGet($key, $field);

        return is_string($val) ? $val : null;
    }

    private function client(): Redis
    {
        if ($this->redis !== null) {
            return $this->redis;
        }

        $redis = new Redis;
        $host = $this->connection['tls'] !== null
            ? 'tls://'.$this->connection['host']
            : $this->connection['host'];
        $context = $this->connection['tls'] !== null
            ? ['stream' => $this->connection['tls']]
            : [];

        try {
            $ok = $context !== []
                ? $redis->connect($host, $this->connection['port'], 5.0, null, 0, 0.0, $context)
                : $redis->connect($host, $this->connection['port'], 5.0);
            if (! $ok) {
                throw new RuntimeException('Failed to connect to Redis.');
            }
            if ($this->connection['password'] !== null && $this->connection['password'] !== '') {
                $auth = $this->connection['username'] !== null && $this->connection['username'] !== ''
                    ? [$this->connection['username'], $this->connection['password']]
                    : $this->connection['password'];
                $redis->auth($auth);
            }
            if ($this->connection['db'] !== null) {
                $redis->select($this->connection['db']);
            }
        } catch (Throwable $error) {
            $this->handleConnectionError('queue', $error);
            throw $error;
        }

        $this->redis = $redis;
        $this->ownsRedis = true;

        return $redis;
    }

    private function handleConnectionError(string $source, Throwable $error): void
    {
        $target = "{$this->connection['host']}:{$this->connection['port']}";
        $this->logger?->error(
            "BullMQ cron {$source} error — Redis unreachable at {$target}? Cron jobs will not run until Redis is reachable.",
            ['errorType' => $error::class],
        );
        if ($this->onError !== null) {
            try {
                ($this->onError)($error);
            } catch (Throwable $failure) {
                $this->logger?->error('BullMQ cron error callback failed', ['errorType' => $failure::class]);
            }
        }
    }

    /**
     * @param  array{timezone?:string,runOnInit?:bool,maxRuns?:int,startDate?:string|DateTimeImmutable,endDate?:string|DateTimeImmutable,noOverlap?:bool}|null  $options
     */
    public function schedule(string $name, string $cron, callable $handler, ?array $options = null): string
    {
        $timezone = $options['timezone'] ?? $this->timezone;
        $startDate = isset($options['startDate']) ? self::toDateTime($options['startDate']) : null;
        $endDate = isset($options['endDate']) ? self::toDateTime($options['endDate']) : null;
        $maxRuns = $options['maxRuns'] ?? null;

        $nextRun = self::computeNextRun($cron, $timezone, $startDate);

        $schedulerData = [
            'name' => $name,
            'pattern' => $cron,
            'tz' => $timezone ?? '',
            'next' => $nextRun !== null ? (string) ($nextRun->getTimestamp() * 1000) : '',
        ];
        if ($maxRuns !== null) {
            $schedulerData['limit'] = (string) $maxRuns;
        }
        if ($startDate !== null) {
            $schedulerData['startDate'] = $startDate->format('Y-m-d\TH:i:s.v\Z');
        }
        if ($endDate !== null) {
            $schedulerData['endDate'] = $endDate->format('Y-m-d\TH:i:s.v\Z');
        }
        $this->hashSet($this->schedulerKey($name), $schedulerData);

        $this->handlers[$name] = [
            'name' => $name,
            'cron' => $cron,
            'handler' => $handler,
            'status' => 'active',
            'lastRun' => null,
            'runCount' => 0,
            'noOverlap' => (bool) ($options['noOverlap'] ?? false),
            'running' => 0,
            'timezone' => $timezone,
            'maxRuns' => $maxRuns,
            'startDate' => $startDate,
            'endDate' => $endDate,
        ];

        if (($options['runOnInit'] ?? false) === true) {
            $this->handlers[$name]['runCount']++;
            $this->handlers[$name]['lastRun'] = self::nowIso();
            $this->handlers[$name]['running']++;
            try {
                $handler();
            } catch (Throwable $error) {
                $this->logger?->error("Cron job handler threw for '{$name}' during runOnInit", [
                    'errorType' => $error::class,
                    'jobId' => $name,
                ]);
                throw $error;
            } finally {
                $this->handlers[$name]['running']--;
            }
        }

        return $name;
    }

    public function cancel(string $jobId): void
    {
        $hasLocal = isset($this->handlers[$jobId]);
        $removed = $this->kvDel($this->schedulerKey($jobId));

        if (! $hasLocal && $removed === 0) {
            throw new RuntimeException("Cron job not found: {$jobId}");
        }

        $this->kvDel($this->pauseKey($jobId));
        unset($this->handlers[$jobId]);
    }

    /**
     * @return list<array{id:string,name:string,cron:string,status:string,runCount:int,lastRun?:string,nextRun?:string}>
     */
    public function list(): array
    {
        $jobs = [];
        foreach ($this->handlers as $id => &$record) {
            $paused = $this->kvGet($this->pauseKey($id));
            $isPaused = is_string($paused) && $paused !== '';
            $record['status'] = $isPaused ? 'paused' : 'active';

            $nextRun = null;
            if (! $isPaused) {
                $nextMs = $this->hashGet($this->schedulerKey($id), 'next');
                if (is_string($nextMs) && ctype_digit($nextMs)) {
                    $ts = intdiv((int) $nextMs, 1000);
                    $nextRun = (new DateTimeImmutable('@'.$ts))->setTimezone(new DateTimeZone('UTC'))->format('Y-m-d\TH:i:s.v\Z');
                }
            }

            $entry = [
                'id' => $id,
                'name' => $record['name'],
                'cron' => $record['cron'],
                'status' => $record['status'],
                'runCount' => $record['runCount'],
            ];
            if ($record['lastRun'] !== null) {
                $entry['lastRun'] = $record['lastRun'];
            }
            if ($nextRun !== null) {
                $entry['nextRun'] = $nextRun;
            }
            $jobs[] = $entry;
        }
        unset($record);

        return $jobs;
    }

    public function pause(string $jobId): void
    {
        if (! isset($this->handlers[$jobId])) {
            throw new RuntimeException("Cron job not found: {$jobId}");
        }
        $this->kvSet($this->pauseKey($jobId), '1');
        $this->handlers[$jobId]['status'] = 'paused';
    }

    public function resume(string $jobId): void
    {
        if (! isset($this->handlers[$jobId])) {
            throw new RuntimeException("Cron job not found: {$jobId}");
        }
        $this->kvDel($this->pauseKey($jobId));
        $this->handlers[$jobId]['status'] = 'active';
    }

    public function runNow(string $jobId): void
    {
        if (! isset($this->handlers[$jobId])) {
            throw new RuntimeException("Cron job not found: {$jobId}");
        }
        $this->handlers[$jobId]['runCount']++;
        $this->handlers[$jobId]['lastRun'] = self::nowIso();
        $this->handlers[$jobId]['running']++;
        try {
            ($this->handlers[$jobId]['handler'])();
        } catch (Throwable $error) {
            $this->logger?->error("Cron job handler threw for '{$jobId}' during runNow", [
                'errorType' => $error::class,
                'jobId' => $jobId,
            ]);
            throw $error;
        } finally {
            $this->handlers[$jobId]['running']--;
        }
    }

    /**
     * Executes a single worker tick for `$jobId`, enforcing cluster-wide pause and per-process noOverlap.
     */
    public function tick(string $jobId): void
    {
        if (! isset($this->handlers[$jobId])) {
            $this->logger?->warn(
                "BullMQ cron job '{$jobId}' ticked but has no registered handler in this process — ".
                "call schedule('{$jobId}', ...) again on every boot to re-attach it after a restart.",
            );

            return;
        }

        $paused = $this->kvGet($this->pauseKey($jobId));
        if (is_string($paused) && $paused !== '') {
            $this->handlers[$jobId]['status'] = 'paused';

            return;
        }
        $this->handlers[$jobId]['status'] = 'active';

        if ($this->handlers[$jobId]['noOverlap'] && $this->handlers[$jobId]['running'] > 0) {
            $this->logger?->warn(
                "BullMQ cron job '{$jobId}' skipped: previous execution still running on this worker (noOverlap)",
            );

            return;
        }

        $this->handlers[$jobId]['running']++;
        $this->handlers[$jobId]['runCount']++;
        $this->handlers[$jobId]['lastRun'] = self::nowIso();

        try {
            ($this->handlers[$jobId]['handler'])();
        } catch (Throwable $error) {
            $this->logger?->error("Cron job handler threw for '{$jobId}' — job marked failed", [
                'errorType' => $error::class,
                'jobId' => $jobId,
            ]);
            throw new RuntimeException('The scheduled cron handler failed.');
        } finally {
            $this->handlers[$jobId]['running']--;
        }
    }

    public function close(): void
    {
        if ($this->store !== null && isset($this->store['close'])) {
            ($this->store['close'])();
        }
        if ($this->redis !== null && $this->ownsRedis) {
            try {
                $this->redis->close();
            } catch (Throwable) {
                // ignore close errors
            }
        }
        $this->redis = null;
    }

    /**
     * @return array{scheme:string,host:string,port:?int,username:?string,password:?string,db:?int}
     */
    private static function parseRedisUrl(string $value): array
    {
        $parts = parse_url($value);
        if (! is_array($parts)) {
            throw new RuntimeException('BullMQ cron requires a redis or rediss connection URL.');
        }
        $scheme = strtolower((string) ($parts['scheme'] ?? ''));
        if ($scheme !== 'redis' && $scheme !== 'rediss') {
            throw new RuntimeException('BullMQ cron requires a redis or rediss connection URL.');
        }
        $host = (string) ($parts['host'] ?? '');
        if ($host === '') {
            throw new RuntimeException('BullMQ cron requires a redis or rediss connection URL.');
        }
        $host = trim($host, '[]');
        $port = isset($parts['port']) ? (int) $parts['port'] : null;
        $username = isset($parts['user']) && $parts['user'] !== '' ? rawurldecode($parts['user']) : null;
        $password = isset($parts['pass']) && $parts['pass'] !== '' ? rawurldecode($parts['pass']) : null;
        $db = null;
        if (isset($parts['path']) && strlen($parts['path']) > 1) {
            $dbPart = substr($parts['path'], 1);
            if (ctype_digit($dbPart)) {
                $db = (int) $dbPart;
            }
        }

        return [
            'scheme' => $scheme,
            'host' => $host,
            'port' => $port,
            'username' => $username,
            'password' => $password,
            'db' => $db,
        ];
    }

    private static function toDateTime(string|DateTimeImmutable $value): DateTimeImmutable
    {
        if ($value instanceof DateTimeImmutable) {
            return $value->setTimezone(new DateTimeZone('UTC'));
        }

        return (new DateTimeImmutable($value))->setTimezone(new DateTimeZone('UTC'));
    }

    private static function nowIso(): string
    {
        return (new DateTimeImmutable('now', new DateTimeZone('UTC')))->format('Y-m-d\TH:i:s.v\Z');
    }

    private static function computeNextRun(string $cron, ?string $timezone, ?DateTimeImmutable $startDate): ?DateTimeImmutable
    {
        $tz = new DateTimeZone($timezone ?? 'UTC');
        $base = new DateTimeImmutable('now', $tz);
        if ($startDate !== null && $startDate > $base) {
            $base = $startDate->setTimezone($tz);
        }
        $parts = preg_split('/\s+/', trim($cron)) ?: [];
        $expr5 = count($parts) === 6 ? implode(' ', array_slice($parts, 1)) : $cron;
        if (! CronExpression::isValidExpression($expr5)) {
            return null;
        }
        $expr = new CronExpression($expr5);
        $next = $expr->getNextRunDate($base, 0, false, $tz->getName());

        return DateTimeImmutable::createFromMutable($next)->setTimezone(new DateTimeZone('UTC'));
    }
}
