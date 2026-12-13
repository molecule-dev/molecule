<?php

declare(strict_types=1);

namespace Molecule\Core;

use Molecule\Contracts\LogWriter;

abstract class StructuredLog implements LogWriter
{
    protected const LEVELS = ['trace' => 10, 'debug' => 20, 'info' => 30, 'warn' => 40, 'error' => 50, 'silent' => 60];

    /** @param array<string,mixed> $options */
    public function __construct(protected readonly array $options = []) {}

    /** @param array<int|string,mixed> $args */
    abstract protected function emit(string $level, array $args): void;

    public function trace(mixed ...$args): void
    {
        $this->emit('trace', $args);
    }

    public function debug(mixed ...$args): void
    {
        $this->emit('debug', $args);
    }

    public function info(mixed ...$args): void
    {
        $this->emit('info', $args);
    }

    public function warn(mixed ...$args): void
    {
        $this->emit('warn', $args);
    }

    public function error(mixed ...$args): void
    {
        $this->emit('error', $args);
    }

    protected function enabled(string $level, string $default = 'trace'): bool
    {
        return self::LEVELS[$level] >= (self::LEVELS[$this->options['level'] ?? $default] ?? 0);
    }

    protected static function encode(mixed $value): string
    {
        return json_encode($value, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE | JSON_PARTIAL_OUTPUT_ON_ERROR) ?: 'null';
    }

    protected static function inspect(mixed $v, bool $quote = false): string
    {
        if (is_string($v)) {
            return $quote ? "'".addcslashes($v, "'\\")."'" : $v;
        }
        if ($v instanceof \Throwable) {
            return $v->getMessage();
        }
        if (is_array($v)) {
            $list = array_is_list($v);
            $parts = [];
            foreach ($v as $key => $val) {
                $parts[] = ($list ? '' : $key.': ').self::inspect($val, true);
            }

            return ($list ? '[ ' : '{ ').implode(', ', $parts).($list ? ' ]' : ' }');
        }

        return self::encode($v);
    }

    /** @param array<int|string,mixed> $args */
    protected static function format(array $args): string
    {
        $args = array_values($args);
        if (! $args) {
            return '';
        }
        $first = array_shift($args);
        $str = self::inspect($first);
        if (is_string($first) && $args) {
            $str = preg_replace_callback('/%[%sdifjoO]/', static function ($match) use (&$args) {
                if ($match[0] === '%%') {
                    return '%';
                }
                if (! $args) {
                    return $match[0];
                }
                $arg = array_shift($args);

                return match ($match[0]) {
                    '%j' => self::encode($arg),'%d','%i','%f' => is_numeric($arg) ? (string) ($match[0] === '%i' ? (int) $arg : (float) $arg) : 'NaN',default => self::inspect($arg)
                };
            }, $str) ?? $str;
        }
        foreach ($args as $arg) {
            $str .= ' '.self::inspect($arg);
        }

        return $str;
    }

    /** @param array<string|int,mixed> $row */
    protected function send(array $row): void
    {
        foreach (['err', 'error'] as $key) {
            $e = $row[$key] ?? null;
            if ($e instanceof \Throwable) {
                $row[$key] = ['type' => $e::class, 'message' => $e->getMessage(), 'stack' => $e->getTraceAsString()];
            }
        }
        $line = self::encode($row)."\n";
        $dest = $this->options['destination'] ?? null;
        if (is_callable($dest)) {
            $dest($line);
        } elseif (is_resource($dest)) {
            fwrite($dest, $line);
        } else {
            file_put_contents('php://stderr', $line, FILE_APPEND);
        }
    }
}
