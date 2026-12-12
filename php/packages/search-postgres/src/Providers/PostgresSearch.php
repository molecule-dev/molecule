<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Illuminate\Database\Connection;
use Illuminate\Database\QueryException;
use RangeException;

final readonly class PostgresSearch
{
    public function __construct(private Connection $db, private string $searchConfig = 'english', private string $tablePrefix = 'search_', private bool $useGinIndex = true) {}

    private function name(string $name): string
    {
        return (string) preg_replace('/[^a-zA-Z0-9_]/', '_', $this->tablePrefix.$name);
    }

    private function schemaChange(\Closure $fn): void
    {
        $this->db->transaction(function () use ($fn): void {
            $meta = $this->name('schema_meta');
            $this->db->select('SELECT pg_advisory_xact_lock(hashtext(current_schema()),hashtext(?))', [$meta]);
            $fn('"'.$meta.'"');
        });
    }

    /** @param array<string,mixed>|null $schema */
    public function createIndex(string $name, ?array $schema = null): void
    {
        $table = $this->name($name);
        $this->schemaChange(function (string $meta) use ($table, $schema): void {
            $this->db->statement("CREATE TABLE IF NOT EXISTS \"$table\" (id TEXT PRIMARY KEY,document JSONB NOT NULL, search_vector TSVECTOR,content TEXT NOT NULL DEFAULT '')");
            $this->db->statement("ALTER TABLE \"$table\" ADD COLUMN IF NOT EXISTS content TEXT NOT NULL DEFAULT ''");
            if ($this->useGinIndex) {
                $this->db->statement("CREATE INDEX IF NOT EXISTS \"idx_{$table}_search\" ON \"$table\" USING GIN(search_vector)");
            }
            $this->db->statement("CREATE INDEX IF NOT EXISTS \"idx_{$table}_document\" ON \"$table\" USING GIN(document)");
            if (! empty($schema['fields'])) {
                $this->db->statement("CREATE TABLE IF NOT EXISTS $meta(table_name TEXT PRIMARY KEY,fields JSONB NOT NULL)");
                $this->db->statement("INSERT INTO $meta(table_name,fields) VALUES(?,?) ON CONFLICT(table_name) DO UPDATE SET fields=excluded.fields", [$table, json_encode($schema['fields'], JSON_THROW_ON_ERROR)]);
            }
        });
    }

    public function deleteIndex(string $name): void
    {
        $table = $this->name($name);
        $this->schemaChange(function (string $meta) use ($table): void {
            $this->db->statement("DROP TABLE IF EXISTS \"$table\" CASCADE");
            if ($this->db->scalar('SELECT to_regclass(?) IS NOT NULL', [$meta])) {
                $this->db->delete("DELETE FROM $meta WHERE table_name=?", [$table]);
            }
        });
    }

    /** @param array<string,mixed> $document */
    public function index(string $name, string $id, array $document): void
    {
        $table = $this->name($name);
        $parts = [];
        foreach ($document as $value) {
            if (is_string($value)) {
                $parts[] = $value;
            } elseif (is_array($value) && array_is_list($value)) {
                $parts[] = implode(' ', array_filter($value, 'is_string'));
            }
        }
        $text = implode(' ', $parts);
        $this->db->statement("INSERT INTO \"$table\" (id,document,search_vector,content) VALUES(?,?,to_tsvector(?::regconfig,?),?) ON CONFLICT(id) DO UPDATE SET document=excluded.document,search_vector=excluded.search_vector,content=excluded.content", [$id, json_encode((object) $document, JSON_THROW_ON_ERROR), $this->searchConfig, $text, $text]);
    }

    /** @param list<array{id:string,document:array<string,mixed>}> $documents
     * @return array<string,mixed> */
    public function bulkIndex(string $name, array $documents): array
    {
        $failed = 0;
        $errors = [];
        foreach ($documents as $entry) {
            try {
                $this->db->transaction(fn () => $this->index($name, $entry['id'], $entry['document']));
            } catch (QueryException $e) {
                $failed++;
                $errors[$entry['id']] = $e->getPrevious()?->getMessage() ?? 'Unknown error';
            }
        }

        return ['indexed' => count($documents) - $failed, 'failed' => $failed, 'errors' => (object) $errors];
    }

    public function delete(string $name, string $id): void
    {
        $table = $this->name($name);
        $this->db->delete("DELETE FROM \"$table\" WHERE id=?", [$id]);
    }

    /** @return array<string,mixed>|null */
    public function getDocument(string $name, string $id): ?array
    {
        $table = $this->name($name);
        $raw = $this->db->scalar("SELECT document FROM \"$table\" WHERE id=?", [$id]);

        return is_string($raw) ? json_decode($raw, true, flags: JSON_THROW_ON_ERROR) : null;
    }

    private function expression(string $text): string
    {
        $parts = preg_split('/\s+/u', $text, -1, PREG_SPLIT_NO_EMPTY) ?: [];

        return implode(' & ', array_map(static fn (string $part): string => "'".str_replace(['\\', "'"], ['\\\\', "''"], $part)."':*", $parts));
    }

    /** @param array<string,mixed> $request
     * @return array<string,mixed> */
    public function search(string $name, array $request): array
    {
        $start = hrtime(true);
        $table = $this->name($name);
        $page = $request['page'] ?? 1;
        $perPage = $request['perPage'] ?? 20;
        if (! is_int($page) || ! is_int($perPage) || $page < 1 || $perPage < 0) {
            throw new RangeException('Invalid search page or perPage');
        }
        $query = $this->expression($request['text']);
        $args = $query !== '' ? [$this->searchConfig, $query] : [];
        $where = $args;
        $predicate = $args ? 'search_vector @@ to_tsquery(?::regconfig,?)' : '1=1';
        foreach ($request['filters'] ?? [] as $field => $value) {
            $predicate .= ' AND document->>?::text = ?';
            $where[] = $field;
            $where[] = is_bool($value) ? ($value ? 'true' : 'false') : $value;
        }
        $rank = $args ? 'ts_rank(search_vector,to_tsquery(?::regconfig,?))' : '0';
        $order = $args ? 'score DESC,id ASC' : 'id ASC';
        $sort = [];
        if (! empty($request['sort'])) {
            $meta = '"'.$this->name('schema_meta').'"';
            $types = [];
            if ($this->db->scalar('SELECT to_regclass(?) IS NOT NULL', [$meta])) {
                $types = json_decode($this->db->scalar("SELECT fields FROM $meta WHERE table_name=?", [$table]) ?? '{}', true, flags: JSON_THROW_ON_ERROR);
            }
            $keys = [];
            foreach ($request['sort'] as $item) {
                $sort[] = $item['field'];
                $cast = match ($types[$item['field']] ?? null) {
                    'number' => '::double precision','date' => '::timestamptz','boolean' => '::boolean',default => ''
                };
                $keys[] = "(document->>?::text)$cast ".(($item['direction'] ?? '') === 'asc' ? 'ASC' : 'DESC');
            }
            $order = implode(',', $keys).',id ASC';
        }
        $headline = '';
        $highlight = [];
        $marker = bin2hex(random_bytes(16));
        if ($args && ($request['highlight'] ?? false)) {
            $headline = ',ts_headline(?::regconfig,content,to_tsquery(?::regconfig,?),?) AS headline';
            $highlight = [$this->searchConfig, ...$args, "StartSel={$marker}[, StopSel={$marker}]"];
        }
        $from = "FROM \"$table\" WHERE $predicate";
        $rows = $this->db->select("SELECT id,document,$rank AS score$headline $from ORDER BY $order LIMIT ? OFFSET ?", [...$args, ...$highlight, ...$where, ...$sort, $perPage, ($page - 1) * $perPage]);
        $total = (int) $this->db->scalar("SELECT count(*) $from", $where);
        $processingTimeMs = intdiv(hrtime(true) - $start, 1000000);
        $hits = [];
        foreach ($rows as $row) {
            $hit = ['id' => $row->id, 'score' => $args ? (float) $row->score : 0, 'document' => json_decode($row->document, true, flags: JSON_THROW_ON_ERROR)];
            if (isset($row->headline) && $row->headline !== '') {
                $hit['highlights'] = ['_content' => [str_replace([$marker.'[', $marker.']'], ['<em>', '</em>'], htmlspecialchars($row->headline, ENT_NOQUOTES, 'UTF-8'))]];
            }
            $hits[] = $hit;
        }
        $result = compact('hits', 'total', 'page', 'perPage', 'processingTimeMs');
        foreach ($request['facets'] ?? [] as $field) {
            $buckets = [];
            foreach ($this->db->select("SELECT document->>?::text AS value,count(*) AS count $from GROUP BY 1 ORDER BY 2 DESC,1 ASC LIMIT 100", [$field, ...$where]) as $row) {
                if ($row->value !== null) {
                    $buckets[] = ['value' => $row->value, 'count' => (int) $row->count];
                }
            }
            $result['facets'][$field] = $buckets;
        }

        return $result;
    }

    /** @param array<string,mixed>|null $options
     * @return list<array{text:string,score:float}> */
    public function suggest(string $name, string $text, ?array $options = null): array
    {
        if ($this->expression($text) === '') {
            return [];
        }
        $suggestions = [];
        foreach ($this->search($name, ['text' => $text, 'perPage' => $options['limit'] ?? 10])['hits'] as $hit) {
            $label = '';
            foreach ($hit['document'] as $key => $value) {
                if ($key !== 'id' && is_string($value)) {
                    $label = $value;
                    break;
                }
            }
            $suggestions[] = ['text' => $label, 'score' => $hit['score']];
        }

        return $suggestions;
    }
}
