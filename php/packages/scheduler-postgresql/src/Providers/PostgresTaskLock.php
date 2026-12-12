<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\PgSessions;
use PDO;
use Revolt\EventLoop;

final class PostgresTaskLock
{
    private ?PDO $db = null;

    private bool $closed = false;

    /** @var array<int,string|null> */
    private array $leases = [];

    public function __construct(#[\SensitiveParameter] private readonly ?string $connectionString = null, private readonly int $lockClassId = 8675311, private readonly bool $runUncoordinatedOnLockError = false) {}

    public static function advisoryKeyForTask(string $name): int
    {
        $hash = 0x811C9DC5;
        foreach (unpack('v*', mb_convert_encoding($name, 'UTF-16LE', 'UTF-8')) ?: [] as $unit) {
            $hash = (($hash ^ $unit) * 0x01000193) & 0xFFFFFFFF;
        }

        return $hash >> 1;
    }

    private function release(int $key): void
    {
        unset($this->leases[$key]);
        if (! $this->db) {
            return;
        }
        try {
            $this->db->prepare('SELECT pg_advisory_unlock(?,?)')->execute([$this->lockClassId, $key]);
        } catch (\PDOException) {
            $this->db = null;
        }
    }

    /** @param array{holdMs?:int} $options */
    public function runExclusive(string $name, callable $run, array $options = []): bool
    {
        $key = self::advisoryKeyForTask($name);
        if ($this->closed || array_key_exists($key, $this->leases)) {
            return false;
        }
        $this->leases[$key] = null;
        try {
            $this->db ??= PgSessions::open($this->connectionString);
            $stmt = $this->db->prepare('SELECT pg_try_advisory_lock(?,?)');
            $stmt->execute([$this->lockClassId, $key]);
            $locked = $stmt->fetchColumn();
            unset($stmt);
        } catch (\Throwable) {
            $this->db = null;
            try {
                if (! $this->runUncoordinatedOnLockError) {
                    return false;
                }
                $run();

                return true;
            } finally {
                unset($this->leases[$key]);
            }
        }
        if (! $locked) {
            unset($this->leases[$key]);

            return false;
        }
        try {
            $run();
        } catch (\Throwable $e) {
            $this->release($key);
            throw $e;
        }

        return $this->finish($key, $options['holdMs'] ?? 0);
    }

    private function finish(int $key, int $hold): bool
    {
        if (! $this->closed && $hold > 0) {
            $timer = EventLoop::delay($hold / 1000, fn () => $this->release($key));
            EventLoop::unreference($timer);
            $this->leases[$key] = $timer;
        } else {
            $this->release($key);
        }

        return true;
    }

    public function close(): void
    {
        $this->closed = true;
        foreach ($this->leases as $timer) {
            if ($timer !== null) {
                EventLoop::cancel($timer);
            }
        }
        $this->leases = [];
        $this->db = null;
    }
}
