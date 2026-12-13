<?php

declare(strict_types=1);

namespace Molecule\Core;

use DateTimeInterface;
use InvalidArgumentException;

class Dictionary
{
    use LocaleFormats;

    /** @var array<string,array<string,mixed>> */
    protected array $locales = [];

    /** @var array<string,array<string,mixed>> */
    protected array $translations = [];

    protected bool $simple = false;

    /** @param (\Closure(): float)|null $nowMs */
    public function __construct(protected string $locale = 'en', protected ?\Closure $nowMs = null)
    {
        $this->addLocale(['code' => $locale, 'name' => $locale]);
    }

    public function getLocale(): string
    {
        return $this->locale;
    }

    public function setLocale(string $locale): void
    {
        if (! isset($this->locales[$locale])) {
            throw new InvalidArgumentException('Locale "'.$locale.'" not found');
        }
        $this->locale = $locale;
    }

    /** @return list<array<string,mixed>> */
    public function getLocales(): array
    {
        return array_values($this->locales);
    }

    /** @param array<string,mixed> $config */
    public function addLocale(array $config): void
    {
        $code = $config['code'];
        $this->locales[$code] = $config;
        if ($this->simple) {
            $this->translations[$code] = $config['translations'] ?? [];
        } else {
            $this->translations[$code] ??= [];
        }
    }

    /** @param array<string,mixed> $translations */
    public function addTranslations(string $locale, array $translations, ?string $namespace = null): void
    {
        if (! isset($this->locales[$locale])) {
            $this->addLocale(['code' => $locale, 'name' => $locale]);
        }
        $source = $namespace !== null && $namespace !== '' ? [$namespace => $translations] : $translations;
        $this->translations[$locale] = array_replace_recursive($this->translations[$locale], $this->sanitize($source));
        if ($this->simple) {
            $this->locales[$locale]['translations'] = $this->translations[$locale];
        }
    }

    /** @param array<string,mixed> $data
     * @return array<string,mixed> */
    private function sanitize(array $data): array
    {
        unset($data['__proto__'],$data['constructor'],$data['prototype']);
        foreach ($data as $k => $v) {
            if (is_array($v)) {
                $data[$k] = $this->sanitize($v);
            }
        }

        return $data;
    }

    /** @param array<string,mixed> $obj */
    public static function getNestedValue(array $obj, string $key): ?string
    {
        if (is_string($obj[$key] ?? null)) {
            return $obj[$key];
        }
        $current = $obj;
        foreach (explode('.', $key) as $part) {
            if (! is_array($current)) {
                return null;
            }
            $current = $current[$part] ?? null;
        }

        return is_string($current) ? $current : null;
    }

    /** @param array<string,mixed> $values */
    public static function interpolate(string $text, array $values): string
    {
        return preg_replace_callback('/\{\{\s*(\w+)\s*\}\}/', static function (array $m) use ($values) {
            $key = $m[1];
            if (! array_key_exists($key, $values)) {
                return '{{'.$key.'}}';
            }
            $v = $values[$key];

            return match (true) {
                $v instanceof DateTimeInterface => $v->format('n/j/Y'),$v === null => 'null',is_bool($v) => $v ? 'true' : 'false',default => (string) $v
            };
        }, $text) ?? $text;
    }

    /** @param array<string,mixed>|null $values
     * @param array<string,mixed>|null $options */
    public function t(string $key, ?array $values = null, ?array $options = null): string
    {
        $locale = $options['locale'] ?? $this->locale;
        $keys = [$key];
        if ($this->simple && isset($options['count'])) {
            $count = $options['count'];
            $keys = [$key.'_'.self::getPluralForm($count, $locale), $key.'_other', $key];
            $values = ($values ?? []) + compact('count');
        }
        foreach ([$locale, 'en'] as $language) {
            foreach ($keys as $lookup) {
                $value = self::getNestedValue($this->translations[$language] ?? [], $lookup);
                if ($value !== null) {
                    break 2;
                }
            }
        }
        $value ??= $options['defaultValue'] ?? $key;

        return $values === null ? $value : self::interpolate($value, $values);
    }

    public function exists(string $key): bool
    {
        return self::getNestedValue($this->translations[$this->locale] ?? [], $key) !== null || ($this->simple && self::getNestedValue($this->translations['en'] ?? [], $key) !== null);
    }

    public function getDirection(): string
    {
        if ($this->simple) {
            return $this->locales[$this->locale]['direction'] ?? 'ltr';
        }

        return in_array(explode('-', $this->locale)[0], ['ar', 'he', 'fa', 'ur', 'ps', 'sd', 'yi'], true) ? 'rtl' : 'ltr';
    }
}
