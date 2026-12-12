<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\ClientInterface;
use Molecule\Core\SearchHttp;
use RangeException;
use RuntimeException;
use Throwable;

final readonly class Meilisearch extends SearchHttp
{
    public function __construct(ClientInterface $http, string $endpoint, #[\SensitiveParameter] string $apiKey, private int $taskTimeoutMs = 30000)
    {
        if ($taskTimeoutMs < 0) {
            throw new RangeException('Meilisearch task timeout cannot be negative');
        }
        parent::__construct($http, $endpoint, $apiKey);
    }

    protected function meili(): bool
    {
        return true;
    }

    /** @param array<string,mixed> $task */
    private function wait(array $task, bool $existing = false): void
    {
        $deadline = hrtime(true) + $this->taskTimeoutMs * 1000000;
        if (! is_int($task['taskUid'] ?? null)) {
            throw new RuntimeException('Meilisearch task request failed.');
        }
        do {
            try {
                $status = $this->request('GET', '/tasks/'.$task['taskUid']);
            } catch (Throwable) {
                throw new RuntimeException('Meilisearch task request failed.');
            }
            if ($status['status'] === 'succeeded') {
                return;
            }
            if ($status['status'] === 'failed' && $existing && ($status['error']['code'] ?? null) === 'index_already_exists') {
                return;
            }
            if (! in_array($status['status'], ['processing', 'enqueued'], true)) {
                throw new RuntimeException('Meilisearch did not complete its task.');
            }
            usleep(50000);
        } while (hrtime(true) < $deadline);
        throw new RuntimeException('Meilisearch task request failed.');
    }

    /** @param array<string,mixed>|null $schema */
    public function createIndex(string $name, ?array $schema = null): void
    {
        $path = $this->path($name);
        $this->wait($this->request('POST', '/indexes', ['json' => ['uid' => $name, 'primaryKey' => 'id']]), true);
        foreach (['searchable', 'filterable', 'sortable'] as $setting) {
            if (! empty($schema[$setting.'Fields'])) {
                $this->wait($this->request('PUT', "$path/settings/$setting-attributes", ['json' => $schema[$setting.'Fields']]));
            }
        }
    }

    public function deleteIndex(string $name): void
    {
        $this->wait($this->request('DELETE', $this->path($name)));
    }

    public function delete(string $name, string $id): void
    {
        $this->wait($this->request('DELETE', $this->document($name, $id)));
    }

    /** @param array<string,mixed> $document */
    public function index(string $name, string $id, array $document): void
    {
        $this->wait($this->request('POST', $this->path($name).'/documents?primaryKey=id', ['json' => [['id' => $id, ...$document]]]));
    }

    /** @param list<array{id:string,document:array<string,mixed>}> $documents
     * @return array{indexed:int,failed:int,errors:object} */
    public function bulkIndex(string $name, array $documents): array
    {
        $docs = array_map(static fn ($d) => ['id' => $d['id'], ...$d['document']], $documents);
        try {
            if ($docs) {
                $this->wait($this->request('POST', $this->path($name).'/documents?primaryKey=id', ['json' => $docs]));
            }

            return ['indexed' => count($docs), 'failed' => 0, 'errors' => new \stdClass];
        } catch (Throwable $e) {
            return ['indexed' => 0, 'failed' => count($docs), 'errors' => (object) array_fill_keys(array_column($documents, 'id'), $e->getMessage())];
        }
    }

    protected function execute(string $name, string $text, array $params, ?string $marker, int $page, int $perPage): array
    {
        $params += ['q' => $text, 'limit' => $perPage, 'offset' => ($page - 1) * $perPage, 'showRankingScore' => true];
        if ($marker) {
            $params += ['attributesToHighlight' => ['*'], 'highlightPreTag' => $marker.'[', 'highlightPostTag' => $marker.']'];
        }
        $response = $this->request('POST', $this->path($name).'/search', ['json' => $params]);
        $hits = [];
        foreach ($response['hits'] as $row) {
            $doc = array_diff_key($row, array_flip(['_formatted', '_matchesPosition', '_rankingScore', '_rankingScoreDetails', '_federation']));
            $hit = ['id' => (string) ($doc['id'] ?? ''), 'score' => $row['_rankingScore'] ?? 0, 'document' => $doc];
            if ($marker) {
                foreach ($row['_formatted'] ?? [] as $key => $value) {
                    if (is_string($value) && str_contains($value, $marker.'[')) {
                        $hit['highlights'][$key] = [$this->highlight($value, $marker)];
                    }
                }
            }
            $hits[] = $hit;
        }
        $result = ['hits' => $hits, 'total' => $response['estimatedTotalHits'] ?? count($hits)];
        if (isset($response['facetDistribution'])) {
            $facets = [];
            foreach ($response['facetDistribution'] as $field => $dist) {
                $facets[$field] = [];
                foreach ($dist as $value => $count) {
                    $facets[$field][] = ['value' => (string) $value, 'count' => $count];
                }
            }
            $result['facets'] = (object) $facets;
        }

        return $result;
    }

    /** @param array<string,mixed>|null $options
     * @return list<array{text:string,score:int|float}> */
    public function suggest(string $name, string $query, ?array $options = null): array
    {
        $params = ['q' => $query, 'showRankingScore' => true, 'limit' => $options['limit'] ?? 10];
        if (isset($options['fields'])) {
            $params['attributesToSearchOn'] = $options['fields'];
        }
        $response = $this->request('POST', $this->path($name).'/search', ['json' => $params]);
        $results = [];
        foreach ($response['hits'] as $hit) {
            $results[] = ['text' => $this->text($hit), 'score' => $hit['_rankingScore'] ?? 0];
        }

        return $results;
    }
}
