<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Bonds;
use Molecule\Core\Database;
use Molecule\Core\DataStore;
use RuntimeException;
use Throwable;

final class CsvImportExport
{
    private const DEFAULT_MAX_IMPORT_BYTES = 52428800;

    private const DEFAULT_MAX_IMPORT_ROWS = 250000;

    private string $delimiter;

    private int $defaultBatchSize;

    private int $maxExportRows;

    private int $maxImportBytes;

    private int $maxImportRows;

    /** @var array<string,array<string,mixed>> */
    private array $jobs = [];

    /**
     * @param  array{
     *     delimiter?:string,
     *     defaultBatchSize?:int,
     *     maxExportRows?:int,
     *     maxImportBytes?:int,
     *     maxImportRows?:int
     * }  $options
     */
    public function __construct(
        private readonly DataStore|Bonds $store,
        array $options = [],
    ) {
        $this->delimiter = $options['delimiter'] ?? ',';
        $this->defaultBatchSize = $options['defaultBatchSize'] ?? 1000;
        $this->maxExportRows = $options['maxExportRows'] ?? 50000;
        $this->maxImportBytes = $options['maxImportBytes'] ?? self::DEFAULT_MAX_IMPORT_BYTES;
        $this->maxImportRows = $options['maxImportRows'] ?? self::DEFAULT_MAX_IMPORT_ROWS;
    }

    /**
     * @param  string|resource  $data
     * @param  array<string,mixed>  $importOptions
     * @return array<string,mixed>
     */
    public function importCSV(string $table, mixed $data, array $importOptions = []): array
    {
        return $this->importCsvRows($table, $data, $importOptions);
    }

    /**
     * @param  string|resource  $data
     * @param  array<string,mixed>  $importOptions
     * @return array<string,mixed>
     */
    public function importCsvRows(string $table, mixed $data, array $importOptions = []): array
    {
        $jobId = self::uuid4();
        $this->jobs[$jobId] = ['jobId' => $jobId, 'status' => 'processing'];
        try {
            if (is_resource($data)) {
                $text = '';
                $bytes = 0;
                while (! feof($data)) {
                    $chunk = fread($data, 8192);
                    if ($chunk === false || $chunk === '') {
                        break;
                    }
                    $bytes += strlen($chunk);
                    if ($bytes > $this->maxImportBytes) {
                        throw self::tooLarge($this->maxImportBytes);
                    }
                    $text .= $chunk;
                }
            } elseif (is_string($data)) {
                if (strlen($data) > $this->maxImportBytes) {
                    throw self::tooLarge($this->maxImportBytes);
                }
                $text = $data;
            } else {
                throw new RuntimeException('CSV input must be a string or stream resource.');
            }
            $rows = CsvCodec::parseCSV($text, $this->delimiter, $this->maxImportRows);
            $result = $this->processImport($table, $rows, $importOptions, $jobId);
            $this->jobs[$jobId] = ['jobId' => $jobId, 'status' => 'completed', 'result' => $result];

            return $result;
        } catch (Throwable $err) {
            $this->jobs[$jobId] = ['jobId' => $jobId, 'status' => 'failed', 'error' => $err->getMessage()];
            throw $err;
        }
    }

    /**
     * @param  list<mixed>  $data
     * @param  array<string,mixed>  $importOptions
     * @return array<string,mixed>
     */
    public function importJSON(string $table, array $data, array $importOptions = []): array
    {
        $jobId = self::uuid4();
        $this->jobs[$jobId] = ['jobId' => $jobId, 'status' => 'processing'];
        try {
            $rows = [];
            foreach ($data as $item) {
                $rows[] = is_array($item) ? $item : ['value' => $item];
            }
            $result = $this->processImport($table, $rows, $importOptions, $jobId);
            $this->jobs[$jobId] = ['jobId' => $jobId, 'status' => 'completed', 'result' => $result];

            return $result;
        } catch (Throwable $err) {
            $this->jobs[$jobId] = ['jobId' => $jobId, 'status' => 'failed', 'error' => $err->getMessage()];
            throw $err;
        }
    }

    /** @param array<string,mixed>|null $query */
    public function exportCSV(string $table, ?array $query = null): string
    {
        $rows = $this->resolveStore()->findMany($table, $this->buildFindOptions($query));
        $columns = is_array($query['columns'] ?? null) ? array_values(array_map('strval', $query['columns'])) : null;

        return CsvCodec::formatCSV($rows, $columns, $this->delimiter);
    }

    /**
     * @param  array<string,mixed>|null  $query
     * @return list<array<string,mixed>>
     */
    public function exportJSON(string $table, ?array $query = null): array
    {
        return $this->resolveStore()->findMany($table, $this->buildFindOptions($query));
    }

    /** @param array<string,mixed>|null $query */
    public function exportExcel(string $table, ?array $query = null): string
    {
        $rows = $this->resolveStore()->findMany($table, $this->buildFindOptions($query));
        $columns = is_array($query['columns'] ?? null) ? array_values(array_map('strval', $query['columns'])) : null;

        return CsvCodec::formatExcel($rows, $columns);
    }

    /** @return array<string,mixed> */
    public function getJobStatus(string $jobId): array
    {
        return $this->jobs[$jobId] ?? ['jobId' => $jobId, 'status' => 'pending'];
    }

    private function resolveStore(): DataStore
    {
        if ($this->store instanceof DataStore) {
            return $this->store;
        }

        return (new Database($this->store))->getStore();
    }

    /**
     * @param  array<string,mixed>|null  $query
     * @return array<string,mixed>
     */
    private function buildFindOptions(?array $query): array
    {
        $operatorMap = [
            'eq' => '=',
            'neq' => '!=',
            'gt' => '>',
            'gte' => '>=',
            'lt' => '<',
            'lte' => '<=',
            'in' => 'in',
            'notIn' => 'not_in',
            'like' => 'like',
        ];
        $options = [];
        if (is_array($query['filters'] ?? null) && $query['filters'] !== []) {
            $where = [];
            foreach ($query['filters'] as $f) {
                if (! is_array($f)) {
                    continue;
                }
                $op = is_string($f['operator'] ?? null) ? ($operatorMap[$f['operator']] ?? '=') : '=';
                $where[] = [
                    'field' => is_string($f['field'] ?? null) ? $f['field'] : '',
                    'operator' => $op,
                    'value' => $f['value'] ?? null,
                ];
            }
            $options['where'] = $where;
        }
        if (is_array($query['columns'] ?? null) && $query['columns'] !== []) {
            $options['select'] = array_values($query['columns']);
        }
        if (is_array($query['orderBy'] ?? null) && $query['orderBy'] !== []) {
            $options['orderBy'] = $query['orderBy'];
        }
        $limit = is_int($query['limit'] ?? null) ? $query['limit'] : $this->maxExportRows;
        $options['limit'] = min($limit, $this->maxExportRows);

        return $options;
    }

    /**
     * @param  list<array<string,mixed>>  $rows
     * @param  array<string,mixed>  $options
     * @return array<string,mixed>
     */
    private function processImport(string $table, array $rows, array $options, string $jobId): array
    {
        $batchSize = max(1, is_int($options['batchSize'] ?? null) ? $options['batchSize'] : $this->defaultBatchSize);
        $mapping = is_array($options['mapping'] ?? null) ? $options['mapping'] : null;
        $validateRow = is_callable($options['validateRow'] ?? null) ? $options['validateRow'] : null;
        $onProgress = is_callable($options['onProgress'] ?? null) ? $options['onProgress'] : null;
        $skipDuplicates = ($options['skipDuplicates'] ?? false) === true;

        $store = $this->resolveStore();
        $importedRows = 0;
        $skippedRows = 0;
        $errors = [];
        $totalRows = count($rows);

        for ($i = 0; $i < $totalRows; $i += $batchSize) {
            $batch = array_slice($rows, $i, $batchSize);
            foreach ($batch as $j => $row) {
                $rowIndex = $i + $j + 1;
                if ($mapping !== null) {
                    $mapped = [];
                    foreach ($row as $k => $v) {
                        $dest = is_string($mapping[$k] ?? null) ? $mapping[$k] : (string) $k;
                        $mapped[$dest] = $v;
                    }
                    $row = $mapped;
                }
                if ($validateRow !== null && ! $validateRow($row)) {
                    $skippedRows++;

                    continue;
                }
                try {
                    $store->create($table, $row);
                    $importedRows++;
                } catch (Throwable $err) {
                    $msg = $err->getMessage();
                    if ($skipDuplicates && self::isDuplicateError($msg)) {
                        $skippedRows++;
                    } else {
                        $errors[] = ['row' => $rowIndex, 'message' => $msg];
                        $skippedRows++;
                    }
                }
            }
            if ($onProgress !== null) {
                $processed = min($i + $batchSize, $totalRows);
                $onProgress([
                    'processed' => $processed,
                    'total' => $totalRows,
                    'percentage' => (int) round(($processed / $totalRows) * 100),
                ]);
            }
        }

        return [
            'jobId' => $jobId,
            'totalRows' => $totalRows,
            'importedRows' => $importedRows,
            'skippedRows' => $skippedRows,
            'errors' => $errors,
        ];
    }

    private static function isDuplicateError(string $message): bool
    {
        $lower = strtolower($message);

        return str_contains($lower, 'duplicate key')
            || str_contains($lower, 'unique constraint')
            || str_contains($lower, 'unique_violation')
            || str_contains($lower, 'already exists');
    }

    private static function tooLarge(int $maxBytes): RuntimeException
    {
        return new RuntimeException(
            "This import is larger than {$maxBytes} bytes, and was not read past that. "
            .'Pass a larger maxImportBytes to the provider to import it.'
        );
    }

    private static function uuid4(): string
    {
        $b = random_bytes(16);
        $b[6] = chr((ord($b[6]) & 0x0F) | 0x40);
        $b[8] = chr((ord($b[8]) & 0x3F) | 0x80);

        return vsprintf('%s%s-%s-%s-%s-%s%s%s', str_split(bin2hex($b), 4));
    }
}
