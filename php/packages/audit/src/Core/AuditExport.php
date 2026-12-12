<?php

declare(strict_types=1);

namespace Molecule\Core;

use RuntimeException;

final class AuditExport
{
    public const int JSON = JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_LINE_TERMINATORS | JSON_THROW_ON_ERROR;

    /** @param list<array<string,mixed>> $rows */
    public static function encode(array $rows, string $format): string
    {
        if ($format === 'json') {
            return preg_replace_callback('/^ +/m', static fn ($m) => str_repeat(' ', intdiv(strlen($m[0]), 2)), json_encode($rows, self::JSON | JSON_PRETTY_PRINT)) ?? throw new RuntimeException('Cannot format audit JSON.');
        }
        $headers = ['id', 'actor', 'action', 'resource', 'resourceId', 'details', 'ip', 'userAgent', 'timestamp'];
        $lines = [implode(',', $headers)];
        foreach ($rows as $row) {
            $fields = [];
            foreach ($headers as $h) {
                $v = $h === 'details' && isset($row[$h]) ? json_encode($row[$h], self::JSON) : ($row[$h] ?? '');
                $fields[] = strpbrk($v, ",\"\r\n") !== false ? '"'.str_replace('"', '""', $v).'"' : $v;
            }
            $lines[] = implode(',', $fields);
        }

        return implode("\n", $lines);
    }
}
