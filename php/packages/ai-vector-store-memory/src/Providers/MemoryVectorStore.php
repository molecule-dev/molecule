<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\VectorStore;
use RuntimeException;

final class MemoryVectorStore implements VectorStore
{
    public string $name {get => 'memory'; }

    /** @var array<string,array{dimension:int,metric:string,records:array<string,array<string,mixed>>}> */
    private array $collections = [];

    public function createCollection(array $params): void
    {
        $name = $params['name'];
        $dimension = $params['dimension'];
        if (isset($this->collections[$name])) {
            $old = $this->collections[$name]['dimension'];
            if ($old !== $dimension) {
                throw new RuntimeException('Collection "'.$name.'" already exists with dimension '.$old.', cannot recreate with dimension '.$dimension);
            }

            return;
        }
        $this->collections[$name] = compact('dimension') + ['metric' => $params['metric'] ?? 'cosine', 'records' => []];
    }

    public function listCollections(): array
    {
        $names = array_map('strval', array_keys($this->collections));
        sort($names, SORT_STRING);

        return $names;
    }

    public function deleteCollection(string $name): void
    {
        unset($this->collections[$name]);
    }

    public function upsert(array $params): void
    {
        $name = $params['collection'];
        $dim = $this->collections[$name]['dimension'] ?? throw new RuntimeException('Collection "'.$name.'" does not exist');
        foreach ($params['records'] as $r) {
            $len = count($r['embedding']);
            if ($len !== $dim) {
                throw new RuntimeException('Embedding for record "'.$r['id'].'" has length '.$len.', expected '.$dim.' for collection "'.$name.'"');
            }
        }
        foreach ($params['records'] as $r) {
            $this->collections[$name]['records'][$r['id']] = array_intersect_key($r, array_flip(['id', 'embedding', 'metadata', 'content']));
        }
    }

    private static function equal(mixed $a, mixed $b): bool
    {
        return $a === $b || ((is_float($a) || is_int($a)) && (is_float($b) || is_int($b)) && $a == $b);
    }

    /** @param array<string,mixed> $metadata
     * @param list<array{field:string,operator:string,value:mixed}> $filters */
    private static function matches(array $metadata, array $filters): bool
    {
        foreach ($filters as $filter) {
            if (! array_key_exists($filter['field'], $metadata)) {
                return false;
            }
            $v = $metadata[$filter['field']];
            $arg = $filter['value'];
            $num = is_int($v) || is_float($v);
            if (! match ($filter['operator']) {
                'eq' => self::equal($v, $arg),'ne' => ! self::equal($v, $arg),
                'gt' => $num && $v > $arg,'gte' => $num && $v >= $arg,'lt' => $num && $v < $arg,'lte' => $num && $v <= $arg,
                'in' => array_any($arg, fn ($item) => self::equal($item, $v)),
                default => throw new RuntimeException('Unsupported filter operator: "'.$filter['operator'].'"')
            }) {
                return false;
            }
        }

        return true;
    }

    public function query(array $params): array
    {
        $name = $params['collection'];
        $c = $this->collections[$name] ?? throw new RuntimeException('Collection "'.$name.'" does not exist');
        $result = [];
        foreach ($c['records'] as $record) {
            if (! self::matches($record['metadata'] ?? [], $params['filter'] ?? [])) {
                continue;
            }
            $dot = $a = $b = $distance = 0.0;
            foreach ($params['embedding'] as $i => $x) {
                $y = $record['embedding'][$i] ?? NAN;
                $dot += $x * $y;
                $a += $x * $x;
                $b += $y * $y;
                $distance += ($x - $y) ** 2;
            }
            $magnitude = sqrt($a) * sqrt($b);
            $score = match ($c['metric']) {
                'cosine' => (($magnitude === 0.0 ? 0 : $dot / $magnitude) + 1) / 2,
                'inner_product' => $dot,'euclidean' => 1 / (1 + sqrt($distance)),default => throw new RuntimeException('Unknown vector distance metric.')
            };
            if ($score >= ($params['minScore'] ?? -INF)) {
                $result[] = compact('record', 'score');
            }
        }
        usort($result, fn ($x, $y) => $y['score'] <=> $x['score']);

        return array_slice($result, 0, $params['topK'] ?? 10);
    }

    public function fetch(array $params): array
    {
        $rows = [];
        foreach ($params['ids'] as $id) {
            if (isset($this->collections[$params['collection']]['records'][$id])) {
                $rows[] = $this->collections[$params['collection']]['records'][$id];
            }
        }

        return $rows;
    }

    public function delete(array $params): void
    {
        foreach ($params['ids'] as $id) {
            unset($this->collections[$params['collection']]['records'][$id]);
        }
    }
}
