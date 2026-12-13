<?php

declare(strict_types=1);

namespace Molecule\Core;

use Molecule\Bonds;

final readonly class I18n
{
    public function __construct(private Bonds $bonds) {}

    public function hasProvider(): bool
    {
        return $this->bonds->isBonded('i18n');
    }

    public function setProvider(object $provider): void
    {
        $this->bonds->bond('i18n', $provider);
    }

    public function getProvider(): object
    {
        if (! $this->hasProvider()) {
            $this->setProvider(new Dictionary);
        }

        return $this->bonds->get('i18n');
    }

    /** @param array<string,mixed>|null $values
     * @param array<string,mixed>|null $options */
    public function t(string $key, ?array $values = null, ?array $options = null): string
    {
        if (! $this->hasProvider()) {
            $fallback = $options['defaultValue'] ?? $key;

            return $values === null ? $fallback : Dictionary::interpolate($fallback, $values);
        }

        return $this->invoke('t', $key, $values, $options);
    }

    private function invoke(string $method, mixed ...$args): mixed
    {
        $fn = [$this->getProvider(), $method];
        if (! is_callable($fn)) {
            throw new \LogicException("Missing translation method $method");
        }

        return $fn(...$args);
    }

    public function getLocale(): string
    {
        return $this->invoke('getLocale');
    }

    public function setLocale(string $locale): void
    {
        $this->invoke('setLocale', $locale);
    }

    /** @param array<string,mixed> $config */
    public function addLocale(array $config): void
    {
        $this->invoke('addLocale', $config);
    }

    /** @param array<string,mixed> $translations */
    public function addTranslations(string $locale, array $translations, ?string $namespace = null): void
    {
        $this->invoke('addTranslations', $locale, $translations, $namespace);
    }

    /** @param array<string,mixed> $module */
    public function registerLocaleModule(array $module): void
    {
        foreach ($module as $key => $value) {
            if (is_array($value) && ! array_is_list($value) && is_string(reset($value))) {
                $this->addTranslations($key === 'zhTW' ? 'zh-TW' : $key, $value);
            }
        }
    }

    /** @param array<string,mixed>|null $options */
    public function formatNumber(float $value, ?array $options = null): string
    {
        return $this->invoke('formatNumber', $value, $options);
    }

    /** @param array<string,mixed>|null $options */
    public function formatDate(\DateTimeInterface|string|float $value, ?array $options = null): string
    {
        return $this->invoke('formatDate', $value, $options);
    }

    /** @param array<string,mixed>|null $options */
    public function formatRelativeTime(\DateTimeInterface|float $value, ?array $options = null): string
    {
        return $this->invoke('formatRelativeTime', $value, $options);
    }
}
