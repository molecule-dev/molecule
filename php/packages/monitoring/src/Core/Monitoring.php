<?php

declare(strict_types=1);

namespace Molecule\Core;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use GuzzleHttp\Exception\ConnectException;
use Illuminate\Database\ConnectionInterface;
use Molecule\Bonds;

final readonly class Monitoring
{
    public function __construct(private Bonds $bonds, private ?ClientInterface $http = null)
    {
        $this->bonds->expectBond('monitoring');
    }

    public function getOptionalProvider(): ?MonitoringProvider
    {
        return $this->bonds->get('monitoring');
    }

    public function getProvider(): MonitoringProvider
    {
        return $this->getOptionalProvider() ?? throw new \LogicException('Monitoring provider not configured. Call setProvider() first.');
    }

    public function setProvider(MonitoringProvider $provider): void
    {
        $this->bonds->bond('monitoring', $provider);
    }

    public function hasProvider(): bool
    {
        return $this->bonds->isBonded('monitoring');
    }

    public function runAll(): mixed
    {
        return $this->getProvider()->runAll();
    }

    public function getLatest(): mixed
    {
        return $this->getProvider()->getLatest();
    }

    /** @return array{name:string,category:string,check:callable} */
    public function createCustomCheck(string $name, callable $check, string $category = 'custom'): array
    {
        return compact('name', 'category', 'check');
    }

    /** @return array{name:string,category:string,check:callable} */
    public function createBondCheck(string $bondType, ?string $name = null, string $category = 'bonds'): array
    {
        return $this->createCustomCheck($name ?? "bond:$bondType", fn () => $this->bonds->isBonded($bondType) ? ['status' => 'operational'] : ['status' => 'down', 'message' => "Bond '$bondType' is not registered."], $category);
    }

    /** @return array{name:string,category:string,check:callable} */
    public function createDatabaseCheck(string $name = 'database', string $category = 'infrastructure'): array
    {
        return $this->infrastructure('database', $name, $category);
    }

    /** @return array{name:string,category:string,check:callable} */
    public function createCacheCheck(string $name = 'cache', string $category = 'infrastructure'): array
    {
        return $this->infrastructure('cache', $name, $category);
    }

    /** @return array{name:string,category:string,check:callable} */
    private function infrastructure(string $kind, string $name, string $category): array
    {
        return $this->createCustomCheck($name, function () use ($kind): array {
            if (! $this->bonds->isBonded($kind)) {
                return ['status' => 'down', 'message' => ucfirst($kind).' bond not configured.'];
            }
            $provider = $this->bonds->get($kind);
            if (! $provider) {
                return ['status' => 'down', 'message' => $kind === 'database' ? 'Database pool unavailable.' : 'Cache provider unavailable.'];
            }
            $start = hrtime(true);
            try {
                if ($kind === 'database') {
                    if ($provider instanceof ConnectionInterface) {
                        $provider->select('SELECT 1');
                    } else {
                        $provider->query('SELECT 1');
                    }
                } else {
                    $key = '__molecule_health_check__';
                    $provider->set($key, 1, ['ttl' => 5]);
                    $provider->get($key);
                    $provider->delete($key);
                }

                return ['status' => 'operational', 'latencyMs' => intdiv(hrtime(true) - $start, 1000000)];
            } catch (\Throwable $e) {
                return ['status' => 'down', 'latencyMs' => intdiv(hrtime(true) - $start, 1000000), 'message' => $e->getMessage()];
            }
        }, $category);
    }

    /** @param array<string,mixed> $options
     * @return array{name:string,category:string,check:callable} */
    public function createHttpCheck(string $url, array $options = []): array
    {
        $host = parse_url($url, PHP_URL_HOST);
        if (! $host || ! in_array(parse_url($url, PHP_URL_SCHEME), ['https', 'http'], true)) {
            throw new \InvalidArgumentException('Invalid URL');
        }

        return $this->createCustomCheck($options['name'] ?? $host, function () use ($url, $options): array {
            $start = hrtime(true);
            try {
                $status = ($this->http ?? new Client)->request('GET', $url, ['timeout' => max(1, $options['timeoutMs'] ?? 5000) / 1000, 'http_errors' => false])->getStatusCode();
                $latencyMs = intdiv(hrtime(true) - $start, 1000000);
                $ok = ($options['expectedStatus'] ?? 0) ? $status === $options['expectedStatus'] : $status >= 200 && $status < 300;
                if (! $ok) {
                    return ['status' => 'down', 'latencyMs' => $latencyMs, 'message' => "HTTP $status response."];
                }
                $threshold = $options['degradedThresholdMs'] ?? 0;
                if ($threshold && $latencyMs > $threshold) {
                    return ['status' => 'degraded', 'latencyMs' => $latencyMs, 'message' => "Response time {$latencyMs}ms exceeded threshold {$threshold}ms."];
                }

                return ['status' => 'operational', 'latencyMs' => $latencyMs];
            } catch (\Throwable $e) {
                $timeout = $e instanceof ConnectException && preg_match('/timed out|timeout|cURL error 28/i', $e->getMessage()) === 1;

                return ['status' => 'down', 'latencyMs' => intdiv(hrtime(true) - $start, 1000000), 'message' => $timeout ? 'Request timed out.' : $e->getMessage()];
            }
        }, $options['category'] ?? 'external');
    }
}
