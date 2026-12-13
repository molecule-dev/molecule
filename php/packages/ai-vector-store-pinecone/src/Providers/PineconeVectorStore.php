<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use Molecule\Core\VectorStore;
use RuntimeException;

final class PineconeVectorStore implements VectorStore
{
    public const string DEFAULT_CONTROL_URL = 'https://api.pinecone.io';

    public const int UPSERT_BATCH_SIZE = 100;

    private const string CONTENT_KEY = '_content';

    public string $name {
        get => 'pinecone';
    }

    private string $apiKey;

    private string $controlUrl;

    private string $cloud;

    private string $region;

    private string $indexPrefix;

    private string $defaultMetric;

    private bool $waitUntilReady;

    /** @var array<string,string> */
    private array $metricCache = [];

    /** @var array<string,string> */
    private array $hostCache = [];

    /** @param array<string,mixed> $config */
    public function __construct(array $config = [], private ClientInterface $http = new Client)
    {
        $this->apiKey = (string) ($config['apiKey'] ?? (getenv('PINECONE_API_KEY') ?: ''));
        $this->controlUrl = rtrim((string) ($config['controlUrl'] ?? self::DEFAULT_CONTROL_URL), '/');
        $this->cloud = (string) ($config['cloud'] ?? 'aws');
        $this->region = (string) ($config['region'] ?? 'us-east-1');
        $this->indexPrefix = (string) ($config['indexPrefix'] ?? 'mol-');
        $this->defaultMetric = (string) ($config['defaultMetric'] ?? 'cosine');
        $this->waitUntilReady = ($config['waitUntilReady'] ?? true) !== false;
        if (is_array($config['hosts'] ?? null)) {
            foreach ($config['hosts'] as $k => $v) {
                if (is_string($k) && is_string($v)) {
                    $this->hostCache[$k] = rtrim($v, '/');
                }
            }
        }
    }

    public function createCollection(array $params): void
    {
        $name = (string) $params['name'];
        $metric = (string) ($params['metric'] ?? $this->defaultMetric);
        $indexName = $this->indexName($name);
        $data = $this->request('POST', $this->controlUrl.'/indexes', [
            'name' => $indexName,
            'dimension' => (int) $params['dimension'],
            'metric' => self::toPineconeMetric($metric),
            'spec' => [
                'serverless' => [
                    'cloud' => $this->cloud,
                    'region' => $this->region,
                ],
            ],
        ]);
        if (is_string($data['host'] ?? null) && $data['host'] !== '') {
            $this->hostCache[$name] = self::normalizeHost($data['host']);
        }
        $this->metricCache[$name] = $metric;
        if ($this->waitUntilReady && ! (($data['status']['ready'] ?? false) === true)) {
            $desc = $this->request('GET', $this->controlUrl.'/indexes/'.rawurlencode($indexName));
            if (is_string($desc['host'] ?? null) && $desc['host'] !== '') {
                $this->hostCache[$name] = self::normalizeHost($desc['host']);
            }
        }
    }

    public function deleteCollection(string $name): void
    {
        $this->request('DELETE', $this->controlUrl.'/indexes/'.rawurlencode($this->indexName($name)));
        unset($this->metricCache[$name], $this->hostCache[$name]);
    }

    public function listCollections(): array
    {
        $data = $this->request('GET', $this->controlUrl.'/indexes');
        $names = [];
        foreach (is_array($data['indexes'] ?? null) ? $data['indexes'] : [] as $idx) {
            if (! is_array($idx) || ! is_string($idx['name'] ?? null)) {
                continue;
            }
            if (str_starts_with($idx['name'], $this->indexPrefix)) {
                $names[] = substr($idx['name'], strlen($this->indexPrefix));
            }
        }
        sort($names, SORT_STRING);

        return $names;
    }

    public function upsert(array $params): void
    {
        $records = $params['records'];
        if ($records === []) {
            return;
        }
        $host = $this->resolveHost($params['collection']);
        $vectors = [];
        foreach ($records as $record) {
            $meta = is_array($record['metadata'] ?? null) ? $record['metadata'] : [];
            if (array_key_exists('content', $record)) {
                $meta[self::CONTENT_KEY] = $record['content'];
            }
            $row = [
                'id' => $record['id'],
                'values' => $record['embedding'],
            ];
            if ($meta !== []) {
                $row['metadata'] = $meta;
            }
            $vectors[] = $row;
        }
        foreach (array_chunk($vectors, self::UPSERT_BATCH_SIZE) as $batch) {
            $this->request('POST', $host.'/vectors/upsert', ['vectors' => $batch, 'namespace' => '__default__']);
        }
    }

    public function query(array $params): array
    {
        $collection = $params['collection'];
        $host = $this->resolveHost($collection);
        $metric = $this->resolveMetric($collection);
        $body = [
            'namespace' => '__default__',
            'vector' => $params['embedding'],
            'topK' => (int) ($params['topK'] ?? 10),
            'includeMetadata' => true,
            'includeValues' => true,
        ];
        if (! empty($params['filter'])) {
            $body['filter'] = self::buildFilter($params['filter']);
        }
        $data = $this->request('POST', $host.'/query', $body);
        $results = [];
        $minScore = isset($params['minScore']) ? (float) $params['minScore'] : null;
        foreach (is_array($data['matches'] ?? null) ? $data['matches'] : [] as $match) {
            if (! is_array($match)) {
                continue;
            }
            $score = self::normalizeScore((float) ($match['score'] ?? 0.0), $metric);
            if ($minScore !== null && $score < $minScore) {
                continue;
            }
            $meta = is_array($match['metadata'] ?? null) ? $match['metadata'] : [];
            $content = is_string($meta[self::CONTENT_KEY] ?? null) ? $meta[self::CONTENT_KEY] : null;
            unset($meta[self::CONTENT_KEY]);
            $rec = [
                'id' => (string) ($match['id'] ?? ''),
                'embedding' => is_array($match['values'] ?? null) ? array_values($match['values']) : [],
            ];
            if ($meta !== []) {
                $rec['metadata'] = $meta;
            }
            if ($content !== null) {
                $rec['content'] = $content;
            }
            $results[] = ['record' => $rec, 'score' => $score];
        }

        return $results;
    }

    public function fetch(array $params): array
    {
        $ids = $params['ids'];
        if ($ids === []) {
            return [];
        }
        $host = $this->resolveHost($params['collection']);
        $query = implode('&', array_map(static fn (string $id): string => 'ids='.rawurlencode($id), $ids)).'&namespace=__default__';
        $data = $this->request('GET', $host.'/vectors/fetch?'.$query);
        $vectors = is_array($data['vectors'] ?? null) ? $data['vectors'] : (is_array($data['records'] ?? null) ? $data['records'] : []);
        $out = [];
        foreach ($vectors as $record) {
            if (! is_array($record)) {
                continue;
            }
            $meta = is_array($record['metadata'] ?? null) ? $record['metadata'] : [];
            $content = is_string($meta[self::CONTENT_KEY] ?? null) ? $meta[self::CONTENT_KEY] : null;
            unset($meta[self::CONTENT_KEY]);
            $rec = [
                'id' => (string) ($record['id'] ?? ''),
                'embedding' => is_array($record['values'] ?? null) ? array_values($record['values']) : [],
            ];
            if ($meta !== []) {
                $rec['metadata'] = $meta;
            }
            if ($content !== null) {
                $rec['content'] = $content;
            }
            $out[] = $rec;
        }

        return $out;
    }

    public function delete(array $params): void
    {
        $ids = $params['ids'];
        if ($ids === []) {
            return;
        }
        $host = $this->resolveHost($params['collection']);
        $this->request('POST', $host.'/vectors/delete', ['ids' => $ids, 'namespace' => '__default__']);
    }

    /**
     * @param  list<array{field:string,operator:string,value:mixed}>  $filters
     * @return array<string,mixed>
     */
    public static function buildFilter(array $filters): array
    {
        $opMap = [
            'eq' => '$eq',
            'ne' => '$ne',
            'gt' => '$gt',
            'gte' => '$gte',
            'lt' => '$lt',
            'lte' => '$lte',
            'in' => '$in',
        ];
        $conditions = [];
        foreach ($filters as $f) {
            $op = $opMap[$f['operator']] ?? throw new RuntimeException('Unsupported filter operator: "'.$f['operator'].'"');
            $conditions[] = [$f['field'] => [$op => $f['value']]];
        }

        return count($conditions) === 1 ? $conditions[0] : ['$and' => $conditions];
    }

    public static function normalizeScore(float $score, string $metric): float
    {
        return match ($metric) {
            'euclidean' => 1.0 / (1.0 + $score),
            default => $score,
        };
    }

    public static function toPineconeMetric(string $metric): string
    {
        return $metric === 'inner_product' ? 'dotproduct' : $metric;
    }

    public static function fromPineconeMetric(string $metric): string
    {
        return $metric === 'dotproduct' ? 'inner_product' : $metric;
    }

    private function indexName(string $collection): string
    {
        return $this->indexPrefix.$collection;
    }

    private function resolveHost(string $collection): string
    {
        if (isset($this->hostCache[$collection])) {
            return $this->hostCache[$collection];
        }
        $this->describeAndCache($collection);

        return $this->hostCache[$collection] ?? throw new RuntimeException("Pinecone index host not found for collection \"{$collection}\"");
    }

    private function resolveMetric(string $collection): string
    {
        if (isset($this->metricCache[$collection])) {
            return $this->metricCache[$collection];
        }
        $this->describeAndCache($collection);

        return $this->metricCache[$collection] ?? $this->defaultMetric;
    }

    private function describeAndCache(string $collection): void
    {
        $desc = $this->request('GET', $this->controlUrl.'/indexes/'.rawurlencode($this->indexName($collection)));
        if (is_string($desc['metric'] ?? null)) {
            $this->metricCache[$collection] = self::fromPineconeMetric($desc['metric']);
        }
        if (is_string($desc['host'] ?? null) && $desc['host'] !== '') {
            $this->hostCache[$collection] = self::normalizeHost($desc['host']);
        }
    }

    private static function normalizeHost(string $host): string
    {
        $trimmed = rtrim($host, '/');

        return preg_match('/^https?:\/\//i', $trimmed) === 1 ? $trimmed : 'https://'.$trimmed;
    }

    /**
     * @param  array<string,mixed>|null  $body
     * @return array<string,mixed>
     */
    private function request(string $method, string $url, ?array $body = null): array
    {
        $options = [
            'headers' => [
                'Api-Key' => $this->apiKey,
                'Content-Type' => 'application/json',
                'X-Pinecone-API-Version' => '2025-04',
            ],
            'http_errors' => false,
        ];
        if ($body !== null) {
            $options['json'] = $body;
        }
        $response = $this->http->request($method, $url, $options);
        $status = $response->getStatusCode();
        $raw = (string) $response->getBody();
        if ($status < 200 || $status >= 300) {
            throw new RuntimeException("Pinecone API error ({$status}): {$raw}", $status);
        }
        if (trim($raw) === '') {
            return [];
        }
        $decoded = json_decode($raw, true, flags: JSON_THROW_ON_ERROR);

        return is_array($decoded) ? $decoded : [];
    }
}
