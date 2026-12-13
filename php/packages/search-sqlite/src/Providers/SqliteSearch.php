<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Illuminate\Database\Connection;
use Illuminate\Support\Str;
use RangeException;

final readonly class SqliteSearch
{
    public function __construct(private Connection $db) {}

    /** @return array{string,string} */
    private function tables(string $name): array
    {
        $key = bin2hex(mb_convert_encoding($name, 'UTF-16LE', 'UTF-8'));

        return ["molecule_search_docs_$key", "molecule_search_fts_$key"];
    }

    private function json(mixed $value): string
    {
        return json_encode($value, JSON_THROW_ON_ERROR | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_LINE_TERMINATORS);
    }

    /** @param array<string,mixed>|null $schema */
    public function createIndex(string $name, ?array $schema = null): void
    {
        [$docs,$fts] = $this->tables($name);
        $filter = '';
        if (isset($schema['searchableFields'])) {
            $fields = bin2hex($this->json($schema['searchableFields']));
            $filter = "AND field.key IN (SELECT value FROM json_each(CAST(X'$fields' AS TEXT)))";
        }
        $content = "(SELECT coalesce(group_concat(part.value, ' '), '')
 FROM json_each(new.document) AS field,
 json_each(CASE WHEN field.type = 'array' THEN field.value ELSE json_array(field.atom) END) AS part
 WHERE field.type IN ('text', 'array') AND part.type = 'text' $filter)";
        $this->db->transaction(function () use ($docs, $fts, $content): void {
            $this->db->statement("CREATE TABLE IF NOT EXISTS $docs(rowid INTEGER PRIMARY KEY,id TEXT NOT NULL UNIQUE,document TEXT NOT NULL CHECK(json_type(document)='object'))");
            $this->db->statement("CREATE VIRTUAL TABLE IF NOT EXISTS $fts USING fts5(content)");
            $this->db->statement("CREATE TRIGGER IF NOT EXISTS {$docs}_insert AFTER INSERT ON $docs BEGIN INSERT INTO $fts(rowid,content) VALUES(new.rowid,$content); END");
            $this->db->statement("CREATE TRIGGER IF NOT EXISTS {$docs}_update AFTER UPDATE OF document ON $docs BEGIN UPDATE $fts SET content=$content WHERE rowid=new.rowid; END");
            $this->db->statement("CREATE TRIGGER IF NOT EXISTS {$docs}_delete AFTER DELETE ON $docs BEGIN DELETE FROM $fts WHERE rowid=old.rowid; END");
        });
    }

    public function deleteIndex(string $name): void
    {
        $this->db->transaction(function () use ($name): void {
            foreach ($this->tables($name) as $table) {
                $this->db->statement("DROP TABLE IF EXISTS $table");
            }
        });
    }

    /** @param array<mixed> $document */
    public function index(string $name, string $id, array $document): void
    {
        [$docs] = $this->tables($name);
        $this->db->statement("INSERT INTO $docs(id,document) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET document=excluded.document", [$id, $this->json($document === [] ? new \stdClass : $document)]);
    }

    /** @return array<string,mixed>|null */
    public function getDocument(string $name, string $id): ?array
    {
        [$docs] = $this->tables($name);
        $row = $this->db->selectOne("SELECT document FROM $docs WHERE id=?", [$id]);

        return $row ? json_decode($row->document, true, flags: JSON_THROW_ON_ERROR) : null;
    }

    /** @param list<array{id:string,document:array<mixed>}> $documents
     * @return array<string,mixed> */
    public function bulkIndex(string $name, array $documents): array
    {
        return $this->db->transaction(function () use ($name, $documents): array {
            $indexed = $failed = 0;
            $errors = [];
            foreach ($documents as $item) {
                try {
                    $this->index($name, $item['id'], $item['document']);
                    $indexed++;
                } catch (\Throwable) {
                    $failed++;
                    $errors[$item['id']] = 'SQLite rejected the document.';
                }
            }

            return ['indexed' => $indexed, 'failed' => $failed, 'errors' => (object) $errors];
        });
    }

    public function delete(string $name, string $id): void
    {
        $this->bulkDelete($name, [$id]);
    }

    /** @param list<string> $ids */
    public function bulkDelete(string $name, array $ids): void
    {
        if (! $ids) {
            return;
        }
        [$docs] = $this->tables($name);
        $this->db->delete("DELETE FROM $docs WHERE id IN (SELECT value FROM json_each(?))", [$this->json($ids)]);
    }

    private function expression(string $text): string
    {
        preg_match_all('/[\p{L}\p{N}\p{Co}][\p{L}\p{N}\p{M}\p{Co}]*/u', $text, $matches);

        return implode(' ', array_map(static fn (string $word): string => '"'.$word.'"*', $matches[0])) ?: '""';
    }

    private function integer(mixed $value, int $min, string $label): int
    {
        if ((! is_int($value) && ! is_float($value)) || $value < $min || $value > 9007199254740991 || floor($value) !== (float) $value) {
            throw new RangeException("$label must be a safe integer of at least $min");
        }

        return (int) $value;
    }

    private function path(string $field): string
    {
        return '$.'.$this->json($field);
    }

    /** @param array<string,mixed> $request
     * @return array<string,mixed> */
    public function search(string $name, array $request): array
    {
        $start = hrtime(true);
        [$docs,$fts] = $this->tables($name);
        $page = $this->integer($request['page'] ?? 1, 1, 'page');
        $perPage = $this->integer($request['perPage'] ?? 20, 0, 'perPage');
        $offset = $this->integer(($page - 1) * $perPage, 0, 'offset');
        $match = mb_trim($request['text']) !== '';
        $predicates = $params = $order = $sort = [];
        $from = "FROM $docs AS d";
        if ($match) {
            $from .= " JOIN $fts ON $fts.rowid=d.rowid";
            $predicates[] = "$fts MATCH ?";
            $params[] = $this->expression($request['text']);
        }
        foreach ($request['filters'] ?? [] as $field => $value) {
            $path = $this->path((string) $field);
            if (is_int($value) || is_float($value)) {
                $predicates[] = "(json_type(d.document,?) IN ('integer','real') AND json_extract(d.document,?)=json_extract(?,'$'))";
                $params[] = $path;
            } else {
                $predicates[] = '(d.document -> ?) = ?';
            }
            $params[] = $path;
            $params[] = $this->json($value);
        }
        if ($predicates) {
            $from .= ' WHERE '.implode(' AND ', $predicates);
        }
        foreach ($request['sort'] ?? [] as $item) {
            $order[] = 'json_extract(d.document,?) '.(($item['direction'] ?? null) === 'desc' ? 'DESC' : 'ASC');
            $sort[] = $this->path($item['field']);
        }
        if ($match && ! $order) {
            $order[] = 'score DESC';
        }
        $order[] = 'd.id ASC';
        $sqlOrder = implode(',', $order);
        $marker = $match && ($request['highlight'] ?? false) ? (string) Str::uuid() : '';
        $snippet = $marker ? ",snippet($fts,0,?,?,' ... ',24) AS snippet" : '';
        $tags = $marker ? [$marker.'[', $marker.']'] : [];
        $score = $match ? "-$fts.rank" : '0';

        return $this->db->transaction(function () use ($start, $request, $page, $perPage, $offset, $from, $sqlOrder, $sort, $params, $score, $snippet, $tags): array {
            $rows = $this->db->select("SELECT d.id,d.document,$score AS score$snippet $from ORDER BY $sqlOrder LIMIT ? OFFSET ?", [...$tags, ...$params, ...$sort, $perPage, $offset]);
            $total = $this->db->scalar("SELECT count(*) $from", $params);
            $hits = [];
            foreach ($rows as $row) {
                $hit = ['id' => $row->id, 'document' => json_decode($row->document, true, flags: JSON_THROW_ON_ERROR), 'score' => $row->score];
                if (isset($row->snippet)) {
                    $html = htmlspecialchars($row->snippet, ENT_NOQUOTES, 'UTF-8');
                    $hit['highlights'] = ['_content' => [str_replace($tags, ['<em>', '</em>'], $html)]];
                }
                $hits[] = $hit;
            }
            $facets = [];
            foreach (array_unique($request['facets'] ?? []) as $field) {
                $buckets = $this->db->select("SELECT CASE json_type(bucket) WHEN 'text' THEN json_extract(bucket,'$') ELSE bucket END AS value,count(*) AS count FROM (SELECT d.document -> ? AS bucket $from) WHERE bucket IS NOT NULL AND bucket!='null' GROUP BY value ORDER BY count DESC,value ASC LIMIT 100", [$this->path($field), ...$params]);
                $facets[$field] = array_map(static fn (object $bucket): array => (array) $bucket, $buckets);
            }
            $result = compact('hits', 'page', 'perPage', 'total');
            $result['processingTimeMs'] = intdiv(hrtime(true) - $start, 1000000);
            if ($facets) {
                $result['facets'] = $facets;
            }

            return $result;
        });
    }

    /** @param array<string,mixed>|null $options
     * @return list<array<string,mixed>> */
    public function suggest(string $name, string $text, ?array $options = null): array
    {
        $limit = $this->integer($options['limit'] ?? 10, 0, 'limit');
        if (mb_trim($text) === '' || ! $limit) {
            return [];
        }
        [$docs,$fts] = $this->tables($name);
        $params = [];
        $labels = "WHERE field.type='text' AND field.key<>'id' ORDER BY field.id";
        if (isset($options['fields'])) {
            $params[] = $this->json($options['fields']);
            $labels = "JOIN json_each(?) AS preferred ON preferred.value=field.key WHERE field.type='text' ORDER BY preferred.key";
        }
        $rows = $this->db->select("SELECT (SELECT field.value FROM json_each(d.document) AS field $labels LIMIT 1) AS text,-$fts.rank AS score FROM $fts JOIN $docs AS d ON d.rowid=$fts.rowid WHERE $fts MATCH ? AND text IS NOT NULL ORDER BY score DESC,d.id ASC LIMIT ?", [...$params, $this->expression($text), $limit]);

        return array_values(array_map(static fn (object $row): array => (array) $row, $rows));
    }
}
