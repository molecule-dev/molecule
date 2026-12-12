<?php

declare(strict_types=1);

namespace Molecule\Core;

use Illuminate\Database\Connection;
use LogicException;
use Molecule\Bonds;

final readonly class Database
{
    public function __construct(private Bonds $bonds)
    {
        $bonds->expectBond('database');
        $bonds->expectBond('datastore');
    }

    public function setPool(Connection $pool): void
    {
        $this->bonds->bond('database', $pool);
    }

    public function hasPool(): bool
    {
        return $this->bonds->isBonded('database');
    }

    public function getPool(): Connection
    {
        $db = $this->bonds->get('database');
        if (! $db instanceof Connection) {
            throw new LogicException('Database pool not configured. Call setPool() first.');
        }

        return $db;
    }

    public function setStore(DataStore $store): void
    {
        $this->bonds->bond('datastore', $store);
    }

    public function hasStore(): bool
    {
        return $this->bonds->isBonded('datastore');
    }

    public function getStore(): DataStore
    {
        $store = $this->bonds->get('datastore');
        if (! $store instanceof DataStore) {
            throw new LogicException('DataStore not configured. Call setStore() first.');
        }

        return $store;
    }

    public function connect(): Connection
    {
        return $this->getPool();
    }

    public function end(): void
    {
        $this->getPool()->disconnect();
    }

    /** @param list<mixed> $values
     * @return array{rows:list<array<string,mixed>>,rowCount:int} */
    public function query(string $sql, array $values = []): array
    {
        $db = $this->getPool();
        $statement = $db->getPdo()->prepare($sql);
        $db->bindValues($statement, $db->prepareBindings($values));
        $statement->execute();
        $rows = $statement->columnCount() ? array_values($statement->fetchAll(\PDO::FETCH_ASSOC)) : [];

        return ['rows' => $rows, 'rowCount' => $statement->columnCount() ? count($rows) : $statement->rowCount()];
    }

    /** @template T
     * @param callable(self):T $work
     * @return T */
    public function transaction(callable $work): mixed
    {
        return $this->getPool()->transaction(fn () => $work($this));
    }
}
