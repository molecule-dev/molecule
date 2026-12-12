<?php

declare(strict_types=1);

namespace Molecule\Providers;

use DateTimeImmutable;
use DateTimeInterface;
use DateTimeZone;
use Molecule\Bonds;
use RuntimeException;

/** @phpstan-type Snapshot array{asOf:string, rates:array<string,float|int>,base?:string} */
abstract class RateProvider
{
    /** @var array<string,array{expires:float,snapshot:Snapshot}> */
    private array $memory = [];

    public function __construct(private readonly string $label, private readonly string $pivot, protected readonly int $cacheTtlMs = 3600000, private readonly ?Bonds $bonds = null) {}

    /** @return Snapshot */
    abstract protected function load(?string $date): array;

    /** @return Snapshot|null */
    protected function cached(string $key): ?array
    {
        if (($this->memory[$key]['expires'] ?? 0) > microtime(true)) {
            return $this->memory[$key]['snapshot'];
        }
        unset($this->memory[$key]);
        try {
            $remote = $this->bonds?->get('cache')?->get($this->prefix().$key);
            if (is_array($remote) && isset($remote['asOf'],$remote['rates'])) {
                $this->remember($key, $remote, false);

                return $remote;
            }
        } catch (\Throwable) {
        }

        return null;
    }

    private function prefix(): string
    {
        return 'molecule:fx-rates:'.strtolower($this->label).':';
    }

    /** @param Snapshot $snapshot */
    protected function remember(string $key, array $snapshot, bool $shared = true): void
    {
        if ($this->cacheTtlMs > 0) {
            $this->memory[$key] = ['expires' => microtime(true) + $this->cacheTtlMs / 1000, 'snapshot' => $snapshot];
        }
        if ($shared) {
            try {
                $this->bonds?->get('cache')?->set($this->prefix().$key, $snapshot, ['ttl' => max(1, intdiv($this->cacheTtlMs, 1000))]);
            } catch (\Throwable) {
            }
        }
    }

    /** @param array{asOf?:DateTimeInterface|string}|null $options
     * @return array{pivot:string,asOf:string,rates:array<string,float|int>} */
    public function getDailyRates(?array $options = null): array
    {
        $asOf = $options['asOf'] ?? null;
        $date = $asOf === null ? null : (is_string($asOf) ? new DateTimeImmutable($asOf) : DateTimeImmutable::createFromInterface($asOf))->setTimezone(new DateTimeZone('UTC'))->format('Y-m-d');
        $snapshot = $this->load($date);

        return ['pivot' => $snapshot['base'] ?? $this->pivot, 'asOf' => $snapshot['asOf'], 'rates' => $snapshot['rates']];
    }

    /** @param array{asOf?:DateTimeInterface|string}|null $options */
    public function getRate(string $from, string $to, ?array $options = null): float
    {
        $rates = $this->getDailyRates($options)['rates'];
        if ($from === $to) {
            return 1;
        }
        foreach (['source' => $from, 'target' => $to] as $role => $currency) {
            if (! isset($rates[$currency])) {
                throw new RuntimeException("$this->label snapshot does not include $role currency: $currency");
            }
        }

        return $rates[$to] / $rates[$from];
    }

    /** @param array{asOf?:DateTimeInterface|string}|null $options */
    public function convert(int $amountMinor, string $from, string $to, ?array $options = null): int
    {
        return (int) floor(0.5 + $amountMinor * $this->getRate($from, $to, $options));
    }

    /** @return list<string> */
    abstract public function listSupportedCurrencies(): array;
}
