<?php

declare(strict_types=1);

namespace Molecule\Core;

interface VectorStore
{
    public string $name {get; }

    /** @param array{name:string,dimension:int,metric?:string} $params */
    public function createCollection(array $params): void;

    public function deleteCollection(string $name): void;

    /** @return list<string> */
    public function listCollections(): array;

    /** @param array{collection:string,records:list<array{id:string,embedding:list<float>,metadata?:array<string,mixed>,content?:string}>} $params */
    public function upsert(array $params): void;

    /** @param array{collection:string,embedding:list<float>,topK?:int,minScore?:float,filter?:list<array{field:string,operator:string,value:mixed}>} $params
     * @return list<array{record:array<string,mixed>,score:float}> */
    public function query(array $params): array;

    /** @param array{collection:string,ids:list<string>} $params
     * @return list<array<string,mixed>> */
    public function fetch(array $params): array;

    /** @param array{collection:string,ids:list<string>} $params */
    public function delete(array $params): void;
}
