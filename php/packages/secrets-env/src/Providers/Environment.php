<?php

declare(strict_types=1);

namespace Molecule\Providers;

use InvalidArgumentException;
use RuntimeException;

final class Environment implements Secrets
{
    /** @var array<string,string>|null */
    private ?array $cache = null;

    /** @param non-empty-list<string> $layers */
    public function __construct(private readonly array $layers = ['.env'], private readonly bool $override = false) {}

    /** @return array<string,string> */
    private function read(string $path): array
    {
        if (! file_exists($path)) {
            return [];
        }
        $lines = file($path, FILE_IGNORE_NEW_LINES);
        if ($lines === false) {
            throw new RuntimeException('Cannot read secret file');
        }
        $values = [];
        foreach ($lines as $line) {
            $line = trim($line);
            if (str_starts_with($line, '#') || ! preg_match('/^([^=]+)=(.*)$/D', $line, $parts)) {
                continue;
            }
            $value = trim($parts[2]);
            $quoted = str_starts_with($value, '"');
            if (($quoted && str_ends_with($value, '"')) || (str_starts_with($value, "'") && str_ends_with($value, "'"))) {
                $value = substr($value, 1, -1);
            }
            $values[trim($parts[1])] = $quoted ? strtr($value, ['\\n' => "\n", '\\r' => "\r", '\\t' => "\t", '\\"' => '"', '\\\\' => '\\']) : $value;
        }

        return $values;
    }

    /** @return array<string,string> */
    private function values(): array
    {
        if ($this->cache === null) {
            $this->cache = array_replace([], ...array_map($this->read(...), $this->layers));
        }

        return $this->cache;
    }

    private function system(string $key): ?string
    {
        $value = $_ENV[$key] ?? getenv($key);

        return is_string($value) ? $value : null;
    }

    public function get(string $key): ?string
    {
        $value = $this->system($key);
        if (! $this->override && $value !== null) {
            return $value;
        }

        return $this->values()[$key] ?? $value;
    }

    public function getMany(array $keys): array
    {
        $this->values();

        return array_combine($keys, array_map($this->get(...), $keys));
    }

    private function sync(string $key, ?string $value): void
    {
        if ($value === null) {
            unset($_ENV[$key],$_SERVER[$key]);
            putenv($key);
        } else {
            $_ENV[$key] = $value;
            $_SERVER[$key] = $value;
            putenv("$key=$value");
        }
    }

    /** @param list<string> $keys */
    public function syncToEnv(array $keys): void
    {
        $values = $this->values();
        foreach ($keys as $key) {
            if (isset($values[$key]) && ($this->override || $this->system($key) === null)) {
                $this->sync($key, $values[$key]);
            }
        }
    }

    public function set(string $key, string $value): void
    {
        $this->update($key, $value);
    }

    public function delete(string $key): void
    {
        $this->update($key, null);
    }

    private function update(string $key, ?string $value): void
    {
        if (! preg_match('/^[A-Za-z_][A-Za-z0-9_]*$/D', $key)) {
            throw new InvalidArgumentException('Invalid environment variable name.');
        }
        if ($value !== null && str_contains($value, "\0")) {
            throw new InvalidArgumentException('Environment variables cannot contain NUL.');
        }
        $path = $this->layers[array_key_last($this->layers)];
        $target = realpath($path);
        if (($target === false && is_link($path)) || ($target !== false && ! is_writable($target))) {
            throw new RuntimeException('Cannot update secret file');
        }
        $target = $target ?: $path;
        $lock = fopen($target.'.lock', 'c');
        if (! $lock || ! flock($lock, LOCK_EX)) {
            throw new RuntimeException('Cannot lock secret file');
        }
        try {
            $values = $this->read($target);
            if ($value === null) {
                unset($values[$key]);
            } else {
                $values[$key] = $value;
            }
            $lines = [];
            foreach ($values as $name => $item) {
                if (preg_match('/[\s"\x27#\x5c]/u', $item)) {
                    $item = '"'.strtr($item, ['\\' => '\\\\', "\n" => '\\n', "\r" => '\\r', "\t" => '\\t', '"' => '\\"']).'"';
                }
                $lines[] = "$name=$item";
            }
            $text = implode("\n", $lines)."\n";
            $tmp = $target.'.'.bin2hex(random_bytes(16)).'.tmp';
            $file = fopen($tmp, 'xb');
            if (! $file) {
                throw new RuntimeException('Cannot create temporary secret file');
            }
            try {
                if (! chmod($tmp, 0600) || fwrite($file, $text) !== strlen($text) || ! fflush($file) || ! rename($tmp, $target)) {
                    throw new RuntimeException('Cannot save secret file');
                }
            } finally {
                fclose($file);
                if (file_exists($tmp)) {
                    unlink($tmp);
                }
            }
            $this->cache = null;
            $this->sync($key, $value);
        } finally {
            fclose($lock);
        }
    }

    public function isAvailable(): bool
    {
        return true;
    }
}
