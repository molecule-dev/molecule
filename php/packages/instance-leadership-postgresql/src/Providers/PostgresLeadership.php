<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\PgSessions;
use PDO;
use Revolt\EventLoop;

final class PostgresLeadership
{
    private bool $stopped = false;

    private bool $leader = false;

    private ?PDO $session = null;

    private ?string $timer = null;

    /** @var array{onAcquired:callable,onLost?:callable}|null */
    private ?array $options = null;

    public function __construct(#[\SensitiveParameter] private readonly ?string $connectionString = null, private readonly int $lockId = 8675310, private readonly int $retryMs = 2000) {}

    public function isLeader(): bool
    {
        return $this->leader;
    }

    public function state(): string
    {
        return $this->stopped ? 'stopped' : ($this->leader ? 'leader' : 'follower');
    }

    /** @param array{onAcquired:callable,onLost?:callable} $options */
    public function acquire(array $options): void
    {
        if ($this->stopped || $this->options !== null) {
            return;
        }
        $this->options = $options;
        $this->poll();
    }

    private function notify(string $event): void
    {
        if (! isset($this->options[$event])) {
            return;
        }
        try {
            ($this->options[$event])();
        } catch (\Throwable $error) {
            error_log("Leadership $event failed: ".get_class($error));
        }
    }

    private function poll(): void
    {
        if ($this->stopped) {
            return;
        }
        try {
            if (! $this->session) {
                $this->session = PgSessions::open($this->connectionString);
                $this->session->exec("SET idle_session_timeout='15s'");
            }
            if ($this->leader) {
                $this->session->query('SELECT 1');
            } else {
                $stmt = $this->session->prepare('SELECT pg_try_advisory_lock(?)::int');
                $stmt->execute([$this->lockId]);
                $this->leader = (int) $stmt->fetchColumn() === 1;
                unset($stmt);
                if ($this->leader) {
                    $this->notify('onAcquired');
                }
            }
        } catch (\Throwable) {
            $wasLeader = $this->leader;
            $this->leader = false;
            $this->session = null;
            if ($wasLeader) {
                $this->notify('onLost');
            }
        }
        $this->schedulePoll();
    }

    private function schedulePoll(): void
    {
        if (! $this->stopped) {
            $this->timer = EventLoop::delay($this->leader ? 5 : max(50, $this->retryMs) / 1000, $this->poll(...));
            EventLoop::unreference($this->timer);
        }
    }

    public function release(): void
    {
        $this->stopped = true;
        $this->leader = false;
        if ($this->timer !== null) {
            EventLoop::cancel($this->timer);
        }
        $this->timer = null;
        $this->session = null;
    }
}
