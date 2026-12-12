<?php

declare(strict_types=1);

namespace Molecule\Core;

interface DataStore
{
    /** @return array<string,mixed>|null */
    public function findById(string $table, string|int $id): ?array;

    /** @param array<mixed> $where
     * @return array<string,mixed>|null */
    public function findOne(string $table, array $where): ?array;

    /** @param array<mixed> $options
     * @return list<array<string,mixed>> */
    public function findMany(string $table, array $options = []): array;

    /** @param array<mixed> $where */
    public function count(string $table, array $where = []): int;

    /** @param array<string,mixed> $data
     * @return array{data:array<string,mixed>|null,affected:int} */
    public function create(string $table, array $data): array;

    /** @param array<string,mixed> $data
     * @return array{data:array<string,mixed>|null,affected:int} */
    public function updateById(string $table, string|int $id, array $data): array;

    /** @param array<mixed> $where
     * @param array<string,mixed> $data
     * @return array{data:null,affected:int} */
    public function updateMany(string $table, array $where, array $data): array;

    /** @return array{data:null,affected:int} */
    public function deleteById(string $table, string|int $id): array;

    /** @param array<mixed> $where
     * @return array{data:null,affected:int} */
    public function deleteMany(string $table, array $where): array;
}
