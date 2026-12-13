<?php

declare(strict_types=1);

namespace Molecule\Testing;

/**
 * In-memory mock database pool matching `@molecule/api-testing`'s `createMockDatabase`.
 */
final class MockDatabase
{
    /** @var list<array{text:string,values?:list<mixed>}> */
    public array $queries = [];

    /** @var array{rows:list<array<string,mixed>>,rowCount:int} */
    private array $nextResult = ['rows' => [], 'rowCount' => 0];

    /** @var list<array{rows:list<array<string,mixed>>,rowCount:int}> */
    private array $onceQueue = [];

    /** @param array{rows:list<array<string,mixed>>,rowCount:int} $result */
    public function setQueryResult(array $result): void
    {
        $this->nextResult = $result;
    }

    /** @param array{rows:list<array<string,mixed>>,rowCount:int} $result */
    public function setQueryResultOnce(array $result): void
    {
        $this->onceQueue[] = $result;
    }

    public function reset(): void
    {
        $this->queries = [];
        $this->nextResult = ['rows' => [], 'rowCount' => 0];
        $this->onceQueue = [];
    }

    /**
     * @param  list<mixed>|null  $values
     * @return array{rows:list<array<string,mixed>>,rowCount:int}
     */
    public function query(string $text, ?array $values = null): array
    {
        $entry = ['text' => $text];
        if ($values !== null) {
            $entry['values'] = $values;
        }
        $this->queries[] = $entry;
        if ($this->onceQueue !== []) {
            return array_shift($this->onceQueue);
        }

        return $this->nextResult;
    }

    public function connect(): MockDatabaseConnection
    {
        return new MockDatabaseConnection($this);
    }

    public function transaction(): MockDatabaseConnection
    {
        return new MockDatabaseConnection($this);
    }

    public function end(): void {}

    /** @return array{total:int,idle:int,waiting:int} */
    public function stats(): array
    {
        return ['total' => 1, 'idle' => 1, 'waiting' => 0];
    }
}
