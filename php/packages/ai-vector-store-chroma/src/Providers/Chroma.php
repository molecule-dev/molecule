<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\ClientInterface;
use Molecule\Core\VectorStore;

final class Chroma implements VectorStore
{
    public string $name {get => 'chroma'; }

    private readonly string $base;

    public function __construct(private readonly ClientInterface $http, string $url = 'http://localhost:8000', private readonly string $collectionPrefix = 'mol_', private readonly string $defaultMetric = 'cosine', string $tenant = 'default_tenant', string $database = 'default_database', #[\SensitiveParameter] private readonly ?string $apiKey = null)
    {
        $this->base = rtrim($url, '/').'/api/v2/tenants/'.rawurlencode($tenant).'/databases/'.rawurlencode($database).'/collections';
    }

    /** @param array<string,mixed>|null $data
     * @return array<mixed> */
    private function request(string $method, string $suffix = '', ?array $data = null): array
    {
        $options = ['timeout' => 30, 'allow_redirects' => false, 'http_errors' => false];
        if ($this->apiKey) {
            $options['headers'] = ['Authorization' => 'Bearer '.$this->apiKey];
        }
        if ($data !== null) {
            $options['json'] = $data;
        }
        try {
            $response = $this->http->request($method, $this->base.$suffix, $options);
        } catch (\Throwable) {
            throw new \RuntimeException('Chroma connection failed.');
        }
        if ($response->getStatusCode() >= 300) {
            throw new \RuntimeException('Chroma request failed ('.$response->getStatusCode().').');
        }
        $body = (string) $response->getBody();
        $result = $body === '' ? null : json_decode($body, true, flags: JSON_THROW_ON_ERROR);

        return is_array($result) ? $result : [];
    }

    public function createCollection(array $params): void
    {
        $metric = $params['metric'] ?? $this->defaultMetric;
        $space = match ($metric) {
            default => throw new \InvalidArgumentException('Unsupported distance metric.'),
            'cosine' => 'cosine','euclidean' => 'l2','inner_product' => 'ip'
        };
        $this->request('POST', '', ['name' => $this->collectionPrefix.$params['name'], 'metadata' => ['_mol_dimension' => $params['dimension'], '_mol_metric' => $metric, 'hnsw:space' => $space]]);
    }

    public function deleteCollection(string $name): void
    {
        $this->request('DELETE', '/'.rawurlencode($this->collectionPrefix.$name));
    }

    public function listCollections(): array
    {
        $result = [];
        foreach ($this->request('GET') as $c) {
            if (str_starts_with($c['name'], $this->collectionPrefix)) {
                $result[] = substr($c['name'], strlen($this->collectionPrefix));
            }
        }
        sort($result, SORT_STRING);

        return $result;
    }

    /** @return array<string,mixed> */
    private function collection(string $name): array
    {
        return $this->request('GET', '/'.rawurlencode($this->collectionPrefix.$name));
    }

    public function upsert(array $params): void
    {
        if (! $params['records']) {
            return;
        }
        $ids = $embeddings = $metadatas = [];
        foreach ($params['records'] as $record) {
            $ids[] = $record['id'];
            $embeddings[] = $record['embedding'];
            $meta = array_filter($record['metadata'] ?? [], is_scalar(...));
            if (isset($record['content'])) {
                $meta['_content'] = $record['content'];
            }
            $metadatas[] = (object) $meta;
        }
        $this->request('POST', '/'.$this->collection($params['collection'])['id'].'/upsert', compact('ids', 'embeddings', 'metadatas'));
    }

    /** @param array<string,mixed> $rows
     * @return array<string,mixed> */
    private static function record(array $rows, int $i): array
    {
        $r = ['id' => $rows['ids'][$i], 'embedding' => $rows['embeddings'][$i] ?? []];
        $metadata = $rows['metadatas'][$i] ?? [];
        if (isset($metadata['_content'])) {
            $r['content'] = $metadata['_content'];
        }
        unset($metadata['_content']);
        if ($metadata) {
            $r['metadata'] = $metadata;
        }

        return $r;
    }

    public function query(array $params): array
    {
        $c = $this->collection($params['collection']);
        $body = ['query_embeddings' => [$params['embedding']], 'n_results' => $params['topK'] ?? 10, 'include' => ['embeddings', 'metadatas', 'distances']];
        if (! empty($params['filter'])) {
            $where = [];
            foreach ($params['filter'] as $f) {
                if (! in_array($f['operator'], ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'in'], true)) {
                    throw new \InvalidArgumentException('Unsupported metadata filter.');
                }
                $where[] = [$f['field'] => ['$'.$f['operator'] => $f['value']]];
            }
            $body['where'] = count($where) === 1 ? $where[0] : ['$and' => $where];
        }
        $raw = $this->request('POST', '/'.$c['id'].'/query', $body);
        $rows = [];
        foreach (['ids', 'embeddings', 'metadatas', 'distances'] as $key) {
            $rows[$key] = $raw[$key][0] ?? [];
        }
        $result = [];
        foreach ($rows['ids'] as $i => $id) {
            $d = $rows['distances'][$i] ?? null;
            if ($d === null) {
                continue;
            }
            $score = match ($c['metadata']['_mol_metric'] ?? $this->defaultMetric) {
                default => throw new \InvalidArgumentException('Unsupported distance metric.'),
                'cosine' => 1 - $d,'euclidean' => 1 / (1 + $d),'inner_product' => -$d
            };
            if ($score >= ($params['minScore'] ?? -INF)) {
                $result[] = ['record' => self::record($rows, $i), 'score' => $score];
            }
        }

        return $result;
    }

    public function fetch(array $params): array
    {
        if (! $params['ids']) {
            return [];
        }
        $rows = $this->request('POST', '/'.$this->collection($params['collection'])['id'].'/get', ['ids' => $params['ids'], 'include' => ['embeddings', 'metadatas']]);
        $result = [];
        foreach ($rows['ids'] as $i => $id) {
            $result[] = self::record($rows, $i);
        }

        return $result;
    }

    public function delete(array $params): void
    {
        if ($params['ids']) {
            $this->request('POST', '/'.$this->collection($params['collection'])['id'].'/delete', ['ids' => $params['ids']]);
        }
    }
}
