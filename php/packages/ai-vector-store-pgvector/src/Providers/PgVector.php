<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use Molecule\Core\VectorStore;
use PDO;
use RuntimeException;
use Throwable;

final class PgVector implements VectorStore
{
    public string $name {get => 'pgvector'; }

    private ?PDO $connection = null;

    private readonly string $registry;

    /** @param PDO|(Closure():PDO) $connect */
    public function __construct(private readonly PDO|Closure $connect, private readonly string $schema = 'public', private readonly string $tablePrefix = 'mol_vectors_', private readonly string $defaultMetric = 'cosine')
    {
        $this->registry = $this->table('collections');
    }

    private function table(string $collection): string
    {
        $name = $this->tablePrefix.preg_replace('/[^a-zA-Z0-9_]/', '_', $collection);
        foreach ([$this->schema, $name] as $part) {
            if (! preg_match('/^[a-zA-Z0-9_]{1,63}$/D', $part)) {
                throw new RuntimeException('Invalid vector storage identifier.');
            }
        }

        return '"'.$this->schema.'"."'.$name.'"';
    }

    private function db(): PDO
    {
        if ($this->connection) {
            return $this->connection;
        }
        $db = $this->connect instanceof Closure ? ($this->connect)() : $this->connect;
        $db->exec('CREATE EXTENSION IF NOT EXISTS vector');
        $db->exec("CREATE TABLE IF NOT EXISTS {$this->registry} (name TEXT PRIMARY KEY, dimension INTEGER NOT NULL, metric TEXT NOT NULL DEFAULT 'cosine',created_at TIMESTAMPTZ NOT NULL DEFAULT now())");

        return $this->connection = $db;
    }

    private function transaction(Closure $operation): void
    {
        $db = $this->db();
        $db->beginTransaction();
        try {
            $operation($db);
            $db->commit();
        } catch (Throwable $e) {
            if ($db->inTransaction()) {
                $db->rollBack();
            }throw $e;
        }
    }

    /** @return array{dimension:int,metric:string}|null */
    private function details(string $name): ?array
    {
        $q = $this->db()->prepare("SELECT dimension,metric FROM {$this->registry} WHERE name=?");
        $q->execute([$name]);

        $row = $q->fetch(PDO::FETCH_ASSOC);
        if (! $row) {
            return null;
        }
        if (! is_numeric($row['dimension'] ?? null) || ! is_string($row['metric'] ?? null)) {
            throw new RuntimeException('Invalid collection metadata.');
        }

        return ['dimension' => (int) $row['dimension'], 'metric' => $row['metric']];
    }

    public function listCollections(): array
    {
        $q = $this->db()->prepare("SELECT name FROM {$this->registry} ORDER BY name");
        $q->execute();

        return array_values(array_map('strval', $q->fetchAll(PDO::FETCH_COLUMN)));
    }

    private static function dimension(int $dimension): int
    {
        if ($dimension < 1 || $dimension > 2000) {
            throw new RuntimeException('Invalid indexed vector dimension.');
        }

        return $dimension;
    }

    public function createCollection(array $params): void
    {
        $name = $params['name'];
        $dimension = self::dimension($params['dimension']);
        if ($existing = $this->details($name)) {
            if ($existing['dimension'] !== $dimension) {
                throw new RuntimeException('Collection "'.$name.'" already exists with dimension '.$existing['dimension'].', not '.$dimension);
            }

            return;
        }

        $metric = $params['metric'] ?? $this->defaultMetric;
        $index = match ($metric) {
            default => throw new \InvalidArgumentException('Unsupported distance metric.'),
            'cosine' => 'vector_cosine_ops','euclidean' => 'vector_l2_ops','inner_product' => 'vector_ip_ops'
        };
        $table = $this->table($name);
        $this->transaction(function (PDO $db) use ($name, $dimension, $metric, $table, $index) {
            $db->prepare("INSERT INTO {$this->registry} (name,dimension,metric) VALUES (?,?,?)")->execute([$name, $dimension, $metric]);
            $db->exec("CREATE TABLE $table (id TEXT PRIMARY KEY, embedding vector($dimension) NOT NULL, metadata JSONB,content TEXT,created_at TIMESTAMPTZ NOT NULL DEFAULT now(),updated_at TIMESTAMPTZ NOT NULL DEFAULT now())");
            $db->exec("CREATE INDEX ON $table USING hnsw (embedding $index)");
            $db->exec("CREATE INDEX ON $table USING gin (metadata jsonb_path_ops)");
        });
    }

    public function deleteCollection(string $name): void
    {
        if (! $this->details($name)) {
            return;
        }
        $table = $this->table($name);
        $this->transaction(function (PDO $db) use ($name, $table) {
            $db->exec("DROP TABLE IF EXISTS $table");
            $db->prepare("DELETE FROM {$this->registry} WHERE name=?")->execute([$name]);
        });
    }

    private function existing(string $name): string
    {
        if (! $this->details($name)) {
            throw new RuntimeException('Collection "'.$name.'" does not exist');
        }

        return $this->table($name);
    }

    public function upsert(array $params): void
    {
        if (! $params['records']) {
            return;
        }
        $table = $this->existing($params['collection']);
        $this->transaction(static function (PDO $db) use ($table, $params) {
            $q = $db->prepare("INSERT INTO $table (id,embedding,metadata,content) VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET embedding=EXCLUDED.embedding,metadata=EXCLUDED.metadata,content=EXCLUDED.content,updated_at=now()");
            foreach ($params['records'] as $r) {
                $q->execute([$r['id'], json_encode($r['embedding'], JSON_THROW_ON_ERROR), isset($r['metadata']) ? json_encode((object) $r['metadata'], JSON_THROW_ON_ERROR) : null, $r['content'] ?? null]);
            }
        });
    }

    public static function clampTopK(mixed $value): int
    {
        if (! is_numeric($value) || ! is_finite((float) $value) || $value < 1) {
            return 10;
        }

        return (int) min(10000, floor((float) $value));
    }

    /** @param array<string,mixed> $row
     * @return array<string,mixed> */
    private static function record(array $row): array
    {
        $result = ['id' => $row['id'], 'embedding' => json_decode($row['embedding'], true, flags: JSON_THROW_ON_ERROR)];
        if (isset($row['metadata'])) {
            $result['metadata'] = json_decode($row['metadata'], true, flags: JSON_THROW_ON_ERROR);
        }
        if (isset($row['content'])) {
            $result['content'] = $row['content'];
        }

        return $result;
    }

    private static function text(mixed $value): string
    {
        return is_bool($value) ? ($value ? 'true' : 'false') : (string) $value;
    }

    public function query(array $params): array
    {
        $name = $params['collection'];
        $metric = $this->details($name)['metric'] ?? throw new RuntimeException('Collection "'.$name.'" does not exist');
        $table = $this->table($name);
        $op = match ($metric) {
            default => throw new \InvalidArgumentException('Unsupported distance metric.'),
            'cosine' => '<=>','inner_product' => '<#>','euclidean' => '<->'
        };
        $values = [json_encode($params['embedding'], JSON_THROW_ON_ERROR)];
        $conditions = [];
        foreach ($params['filter'] ?? [] as $filter) {
            $values[] = preg_replace('/[^a-zA-Z0-9_]/', '_', $filter['field']);
            $field = '(metadata->>CAST(? AS text))';
            $operator = $filter['operator'];
            $arg = $filter['value'];
            if ($operator === 'in') {
                if (! $arg) {
                    return [];
                }
                $conditions[] = $field.' IN ('.implode(',', array_fill(0, count($arg), '?')).')';
                array_push($values, ...array_map(self::text(...), $arg));

                continue;
            }
            $cmp = match ($operator) {
                'eq' => '=','ne' => '!=','gt' => '>','lt' => '<','gte' => '>=','lte' => '<=',default => throw new RuntimeException('Unsupported filter operator: "'.$operator.'"')
            };
            $conditions[] = $field.(in_array($operator, ['eq', 'ne'], true) ? '' : '::numeric')." $cmp ?";
            $values[] = self::text($arg);
        }
        $where = $conditions ? ' WHERE '.implode(' AND ', $conditions) : '';
        $limit = self::clampTopK($params['topK'] ?? null);
        $q = $this->db()->prepare("SELECT id,embedding::text,metadata,content,embedding $op CAST(? AS vector) AS distance FROM $table $where ORDER BY distance LIMIT $limit");
        $q->execute($values);
        $results = [];
        foreach ($q->fetchAll(PDO::FETCH_ASSOC) as $row) {
            $d = (float) $row['distance'];
            $score = match ($metric) {
                default => throw new \InvalidArgumentException('Unsupported distance metric.'),
                'cosine' => 1 - $d,'euclidean' => 1 / (1 + $d),'inner_product' => -$d
            };
            if ($score >= ($params['minScore'] ?? -INF)) {
                $results[] = ['record' => self::record($row), 'score' => $score];
            }
        }

        return $results;
    }

    public function fetch(array $params): array
    {
        if (! $params['ids']) {
            return [];
        }
        $q = $this->db()->prepare('SELECT id,embedding::text,metadata,content FROM '.$this->existing($params['collection']).' WHERE id IN ('.implode(',', array_fill(0, count($params['ids']), '?')).')');
        $q->execute($params['ids']);

        return array_values(array_map(self::record(...), $q->fetchAll(PDO::FETCH_ASSOC)));
    }

    public function delete(array $params): void
    {
        if (! $params['ids']) {
            return;
        }
        $q = $this->db()->prepare('DELETE FROM '.$this->existing($params['collection']).' WHERE id IN ('.implode(',', array_fill(0, count($params['ids']), '?')).')');
        $q->execute($params['ids']);
    }

    public function destroy(): void
    {
        $this->connection = null;
    }
}
