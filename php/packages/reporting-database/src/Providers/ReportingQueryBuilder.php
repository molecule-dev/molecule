<?php

declare(strict_types=1);

namespace Molecule\Providers;

use RuntimeException;

final class ReportingQueryBuilder
{
    /** @var array<string,true> */
    private const ALLOWED_TIME_INTERVALS = [
        'hour' => true,
        'day' => true,
        'week' => true,
        'month' => true,
        'year' => true,
    ];

    public static function sanitizeIdentifier(string $name): string
    {
        return preg_replace('/[^a-zA-Z0-9_]/', '_', $name) ?? $name;
    }

    public static function assertSafeInterval(string $interval): string
    {
        if (! isset(self::ALLOWED_TIME_INTERVALS[$interval])) {
            throw new RuntimeException('Invalid time-series interval: '.json_encode($interval));
        }

        return $interval;
    }

    /** @param array{field:string,function:string,alias?:string} $measure */
    public static function buildMeasureExpression(array $measure): string
    {
        $alias = self::sanitizeIdentifier($measure['alias'] ?? $measure['field'].'_'.$measure['function']);
        if ($measure['field'] === '*') {
            return "COUNT(*) AS \"{$alias}\"";
        }
        $field = self::sanitizeIdentifier($measure['field']);

        return match ($measure['function']) {
            'count' => "COUNT(\"{$field}\") AS \"{$alias}\"",
            'countDistinct' => "COUNT(DISTINCT \"{$field}\") AS \"{$alias}\"",
            'sum' => "SUM(\"{$field}\") AS \"{$alias}\"",
            'avg' => "AVG(\"{$field}\") AS \"{$alias}\"",
            'min' => "MIN(\"{$field}\") AS \"{$alias}\"",
            'max' => "MAX(\"{$field}\") AS \"{$alias}\"",
            default => throw new RuntimeException("Unsupported measure function: \"{$measure['function']}\""),
        };
    }

    /**
     * @param  list<array{field:string,function:string,alias?:string}>  $measures
     * @return array<string,string>
     */
    public static function buildMeasureAliasMap(array $measures): array
    {
        $map = [];
        foreach ($measures as $measure) {
            $alias = $measure['alias'] ?? $measure['field'].'_'.$measure['function'];
            $field = $measure['field'] === '*' ? '*' : '"'.self::sanitizeIdentifier($measure['field']).'"';
            $expr = match ($measure['function']) {
                'count' => $measure['field'] === '*' ? 'COUNT(*)' : "COUNT({$field})",
                'countDistinct' => "COUNT(DISTINCT {$field})",
                'sum' => "SUM({$field})",
                'avg' => "AVG({$field})",
                'min' => "MIN({$field})",
                'max' => "MAX({$field})",
                default => throw new RuntimeException("Unsupported measure function: \"{$measure['function']}\""),
            };
            $map[$alias] = $expr;
        }

        return $map;
    }

    /**
     * @param  list<array{field:string,operator:string,value:mixed}>  $filters
     * @param  array<string,string>|null  $aliasMap
     * @return array{clause:string,params:list<mixed>,nextOffset:int}
     */
    public static function buildFilterClause(array $filters, int $paramOffset, ?array $aliasMap = null): array
    {
        $conditions = [];
        $params = [];
        $idx = $paramOffset;

        foreach ($filters as $filter) {
            $field = $filter['field'];
            $col = ($aliasMap !== null && isset($aliasMap[$field]))
                ? $aliasMap[$field]
                : '"'.self::sanitizeIdentifier($field).'"';
            $op = $filter['operator'];
            switch ($op) {
                case 'eq':
                    $conditions[] = "{$col} = \${$idx}";
                    $params[] = $filter['value'];
                    $idx++;
                    break;
                case 'neq':
                    $conditions[] = "{$col} != \${$idx}";
                    $params[] = $filter['value'];
                    $idx++;
                    break;
                case 'gt':
                    $conditions[] = "{$col} > \${$idx}";
                    $params[] = $filter['value'];
                    $idx++;
                    break;
                case 'gte':
                    $conditions[] = "{$col} >= \${$idx}";
                    $params[] = $filter['value'];
                    $idx++;
                    break;
                case 'lt':
                    $conditions[] = "{$col} < \${$idx}";
                    $params[] = $filter['value'];
                    $idx++;
                    break;
                case 'lte':
                    $conditions[] = "{$col} <= \${$idx}";
                    $params[] = $filter['value'];
                    $idx++;
                    break;
                case 'in':
                    $values = is_array($filter['value']) ? array_values($filter['value']) : [];
                    $placeholders = [];
                    foreach ($values as $v) {
                        $placeholders[] = '$'.$idx;
                        $params[] = $v;
                        $idx++;
                    }
                    $conditions[] = "{$col} IN (".implode(', ', $placeholders).')';
                    break;
                case 'notIn':
                    $values = is_array($filter['value']) ? array_values($filter['value']) : [];
                    $placeholders = [];
                    foreach ($values as $v) {
                        $placeholders[] = '$'.$idx;
                        $params[] = $v;
                        $idx++;
                    }
                    $conditions[] = "{$col} NOT IN (".implode(', ', $placeholders).')';
                    break;
                case 'between':
                    $pair = is_array($filter['value']) ? array_values($filter['value']) : [null, null];
                    $next = $idx + 1;
                    $conditions[] = "{$col} BETWEEN \${$idx} AND \${$next}";
                    $params[] = $pair[0] ?? null;
                    $params[] = $pair[1] ?? null;
                    $idx += 2;
                    break;
                case 'like':
                    $conditions[] = "{$col} LIKE \${$idx}";
                    $params[] = $filter['value'];
                    $idx++;
                    break;
                default:
                    throw new RuntimeException("Unsupported filter operator: \"{$op}\"");
            }
        }

        return ['clause' => implode(' AND ', $conditions), 'params' => $params, 'nextOffset' => $idx];
    }

    /** @param list<array{field:string,direction:string}> $orderBy */
    public static function buildOrderByClause(array $orderBy): string
    {
        $parts = [];
        foreach ($orderBy as $o) {
            $dir = $o['direction'] === 'asc' ? 'ASC' : 'DESC';
            $parts[] = '"'.self::sanitizeIdentifier($o['field']).'" '.$dir;
        }

        return implode(', ', $parts);
    }

    /**
     * @param  array<string,mixed>  $q
     * @return array{sql:string,params:list<mixed>}
     */
    public static function buildAggregateSQL(array $q, int $maxRows): array
    {
        $table = self::sanitizeIdentifier(is_string($q['table'] ?? null) ? $q['table'] : '');
        $params = [];
        $paramIdx = 1;
        $dimensions = is_array($q['dimensions'] ?? null) ? array_values(array_map('strval', $q['dimensions'])) : [];
        /** @var list<array{field:string,function:string,alias?:string}> $measures */
        $measures = is_array($q['measures'] ?? null) ? array_values($q['measures']) : [];

        $selectParts = [];
        foreach ($dimensions as $dim) {
            $selectParts[] = '"'.self::sanitizeIdentifier($dim).'"';
        }
        foreach ($measures as $m) {
            $selectParts[] = self::buildMeasureExpression($m);
        }

        $sql = 'SELECT '.implode(', ', $selectParts)." FROM \"{$table}\"";

        if (is_array($q['filters'] ?? null) && $q['filters'] !== []) {
            /** @var list<array{field:string,operator:string,value:mixed}> $filters */
            $filters = array_values($q['filters']);
            $res = self::buildFilterClause($filters, $paramIdx);
            $sql .= ' WHERE '.$res['clause'];
            $params = array_merge($params, $res['params']);
            $paramIdx = $res['nextOffset'];
        }

        if ($dimensions !== []) {
            $sql .= ' GROUP BY '.implode(', ', array_map(static fn (string $d): string => '"'.self::sanitizeIdentifier($d).'"', $dimensions));
        }

        if (is_array($q['having'] ?? null) && $q['having'] !== []) {
            $aliasMap = self::buildMeasureAliasMap($measures);
            /** @var list<array{field:string,operator:string,value:mixed}> $having */
            $having = array_values($q['having']);
            $res = self::buildFilterClause($having, $paramIdx, $aliasMap);
            $sql .= ' HAVING '.$res['clause'];
            $params = array_merge($params, $res['params']);
            $paramIdx = $res['nextOffset'];
        }

        if (is_array($q['orderBy'] ?? null) && $q['orderBy'] !== []) {
            /** @var list<array{field:string,direction:string}> $orderBy */
            $orderBy = array_values($q['orderBy']);
            $sql .= ' ORDER BY '.self::buildOrderByClause($orderBy);
        }

        $limit = is_int($q['limit'] ?? null) ? $q['limit'] : $maxRows;
        $sql .= " LIMIT \${$paramIdx}";
        $params[] = $limit;

        return ['sql' => $sql, 'params' => $params];
    }

    /**
     * @param  array<string,mixed>  $q
     * @return array{sql:string,params:list<mixed>}
     */
    public static function buildAggregateCountSQL(array $q): array
    {
        $table = self::sanitizeIdentifier(is_string($q['table'] ?? null) ? $q['table'] : '');
        $params = [];
        $paramIdx = 1;
        $dimensions = is_array($q['dimensions'] ?? null) ? array_values(array_map('strval', $q['dimensions'])) : [];
        /** @var list<array{field:string,function:string,alias?:string}> $measures */
        $measures = is_array($q['measures'] ?? null) ? array_values($q['measures']) : [];

        if ($dimensions !== []) {
            $selectParts = [];
            foreach ($dimensions as $dim) {
                $selectParts[] = '"'.self::sanitizeIdentifier($dim).'"';
            }
            foreach ($measures as $m) {
                $selectParts[] = self::buildMeasureExpression($m);
            }
            $innerSql = 'SELECT '.implode(', ', $selectParts)." FROM \"{$table}\"";
            if (is_array($q['filters'] ?? null) && $q['filters'] !== []) {
                /** @var list<array{field:string,operator:string,value:mixed}> $filters */
                $filters = array_values($q['filters']);
                $res = self::buildFilterClause($filters, $paramIdx);
                $innerSql .= ' WHERE '.$res['clause'];
                $params = array_merge($params, $res['params']);
                $paramIdx = $res['nextOffset'];
            }
            $innerSql .= ' GROUP BY '.implode(', ', array_map(static fn (string $d): string => '"'.self::sanitizeIdentifier($d).'"', $dimensions));
            if (is_array($q['having'] ?? null) && $q['having'] !== []) {
                $aliasMap = self::buildMeasureAliasMap($measures);
                /** @var list<array{field:string,operator:string,value:mixed}> $having */
                $having = array_values($q['having']);
                $res = self::buildFilterClause($having, $paramIdx, $aliasMap);
                $innerSql .= ' HAVING '.$res['clause'];
                $params = array_merge($params, $res['params']);
            }

            return ['sql' => "SELECT COUNT(*) AS \"total\" FROM ({$innerSql}) AS _counted", 'params' => $params];
        }

        $sql = "SELECT COUNT(*) AS \"total\" FROM \"{$table}\"";
        if (is_array($q['filters'] ?? null) && $q['filters'] !== []) {
            /** @var list<array{field:string,operator:string,value:mixed}> $filters */
            $filters = array_values($q['filters']);
            $res = self::buildFilterClause($filters, $paramIdx);
            $sql .= ' WHERE '.$res['clause'];
            $params = array_merge($params, $res['params']);
        }

        return ['sql' => $sql, 'params' => $params];
    }

    /**
     * @param  array<string,mixed>  $q
     * @return array{sql:string,params:list<mixed>}
     */
    public static function buildTimeSeriesSQL(array $q): array
    {
        $table = self::sanitizeIdentifier(is_string($q['table'] ?? null) ? $q['table'] : '');
        $dateField = self::sanitizeIdentifier(is_string($q['dateField'] ?? null) ? $q['dateField'] : '');
        $interval = self::assertSafeInterval(is_string($q['interval'] ?? null) ? $q['interval'] : '');
        /** @var list<array{field:string,function:string,alias?:string}> $measures */
        $measures = is_array($q['measures'] ?? null) ? array_values($q['measures']) : [];

        $params = [];
        $paramIdx = 1;
        $dateExpr = "date_trunc('{$interval}', \"{$dateField}\")";
        $selectParts = ["{$dateExpr} AS \"date\""];
        foreach ($measures as $m) {
            $selectParts[] = self::buildMeasureExpression($m);
        }

        $sql = 'SELECT '.implode(', ', $selectParts)." FROM \"{$table}\"";
        $filterConditions = [];
        $filterParams = [];
        if (is_array($q['filters'] ?? null) && $q['filters'] !== []) {
            /** @var list<array{field:string,operator:string,value:mixed}> $filters */
            $filters = array_values($q['filters']);
            $res = self::buildFilterClause($filters, $paramIdx);
            $filterConditions[] = $res['clause'];
            $filterParams = array_merge($filterParams, $res['params']);
            $paramIdx = $res['nextOffset'];
        }
        if (is_string($q['startDate'] ?? null) && $q['startDate'] !== '') {
            $filterConditions[] = "\"{$dateField}\" >= \${$paramIdx}";
            $filterParams[] = $q['startDate'];
            $paramIdx++;
        }
        if (is_string($q['endDate'] ?? null) && $q['endDate'] !== '') {
            $filterConditions[] = "\"{$dateField}\" <= \${$paramIdx}";
            $filterParams[] = $q['endDate'];
        }
        if ($filterConditions !== []) {
            $sql .= ' WHERE '.implode(' AND ', $filterConditions);
            $params = array_merge($params, $filterParams);
        }
        $sql .= " GROUP BY {$dateExpr} ORDER BY {$dateExpr} ASC";

        return ['sql' => $sql, 'params' => $params];
    }
}
