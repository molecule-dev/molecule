<?php

declare(strict_types=1);

namespace Molecule\Providers;

use RuntimeException;

final class CsvCodec
{
    /** @return list<array<string,string>> */
    public static function parseCSV(string $text, string $delimiter = ',', ?int $maxRows = null): array
    {
        $stripped = preg_replace('/^\xEF\xBB\xBF/', '', $text) ?? $text;
        $rows = self::parseRows($stripped, $delimiter, $maxRows);
        if ($rows === []) {
            return [];
        }
        $headers = $rows[0];
        $result = [];
        $count = count($rows);
        for ($i = 1; $i < $count; $i++) {
            $row = $rows[$i];
            $obj = [];
            foreach ($headers as $j => $header) {
                $obj[$header] = $row[$j] ?? '';
            }
            $result[] = $obj;
        }

        return $result;
    }

    /**
     * @param  list<array<string,mixed>>  $rows
     * @param  list<string>|null  $columns
     */
    public static function formatCSV(array $rows, ?array $columns = null, string $delimiter = ','): string
    {
        if ($rows === []) {
            return '';
        }
        $headers = $columns ?? array_map('strval', array_keys($rows[0]));
        $lines = [implode($delimiter, array_map(static fn (string $h): string => self::escapeField($h, $delimiter), $headers))];
        foreach ($rows as $row) {
            $values = array_map(static fn (string $h): string => self::escapeField($row[$h] ?? null, $delimiter), $headers);
            $lines[] = implode($delimiter, $values);
        }

        return implode("\n", $lines);
    }

    /**
     * @param  list<array<string,mixed>>  $rows
     * @param  list<string>|null  $columns
     */
    public static function formatExcel(array $rows, ?array $columns = null): string
    {
        if ($rows === []) {
            return '<?xml version="1.0"?>'."\n"
                .'<?mso-application progid="Excel.Sheet"?>'."\n"
                .'<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet"><Worksheet ss:Name="Sheet1"><Table></Table></Worksheet></Workbook>';
        }
        $headers = $columns ?? array_map('strval', array_keys($rows[0]));
        $headerRow = '<Row>'.implode('', array_map(static fn (string $h): string => '<Cell><Data ss:Type="String">'.self::escapeXml($h).'</Data></Cell>', $headers)).'</Row>';
        $dataRows = [];
        foreach ($rows as $row) {
            $cells = [];
            foreach ($headers as $h) {
                $val = $row[$h] ?? null;
                $type = (is_int($val) || is_float($val)) ? 'Number' : 'String';
                $cells[] = '<Cell><Data ss:Type="'.$type.'">'.self::escapeXml($val).'</Data></Cell>';
            }
            $dataRows[] = '<Row>'.implode('', $cells).'</Row>';
        }

        return implode("\n", array_merge([
            '<?xml version="1.0"?>',
            '<?mso-application progid="Excel.Sheet"?>',
            '<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">',
            '<Worksheet ss:Name="Sheet1">',
            '<Table>',
            $headerRow,
        ], $dataRows, [
            '</Table>',
            '</Worksheet>',
            '</Workbook>',
        ]));
    }

    /** @return list<list<string>> */
    private static function parseRows(string $text, string $delimiter, ?int $maxRows): array
    {
        $rows = [];
        $currentRow = [];
        $currentField = '';
        $inQuotes = false;
        $len = strlen($text);
        $i = 0;

        $push = static function (array $row) use (&$rows, $maxRows): void {
            /** @var list<string> $row */
            $hasContent = false;
            foreach ($row as $f) {
                if ($f !== '') {
                    $hasContent = true;
                    break;
                }
            }
            if (! $hasContent) {
                return;
            }
            $rows[] = $row;
            if ($maxRows !== null && count($rows) > $maxRows + 1) {
                throw new RuntimeException(
                    "This CSV has more than {$maxRows} rows, and was not read past that. "
                    .'Pass a larger maxImportRows to the provider to import it.'
                );
            }
        };

        while ($i < $len) {
            $char = $text[$i];
            if ($inQuotes) {
                if ($char === '"') {
                    if ($i + 1 < $len && $text[$i + 1] === '"') {
                        $currentField .= '"';
                        $i += 2;

                        continue;
                    }
                    $inQuotes = false;
                    $i++;

                    continue;
                }
                $currentField .= $char;
                $i++;

                continue;
            }
            if ($char === '"') {
                $inQuotes = true;
                $i++;

                continue;
            }
            if ($char === $delimiter) {
                $currentRow[] = $currentField;
                $currentField = '';
                $i++;

                continue;
            }
            if ($char === "\r") {
                if ($i + 1 < $len && $text[$i + 1] === "\n") {
                    $i++;
                }
                $currentRow[] = $currentField;
                $currentField = '';
                $push($currentRow);
                $currentRow = [];
                $i++;

                continue;
            }
            if ($char === "\n") {
                $currentRow[] = $currentField;
                $currentField = '';
                $push($currentRow);
                $currentRow = [];
                $i++;

                continue;
            }
            $currentField .= $char;
            $i++;
        }

        $currentRow[] = $currentField;
        $push($currentRow);

        return $rows;
    }

    private static function escapeField(mixed $value, string $delimiter): string
    {
        if ($value === null) {
            return '';
        }
        $str = is_bool($value) ? ($value ? 'true' : 'false') : (is_scalar($value) ? (string) $value : '');
        $isNumber = is_int($value) || is_float($value) || (is_string($value) && preg_match('/^-?\d+(\.\d+)?$/', $str) === 1);
        if (! $isNumber && preg_match('/^[=+\-@\t\r]/', $str) === 1) {
            $str = "'".$str;
        }
        if (str_contains($str, $delimiter) || str_contains($str, '"') || str_contains($str, "\n") || str_contains($str, "\r")) {
            return '"'.str_replace('"', '""', $str).'"';
        }

        return $str;
    }

    private static function escapeXml(mixed $val): string
    {
        if ($val === null) {
            return '';
        }
        $str = is_bool($val) ? ($val ? 'true' : 'false') : (is_scalar($val) ? (string) $val : '');

        return str_replace(['&', '<', '>', '"'], ['&amp;', '&lt;', '&gt;', '&quot;'], $str);
    }
}
