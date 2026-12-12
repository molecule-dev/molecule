<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\SearchHttp;
use RuntimeException;

final readonly class Typesense extends SearchHttp
{
    // Node rounds Typesense's uint64 score to a double, then emits its shortest decimal.
    private static function score(int|float $value): int|float
    {
        if ($value < 9007199254740992) {
            return $value;
        }
        $short = json_encode((float) $value, JSON_THROW_ON_ERROR);
        if (preg_match('/^(\d)(?:\.(\d+))?e\+(\d+)$/iD', $short, $parts)) {
            $digits = str_pad($parts[1].rtrim($parts[2], '0'), (int) $parts[3] + 1, '0');
            $decimal = filter_var($digits, FILTER_VALIDATE_INT);
            if (is_int($decimal)) {
                return $decimal;
            }
        }

        return $value;
    }

    protected function meili(): bool
    {
        return false;
    }

    /** @param array<string,mixed>|null $schema */
    public function createIndex(string $name, ?array $schema = null): void
    {
        $this->path($name);
        $fields = [];
        $map = ['text' => 'string*', 'keyword' => 'string', 'number' => 'float', 'boolean' => 'bool', 'date' => 'int64', 'geo' => 'geopoint'];
        if ($schema === null) {
            $fields[] = ['name' => '.*', 'type' => 'auto'];
        }
        foreach ($schema['fields'] ?? [] as $key => $type) {
            $field = ['name' => $key, 'type' => $map[$type] ?? 'string', 'facet' => in_array($key, $schema['filterableFields'] ?? [], true), 'sort' => in_array($key, $schema['sortableFields'] ?? [], true)];
            if ($type === 'text') {
                $field['optional'] = true;
            }
            $fields[] = $field;
        }
        $this->request('POST', '/collections', ['json' => ['name' => $name, 'fields' => $fields, 'enable_nested_fields' => true]], existing: true);
    }

    public function deleteIndex(string $name): void
    {
        $this->request('DELETE', $this->path($name));
    }

    public function delete(string $name, string $id): void
    {
        $this->request('DELETE', $this->document($name, $id));
    }

    /** @param array<string,mixed> $document */
    public function index(string $name, string $id, array $document): void
    {
        $this->request('POST', $this->path($name).'/documents?action=upsert', ['json' => ['id' => $id, ...$document]]);
    }

    /** @param list<array{id:string,document:array<string,mixed>}> $documents
     * @return array{indexed:int,failed:int,errors:object} */
    public function bulkIndex(string $name, array $documents): array
    {
        $docs = array_map(static fn ($d) => json_encode(['id' => $d['id'], ...$d['document']], JSON_THROW_ON_ERROR), $documents);
        $rows = $docs ? $this->request('POST', $this->path($name).'/documents/import', ['query' => ['action' => 'upsert'], 'body' => implode("\n", $docs)])['rows'] : [];
        if (count($rows) !== count($docs)) {
            throw new RuntimeException('Typesense returned an incomplete import response.');
        }
        $failed = 0;
        $errors = [];
        foreach ($rows as $i => $row) {
            if (! $row['success']) {
                $failed++;
                $errors[$documents[$i]['id']] = 'Typesense rejected the document.';
            }
        }

        return ['indexed' => count($docs) - $failed, 'failed' => $failed, 'errors' => (object) $errors];
    }

    protected function execute(string $name, string $text, array $params, ?string $marker, int $page, int $perPage): array
    {
        $path = $this->path($name).'/documents/search';
        $params += ['q' => trim($text) === '' ? '*' : $text, 'query_by' => '*'];
        if ($marker) {
            $params += ['highlight_full_fields' => '*', 'highlight_start_tag' => $marker.'[', 'highlight_end_tag' => $marker.']'];
        }
        $offset = ($page - 1) * $perPage;
        $response = $this->request('GET', $path, ['query' => $params + ($perPage > 250 ? ['offset' => $offset, 'limit' => 250] : ['page' => $page, 'per_page' => $perPage])]);
        $rows = $response['hits'] ?? [];
        $total = $response['found'] ?? 0;
        for ($i = 250; $i < $perPage && $offset + $i < $total && count($rows) === $i; $i += 250) {
            $next = $this->request('GET', $path, ['query' => $params + ['offset' => $offset + $i, 'limit' => min(250, $perPage - $i)]]);
            array_push($rows, ...($next['hits'] ?? []));
        }
        $hits = [];
        foreach ($rows as $row) {
            $doc = $row['document'] ?? [];
            $id = (string) ($doc['id'] ?? '');
            unset($doc['id']);
            $hit = ['id' => $id, 'score' => self::score($row['text_match'] ?? 0), 'document' => $doc];
            if ($marker) {
                foreach ($row['highlights'] ?? [] as $part) {
                    if (is_string($part['snippet'] ?? null)) {
                        $hit['highlights'][$part['field']] = [$this->highlight($part['snippet'], $marker)];
                    }
                }
            }
            $hits[] = $hit;
        }
        $result = compact('hits', 'total');
        foreach ($response['facet_counts'] ?? [] as $facet) {
            $result['facets'][$facet['field_name']] = array_map(static fn ($c) => ['value' => $c['value'], 'count' => $c['count']], $facet['counts']);
        }

        return $result;
    }

    /** @param array<string,mixed>|null $options
     * @return list<array{text:string,score:int|float}> */
    public function suggest(string $name, string $query, ?array $options = null): array
    {
        $params = ['q' => $query, 'query_by' => implode(',', $options['fields'] ?? ['*']), 'per_page' => $options['limit'] ?? 10, 'prefix' => 'true'];
        if ($options['fuzzy'] ?? false) {
            $params['num_typos'] = 2;
        }
        $response = $this->request('GET', $this->path($name).'/documents/search', ['query' => $params]);
        $results = [];
        foreach ($response['hits'] as $hit) {
            $results[] = ['text' => $this->text($hit['document']), 'score' => self::score($hit['text_match'] ?? 0)];
        }

        return $results;
    }
}
