<?php

declare(strict_types=1);

namespace Molecule\Catalogs;

use Composer\InstalledVersions;
use DateTimeInterface;
use InvalidArgumentException;
use RuntimeException;

/**
 * Read the dictionaries exported by an API locale package in isolation.
 *
 * @phpstan-type Dictionary array{export: string, messages: array<string, string>}
 */
final readonly class Locales
{
    /** @var array<string, Dictionary> */
    private array $languages;

    public function __construct(string $package)
    {
        if (! preg_match('~^@molecule/api-locales-([a-z0-9-]+)$~D', $package, $match)) {
            throw new InvalidArgumentException("Invalid locale package: $package");
        }

        $name = 'molecule/api-locales-'.$match[1];
        if (! InstalledVersions::isInstalled($name)) {
            throw new InvalidArgumentException("Unknown locale package: $package");
        }
        $file = InstalledVersions::getInstallPath($name).'/messages.json';
        if (! is_file($file)) {
            throw new InvalidArgumentException("Unknown locale package: $package");
        }

        $json = file_get_contents($file);
        if ($json === false) {
            throw new RuntimeException("Cannot read locale package: $package");
        }

        /** @var array<string, Dictionary> $languages */
        $languages = json_decode($json, true, flags: JSON_THROW_ON_ERROR);
        $this->languages = $languages;
    }

    /** @return list<string> */
    public function languages(): array
    {
        return array_keys($this->languages);
    }

    /** @return array<string, string>|null */
    public function messages(string $locale): ?array
    {
        return $this->languages[$locale]['messages'] ?? null;
    }

    /** @return array<string, array<string, string>> */
    public function exports(): array
    {
        $exports = [];
        foreach ($this->languages as $entry) {
            $exports[$entry['export']] = $entry['messages'];
        }
        ksort($exports);

        return $exports;
    }

    /** @param array<string, scalar|DateTimeInterface> $values */
    public function t(string $key, string $locale = 'en', ?array $values = null, ?string $defaultValue = null): string
    {
        $text = $this->messages($locale)[$key] ?? $this->messages('en')[$key] ?? $defaultValue ?? $key;
        if ($values === null) {
            return $text;
        }

        return preg_replace_callback('/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/u', static function (array $match) use ($values): string {
            $value = $values[$match[1]] ?? null;

            return match (true) {
                $value instanceof DateTimeInterface => $value->format('n/j/Y'),
                is_bool($value) => $value ? 'true' : 'false',
                $value === null => '{{'.$match[1].'}}',
                default => (string) $value,
            };
        }, $text) ?? throw new RuntimeException(preg_last_error_msg());
    }
}
