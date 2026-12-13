<?php

declare(strict_types=1);

namespace Molecule\Providers;

use LogicException;
use Molecule\Core\Config;

final class EnvConfig
{
    /** @param array<string,string> $environment */
    public function __construct(private array $environment) {}

    public function get(string $key, mixed $defaultValue = null): mixed
    {
        return $this->environment[$key] ?? $defaultValue;
    }

    public function getRequired(string $key): string
    {
        return $this->environment[$key] ?? throw new LogicException("Required configuration '$key' is not set.");
    }

    /** @return array<string,string> */
    public function getAll(): array
    {
        return $this->environment;
    }

    public function has(string $key): bool
    {
        return isset($this->environment[$key]);
    }

    public function set(string $key, mixed $value): void
    {
        $this->environment[$key] = self::stringify($value);
    }

    private static function stringify(mixed $value): string
    {
        return match (true) {
            $value === null => 'null',
            is_bool($value) => $value ? 'true' : 'false',
            is_array($value) && array_is_list($value) => implode(',', array_map(static fn ($v) => $v === null ? '' : self::stringify($v), $value)),
            is_scalar($value) => (string) $value,
            default => '[object Object]',
        };
    }

    /** @param list<array<string,mixed>> $schema
     * @return array{valid:bool,errors:list<array{key:string,message:string}>,warnings:list<mixed>} */
    public function validate(array $schema): array
    {
        $errors = [];
        foreach ($schema as $entry) {
            $key = $entry['key'];
            $value = $this->environment[$key] ?? null;
            if ($value === null) {
                if ($entry['required'] ?? false) {
                    $errors[] = ['key' => $key, 'message' => "Required configuration '$key' is not set."];
                }

                continue;
            }
            $error = static function (string $suffix) use (&$errors, $key): void {
                $errors[] = ['key' => $key, 'message' => "Configuration '$key' $suffix."];
            };
            switch ($entry['type'] ?? 'string') {
                case 'number':
                    $number = Config::number($value);
                    if ($number === null) {
                        $error('must be a number');
                    } else {
                        if (isset($entry['min']) && $number < $entry['min']) {
                            $error('must be at least '.$entry['min']);
                        }
                        if (isset($entry['max']) && $number > $entry['max']) {
                            $error('must be at most '.$entry['max']);
                        }
                    }
                    break;
                case 'boolean':
                    if (! in_array(strtolower($value), ['true', 'false', '1', '0'], true)) {
                        $error('must be a boolean (true/false/1/0)');
                    }
                    break;
                case 'json':
                    if (! json_validate($value)) {
                        $error('must be valid JSON');
                    }
                    break;
            }
            $pattern = $entry['pattern'] ?? '';
            if ($pattern !== '' && ! preg_match('~'.str_replace('~', '\\~', $pattern).'~uD', $value)) {
                $error("does not match pattern '$pattern'");
            }
            if (isset($entry['enum']) && ! in_array($value, $entry['enum'], true)) {
                $error('must be one of: '.implode(', ', $entry['enum']));
            }
        }

        return ['valid' => ! $errors, 'errors' => $errors, 'warnings' => []];
    }
}
