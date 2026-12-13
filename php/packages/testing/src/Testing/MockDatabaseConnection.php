<?php

declare(strict_types=1);

namespace Molecule\Testing;

/**
 * Mock connection and transaction handle returned by `MockDatabase::connect()` / `transaction()`.
 */
final class MockDatabaseConnection
{
    public function __construct(private readonly MockDatabase $pool) {}

    /**
     * @param  list<mixed>|null  $values
     * @return array{rows:list<array<string,mixed>>,rowCount:int}
     */
    public function query(string $text, ?array $values = null): array
    {
        return $this->pool->query($text, $values);
    }

    public function release(): void {}

    public function commit(): void {}

    public function rollback(): void {}
}
