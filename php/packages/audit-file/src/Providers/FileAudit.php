<?php

declare(strict_types=1);

namespace Molecule\Providers;

use DateTimeImmutable;
use DateTimeInterface;
use Illuminate\Support\Str;
use InvalidArgumentException;
use RuntimeException;
use Throwable;

final class FileAudit
{
    private ?string $path = null;

    private ?string $day = null;

    private const int JSON = JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_LINE_TERMINATORS | JSON_THROW_ON_ERROR;

    public function __construct(private readonly string $directory = './audit-logs', private readonly int $maxFileSize = 10485760, private readonly string $filePrefix = 'audit')
    {
        if (! preg_match('/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/D', $filePrefix)) {
            throw new InvalidArgumentException('Audit file prefix must be a name without path separators.');
        }
        if ($maxFileSize < 1 || $maxFileSize > 9007199254740991) {
            throw new InvalidArgumentException('Audit log rotation size must be positive.');
        }
    }

    /** Compare the opened inode with the directory entry before any read or write.
     * @return resource */
    private function open(string $path, bool $write)
    {
        clearstatcache(true, $path);
        if (is_link($path) || (file_exists($path) && ! is_file($path))) {
            throw new RuntimeException('Unsafe audit file.');
        }
        $mask = umask(0077);
        try {
            $stream = @fopen($path, $write ? 'ab' : 'rb');
        } finally {
            umask($mask);
        }
        if (! $stream) {
            throw new RuntimeException('Cannot open audit file.');
        }
        clearstatcache(true, $path);
        $entry = @lstat($path);
        $actual = fstat($stream);
        if (! $entry || ! $actual || ($entry['mode'] & 0170000) !== 0100000 || $entry['ino'] !== $actual['ino'] || $entry['dev'] !== $actual['dev'] || $actual['nlink'] !== 1 || ! flock($stream, $write ? LOCK_EX : LOCK_SH)) {
            fclose($stream);
            throw new RuntimeException('Unsafe audit file.');
        }

        return $stream;
    }

    /** @param array<string,mixed> $entry */
    public function log(array $entry): void
    {
        $time = new DateTimeImmutable('now', new \DateTimeZone('UTC'));
        $day = $time->format('Y-m-d');
        $record = ['id' => (string) Str::uuid()];
        foreach (['actor', 'action', 'resource', 'resourceId', 'details', 'ip', 'userAgent'] as $field) {
            if (array_key_exists($field, $entry)) {
                $record[$field] = $entry[$field];
            }
        }
        $record['timestamp'] = $time->format('Y-m-d\TH:i:s.v\Z');
        $line = json_encode($record, self::JSON)."\n";
        $prefix = $this->directory.'/'.$this->filePrefix.'-'.$day;
        $path = $this->day === $day && $this->path !== null ? $this->path : $prefix.'.ndjson';
        while (true) {
            $file = $this->open($path, true);
            try {
                $stat = fstat($file);
                if (! $stat) {
                    throw new RuntimeException('Cannot read audit file size.');
                }
                if ($stat['size'] > 0 && $this->maxFileSize < $stat['size'] + strlen($line)) {
                    $path = $prefix.'-'.$time->format('Uv').hrtime(true).'.ndjson';

                    continue;
                }
                if (fwrite($file, $line) !== strlen($line) || ! fflush($file)) {
                    throw new RuntimeException('Audit append failed.');
                }
                $this->path = $path;
                $this->day = $day;

                return;
            } finally {
                fclose($file);
            }
        }
    }

    /** @param array<string,mixed> $query
     * @return list<array<string,mixed>> */
    private function records(array $query): array
    {
        $rows = [];
        $date = static fn ($v) => $v instanceof DateTimeInterface ? DateTimeImmutable::createFromInterface($v) : new DateTimeImmutable($v);
        $start = isset($query['startDate']) ? $date($query['startDate']) : null;
        $end = isset($query['endDate']) ? $date($query['endDate']) : null;
        foreach (@scandir($this->directory) ?: [] as $name) {
            if (! str_starts_with($name, $this->filePrefix) || ! str_ends_with($name, '.ndjson')) {
                continue;
            }
            try {
                $file = $this->open($this->directory.'/'.$name, false);
            } catch (RuntimeException) {
                continue;
            }
            try {
                while (($line = fgets($file)) !== false) {
                    $record = json_decode($line, true);
                    if (! is_array($record) || ! is_string($record['timestamp'] ?? null) || $record['timestamp'] === '') {
                        continue;
                    }
                    foreach (['id', 'actor', 'action', 'resource'] as $field) {
                        if (! is_string($record[$field] ?? null)) {
                            continue 2;
                        }
                    }
                    foreach (['actor', 'action', 'resource', 'resourceId'] as $key) {
                        if (isset($query[$key]) && $query[$key] !== '' && ($record[$key] ?? null) !== $query[$key]) {
                            continue 2;
                        }
                    }
                    try {
                        $time = $date($record['timestamp']);
                    } catch (Throwable) {
                        continue;
                    }
                    if (($start && $time < $start) || ($end && $time > $end)) {
                        continue;
                    }
                    $record['timestamp'] = $time->setTimezone(new \DateTimeZone('UTC'))->format('Y-m-d\TH:i:s.v\Z');
                    $rows[] = $record;
                }
            } finally {
                fclose($file);
            }
        }
        usort($rows, static fn ($a, $b) => strcmp($b['timestamp'], $a['timestamp']) ?: strcmp($b['id'], $a['id']));

        return $rows;
    }

    /** @param array<string,mixed> $options
     * @return array<string,mixed> */
    public function query(array $options = []): array
    {
        $page = $options['page'] ?? 1;
        $perPage = $options['perPage'] ?? 20;
        $rows = $this->records($options);
        $total = count($rows);

        return ['data' => array_slice($rows, ($page - 1) * $perPage, $perPage), 'total' => $total, 'page' => $page, 'perPage' => $perPage, 'totalPages' => (int) ceil($total / $perPage)];
    }

    /** @param array<string,mixed> $options */
    public function export(array $options, string $format): string
    {
        $rows = $this->records($options);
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
