<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Bonds;
use Molecule\Core\MonitoringProvider;

final class DefaultMonitoring implements MonitoringProvider
{
    /** @var array<string,array{name:string,category:string,check:callable}> */
    private array $checks = [];

    /** @var array<string,mixed>|null */
    private ?array $latest = null;

    public function __construct(private readonly Bonds $bonds, private readonly int $checkTimeoutMs = 10000) {}

    /** @param array{name:string,category:string,check:callable} $check */
    public function register(array $check): void
    {
        $this->checks[$check['name']] = $check;
    }

    public function deregister(string $name): bool
    {
        if (! isset($this->checks[$name])) {
            return false;
        }
        unset($this->checks[$name]);

        return true;
    }

    /** @return list<string> */
    public function getRegisteredChecks(): array
    {
        return array_keys($this->checks);
    }

    /** @return array<string,mixed>|null */
    public function getLatest(): ?array
    {
        return $this->latest;
    }

    private function timestamp(): string
    {
        return (new \DateTimeImmutable('now', new \DateTimeZone('UTC')))->format('Y-m-d\TH:i:s.v\Z');
    }

    /** @return array<string,mixed> */
    public function runAll(): array
    {
        $timestamp = $this->timestamp();
        $status = 'operational';
        $checks = [];
        $logger = $this->bonds->getLogger();
        foreach ($this->checks as $check) {
            $name = $check['name'];
            $category = $check['category'];
            $checkedAt = $this->timestamp();
            $start = hrtime(true);
            try {
                $result = ($check['check'])();
            } catch (\Throwable $e) {
                $result = ['status' => 'down', 'message' => $e->getMessage()];
            }
            $elapsed = intdiv(hrtime(true) - $start, 1000000);
            if ($elapsed > $this->checkTimeoutMs) {
                $result = ['status' => 'down', 'message' => "Check timed out after {$this->checkTimeoutMs}ms."];
            }
            $result['latencyMs'] ??= $elapsed;
            $checks[$name] = compact('name', 'category', 'checkedAt') + $result;
            $state = $result['status'];
            $past = $this->latest['checks'][$name]['status'] ?? null;
            if ($state === 'down' || $state === 'degraded') {
                if ($status !== 'down') {
                    $status = $state;
                }
                $details = "Health check '$name' is $state: ".($result['message'] ?? 'no details');
                if ($state !== $past) {
                    $logger->warn($details);
                } else {
                    $logger->debug($details);
                }
            } elseif ($past !== null && $past !== $state) {
                $logger->info("Health check '$name' recovered (was $past, now operational)");
            }
        }
        $logger->debug("Health checks completed: $status (".count($checks).' checks)');

        return $this->latest = compact('status', 'checks', 'timestamp');
    }
}
