<?php

declare(strict_types=1);

namespace Molecule\Testing;

use DateTimeImmutable;
use DateTimeZone;
use Molecule\Contracts\LogWriter;

/**
 * In-memory mock logger matching `@molecule/api-testing`'s `createMockLogger`.
 */
final class MockLogger implements LogWriter
{
    /** @var list<array{level:string,message:string,args:list<mixed>,timestamp:string}> */
    public array $logs = [];

    public function reset(): void
    {
        $this->logs = [];
    }

    /** @return list<array{level:string,message:string,args:list<mixed>,timestamp:string}> */
    public function getLogsByLevel(string $level): array
    {
        return array_values(array_filter($this->logs, static fn (array $l): bool => $l['level'] === $level));
    }

    public function trace(mixed ...$args): void
    {
        $this->record('trace', $args);
    }

    public function debug(mixed ...$args): void
    {
        $this->record('debug', $args);
    }

    public function info(mixed ...$args): void
    {
        $this->record('info', $args);
    }

    public function warn(mixed ...$args): void
    {
        $this->record('warn', $args);
    }

    public function error(mixed ...$args): void
    {
        $this->record('error', $args);
    }

    public function setLevel(string $level): void {}

    public function getLevel(): string
    {
        return 'trace';
    }

    /** @param array<int|string,mixed> $args */
    private function record(string $level, array $args): void
    {
        $list = array_values($args);
        $message = isset($list[0]) ? (string) $list[0] : '';
        $extra = array_slice($list, 1);
        $this->logs[] = [
            'level' => $level,
            'message' => $message,
            'args' => $extra,
            'timestamp' => (new DateTimeImmutable('now', new DateTimeZone('UTC')))->format('Y-m-d\TH:i:s.v\Z'),
        ];
    }
}
