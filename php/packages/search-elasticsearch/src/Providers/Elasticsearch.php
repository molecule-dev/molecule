<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use GuzzleHttp\Exception\ConnectException;
use GuzzleHttp\Exception\TransferException;
use RangeException;
use RuntimeException;

/**
 * Elasticsearch/OpenSearch REST search provider matching `@molecule/api-search-elasticsearch`.
 */
final readonly class Elasticsearch
{
    /** @var array<string,array{type:string}> */
    private const array FIELD_TYPE_MAP = [
        'text' => ['type' => 'text'],
        'keyword' => ['type' => 'keyword'],
        'number' => ['type' => 'double'],
        'boolean' => ['type' => 'boolean'],
        'date' => ['type' => 'date'],
        'geo' => ['type' => 'geo_point'],
    ];

    private string $node;

    private ?string $apiKey;

    private ?string $username;

    private ?string $password;

    private float $timeoutSeconds;

    private ?string $indexPrefix;

    private ClientInterface $http;

    /**
     * @param  array{
     *   node?:string,
     *   apiKey?:string,
     *   username?:string,
     *   password?:string,
     *   requestTimeout?:int,
     *   maxRetries?:int,
     *   indexPrefix?:string
     * }  $options
     */
    public function __construct(array $options = [], ?ClientInterface $http = null)
    {
        $envNode = getenv('ELASTICSEARCH_URL');
        $envKey = getenv('ELASTICSEARCH_API_KEY');
        $envUser = getenv('ELASTICSEARCH_USERNAME');
        $envPass = getenv('ELASTICSEARCH_PASSWORD');

        $this->node = rtrim($options['node'] ?? (is_string($envNode) && $envNode !== '' ? $envNode : 'http://localhost:9200'), '/');
        $this->apiKey = $options['apiKey'] ?? (is_string($envKey) && $envKey !== '' ? $envKey : null);
        $this->username = $options['username'] ?? (is_string($envUser) && $envUser !== '' ? $envUser : null);
        $this->password = $options['password'] ?? (is_string($envPass) && $envPass !== '' ? $envPass : null);
        $this->timeoutSeconds = ($options['requestTimeout'] ?? 30000) / 1000;
        $this->indexPrefix = isset($options['indexPrefix']) && $options['indexPrefix'] !== '' ? $options['indexPrefix'] : null;
        $this->http = $http ?? new Client;
    }

    /**
     * @param  array{fields:array<string,string>,searchableFields?:list<string>,filterableFields?:list<string>,sortableFields?:list<string>}|null  $schema
     */
    public function createIndex(string $name, ?array $schema = null): void
    {
        $indexName = $this->resolveIndex($name);
        $body = [];

        if ($schema !== null) {
            $filterable = array_flip($schema['filterableFields'] ?? []);
            foreach ($schema['fields'] as $field => $type) {
                if ($type === 'text' && isset($filterable[$field])) {
                    throw new RuntimeException(
                        "createIndex('{$name}'): field '{$field}' is declared type 'text' AND listed in ".
                        "filterableFields. Elasticsearch 'term' filters against a text-analyzed field ".
                        'match ZERO documents with no error — this is an ES mapping mismatch, not a bug '.
                        "in your filter. Fix: change '{$field}' to type 'keyword' in the schema if you ".
                        'only need exact-match filtering, or use two fields — one `text` field for full-'.
                        'text search and a separate `keyword` field for filtering.',
                    );
                }
            }

            $properties = [];
            foreach ($schema['fields'] as $field => $type) {
                $properties[$field] = self::FIELD_TYPE_MAP[$type] ?? ['type' => 'text'];
            }
            $body['mappings'] = ['properties' => $properties];
        }

        $res = $this->request('PUT', '/'.rawurlencode($indexName), [
            'body' => json_encode($body === [] ? (object) [] : $body, JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR),
        ], allowAlreadyExists: true);
        unset($res);
    }

    public function deleteIndex(string $name): void
    {
        $indexName = $this->resolveIndex($name);
        $this->request('DELETE', '/'.rawurlencode($indexName));
    }

    /** @param array<string,mixed> $document */
    public function index(string $indexName, string $id, array $document): void
    {
        $resolved = $this->resolveIndex($indexName);
        $this->request('PUT', '/'.rawurlencode($resolved).'/_doc/'.rawurlencode($id).'?refresh=wait_for', [
            'body' => json_encode($document, JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR),
        ]);
    }

    /**
     * @param  list<array{id:string,document:array<string,mixed>}>  $documents
     * @return array{indexed:int,failed:int,errors:array<string,string>}
     */
    public function bulkIndex(string $indexName, array $documents): array
    {
        $resolved = $this->resolveIndex($indexName);
        if ($documents === []) {
            return ['indexed' => 0, 'failed' => 0, 'errors' => []];
        }

        $lines = [];
        foreach ($documents as $doc) {
            $lines[] = json_encode(['index' => ['_index' => $resolved, '_id' => $doc['id']]], JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR);
            $lines[] = json_encode($doc['document'], JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR);
        }
        $ndjson = implode("\n", $lines)."\n";

        $response = $this->request('POST', '/_bulk?refresh=wait_for', [
            'headers' => ['Content-Type' => 'application/x-ndjson'],
            'body' => $ndjson,
        ]);

        $items = $response['items'] ?? null;
        if (! is_array($items) || count($items) !== count($documents)) {
            throw new RuntimeException('Elasticsearch returned incomplete bulk results.');
        }

        $errors = [];
        $failed = 0;
        foreach ($items as $i => $item) {
            if (is_array($item) && isset($item['index']['error'])) {
                $failed++;
                $errors[$documents[$i]['id']] = 'Elasticsearch rejected the document.';
            }
        }

        return [
            'indexed' => count($documents) - $failed,
            'failed' => $failed,
            'errors' => $errors,
        ];
    }

    /**
     * @param  array{
     *   text:string,
     *   filters?:array<string,mixed>,
     *   sort?:list<array{field:string,direction:string}>,
     *   page?:int,
     *   perPage?:int,
     *   highlight?:bool,
     *   facets?:list<string>
     * }  $query
     * @return array{
     *   hits:list<array{id:string,score:int|float,document:array<string,mixed>,highlights?:array<string,list<string>>}>,
     *   total:int,
     *   page:int,
     *   perPage:int,
     *   processingTimeMs:int,
     *   facets?:array<string,list<array{value:string,count:int}>>
     * }
     */
    public function search(string $indexName, array $query): array
    {
        $resolved = $this->resolveIndex($indexName);
        $page = $query['page'] ?? 1;
        $perPage = $query['perPage'] ?? 20;
        if ($page < 1 || $perPage < 0) {
            throw new RangeException('Invalid search page or perPage');
        }
        $from = ($page - 1) * $perPage;
        $start = hrtime(true);

        $isBrowseMode = trim($query['text']) === '';
        $boolQuery = [
            'must' => [
                $isBrowseMode
                    ? ['match_all' => (object) []]
                    : ['multi_match' => ['query' => $query['text'], 'type' => 'best_fields']],
            ],
        ];

        if (isset($query['filters']) && $query['filters'] !== []) {
            $filters = [];
            foreach ($query['filters'] as $field => $value) {
                $filters[] = ['term' => [(string) $field => ['value' => $value]]];
            }
            $boolQuery['filter'] = $filters;
        }

        $body = [
            'query' => ['bool' => $boolQuery],
            'from' => $from,
            'size' => $perPage,
            'track_total_hits' => true,
        ];

        if (! empty($query['sort'])) {
            $body['sort'] = array_map(
                static fn (array $s): array => [$s['field'] => ['order' => $s['direction']]],
                $query['sort'],
            );
        }

        if (! empty($query['highlight']) && ! $isBrowseMode) {
            $body['highlight'] = [
                'fields' => ['*' => (object) []],
                'pre_tags' => ['<em>'],
                'post_tags' => ['</em>'],
                'encoder' => 'html',
            ];
        }

        if (! empty($query['facets'])) {
            $aggs = [];
            foreach ($query['facets'] as $facet) {
                $aggs[$facet] = ['terms' => ['field' => $facet, 'size' => 100]];
            }
            $body['aggs'] = $aggs;
        }

        $response = $this->request('POST', '/'.rawurlencode($resolved).'/_search', [
            'body' => json_encode($body, JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR),
        ]);

        $processingTimeMs = (int) ((hrtime(true) - $start) / 1000000);
        $rawTotal = $response['hits']['total'] ?? 0;
        $total = is_int($rawTotal) ? $rawTotal : (is_array($rawTotal) && isset($rawTotal['value']) ? (int) $rawTotal['value'] : 0);

        $hits = [];
        foreach (($response['hits']['hits'] ?? []) as $hit) {
            if (! is_array($hit)) {
                continue;
            }
            $entry = [
                'id' => (string) ($hit['_id'] ?? ''),
                'score' => is_numeric($hit['_score'] ?? null) ? ($hit['_score'] + 0) : 0,
                'document' => is_array($hit['_source'] ?? null) ? $hit['_source'] : [],
            ];
            if (isset($hit['highlight']) && is_array($hit['highlight'])) {
                $entry['highlights'] = $hit['highlight'];
            }
            $hits[] = $entry;
        }

        $facets = [];
        if (! empty($query['facets']) && isset($response['aggregations']) && is_array($response['aggregations'])) {
            foreach ($query['facets'] as $facetName) {
                $agg = $response['aggregations'][$facetName] ?? null;
                if (is_array($agg) && isset($agg['buckets']) && is_array($agg['buckets'])) {
                    $buckets = [];
                    foreach ($agg['buckets'] as $b) {
                        if (is_array($b)) {
                            $buckets[] = [
                                'value' => (string) ($b['key'] ?? ''),
                                'count' => (int) ($b['doc_count'] ?? 0),
                            ];
                        }
                    }
                    $facets[$facetName] = $buckets;
                }
            }
        }

        $result = [
            'hits' => $hits,
            'total' => $total,
            'page' => $page,
            'perPage' => $perPage,
            'processingTimeMs' => $processingTimeMs,
        ];
        if ($facets !== []) {
            $result['facets'] = $facets;
        }

        return $result;
    }

    public function delete(string $indexName, string $id): void
    {
        $resolved = $this->resolveIndex($indexName);
        $this->request('DELETE', '/'.rawurlencode($resolved).'/_doc/'.rawurlencode($id).'?refresh=wait_for');
    }

    /**
     * @param  array{limit?:int,fuzzy?:bool,fields?:list<string>}|null  $options
     * @return list<array{text:string,score:int|float}>
     */
    public function suggest(string $indexName, string $query, ?array $options = null): array
    {
        $resolved = $this->resolveIndex($indexName);
        $limit = $options['limit'] ?? 10;
        $multiMatch = ! empty($options['fuzzy'])
            ? ['query' => $query, 'fuzziness' => 'AUTO']
            : ['query' => $query, 'type' => 'phrase_prefix'];
        if (isset($options['fields'])) {
            $multiMatch['fields'] = $options['fields'];
        }

        $response = $this->request('POST', '/'.rawurlencode($resolved).'/_search', [
            'body' => json_encode([
                'query' => ['multi_match' => $multiMatch],
                'size' => $limit,
            ], JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR),
        ]);

        $suggestions = [];
        foreach (($response['hits']['hits'] ?? []) as $hit) {
            if (! is_array($hit)) {
                continue;
            }
            $source = is_array($hit['_source'] ?? null) ? $hit['_source'] : [];
            $suggestions[] = [
                'text' => self::getFirstTextField($source),
                'score' => is_numeric($hit['_score'] ?? null) ? ($hit['_score'] + 0) : 0,
            ];
        }

        return $suggestions;
    }

    /** @return array<string,mixed>|null */
    public function getDocument(string $indexName, string $id): ?array
    {
        $resolved = $this->resolveIndex($indexName);
        $response = $this->request('GET', '/'.rawurlencode($resolved).'/_doc/'.rawurlencode($id), allowMissing: true);
        if ($response === null) {
            return null;
        }

        return is_array($response['_source'] ?? null) ? $response['_source'] : null;
    }

    private function resolveIndex(string $name): string
    {
        return $this->indexPrefix !== null ? "{$this->indexPrefix}-{$name}" : $name;
    }

    /**
     * @param  array<string,mixed>  $options
     * @return array<string,mixed>|null
     */
    private function request(string $method, string $path, array $options = [], bool $allowMissing = false, bool $allowAlreadyExists = false): ?array
    {
        $headers = [
            'Accept' => 'application/json',
            'Content-Type' => 'application/json',
        ];
        if ($this->apiKey !== null) {
            $headers['Authorization'] = 'ApiKey '.$this->apiKey;
        } elseif ($this->username !== null && $this->password !== null) {
            $headers['Authorization'] = 'Basic '.base64_encode("{$this->username}:{$this->password}");
        }
        if (isset($options['headers']) && is_array($options['headers'])) {
            $headers = array_merge($headers, $options['headers']);
        }
        $options['headers'] = $headers;
        $options['http_errors'] = false;
        $options['timeout'] = $this->timeoutSeconds;

        try {
            $response = $this->http->request($method, $this->node.$path, $options);
        } catch (ConnectException|TransferException) {
            throw new RuntimeException(
                'Cannot reach Elasticsearch. Check ELASTICSEARCH_URL and that the cluster is running and '.
                'reachable. If the cluster requires auth, also check ELASTICSEARCH_API_KEY or '.
                'ELASTICSEARCH_USERNAME/ELASTICSEARCH_PASSWORD.',
            );
        }

        $status = $response->getStatusCode();
        $rawBody = (string) $response->getBody();
        $decoded = $rawBody !== '' ? json_decode($rawBody, true) : [];

        if ($status === 404 && $allowMissing) {
            return null;
        }
        if ($status === 400 && $allowAlreadyExists && is_array($decoded) && ($decoded['error']['type'] ?? null) === 'resource_already_exists_exception') {
            return [];
        }
        if ($status === 401 || $status === 403) {
            throw new RuntimeException(
                "Elasticsearch rejected the request as unauthorized (HTTP {$status}). Check ".
                'ELASTICSEARCH_API_KEY or ELASTICSEARCH_USERNAME/ELASTICSEARCH_PASSWORD.',
            );
        }
        if ($status < 200 || $status >= 300) {
            $reason = is_array($decoded) && is_string($decoded['error']['reason'] ?? null)
                ? $decoded['error']['reason']
                : "HTTP {$status}";
            throw new RuntimeException("Elasticsearch request failed: {$reason}");
        }

        return is_array($decoded) ? $decoded : [];
    }

    /** @param array<string,mixed> $source */
    private static function getFirstTextField(array $source): string
    {
        foreach ($source as $value) {
            if (is_string($value)) {
                return $value;
            }
        }

        return '';
    }
}
