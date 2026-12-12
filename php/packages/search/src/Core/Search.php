<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class Search extends Service
{
    protected function category(): string
    {
        return 'search';
    }

    protected function missing(): string
    {
        return "Search provider not configured. Bond one first using bond('search', provider).";
    }

    public function createIndex(mixed $name, mixed $schema = null): mixed
    {
        return $this->forward('createIndex', $name, $schema);
    }

    public function deleteIndex(mixed $name): mixed
    {
        return $this->forward('deleteIndex', $name);
    }

    public function index(mixed $indexName, mixed $id, mixed $document): mixed
    {
        return $this->forward('index', $indexName, $id, $document);
    }

    public function bulkIndex(mixed $indexName, mixed $documents): mixed
    {
        return $this->forward('bulkIndex', $indexName, $documents);
    }

    public function search(mixed $indexName, mixed $query): mixed
    {
        return $this->forward('search', $indexName, $query);
    }

    public function deleteDocument(mixed $indexName, mixed $id): mixed
    {
        return $this->forward('delete', $indexName, $id);
    }

    public function suggest(mixed $indexName, mixed $query, mixed $options = null): mixed
    {
        return $this->forward('suggest', $indexName, $query, $options);
    }

    public function getDocument(mixed $indexName, mixed $id): mixed
    {
        return $this->forward('getDocument', $indexName, $id);
    }
}
