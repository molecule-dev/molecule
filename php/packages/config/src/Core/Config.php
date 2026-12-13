<?php

declare(strict_types=1);

namespace Molecule\Core;

use LogicException;
use Molecule\Bonds;

final readonly class Config
{
    public function __construct(private Bonds $registry) {}

    public function setProvider(object $provider): void
    {
        $this->registry->bond('config', $provider);
    }

    public function hasProvider(): bool
    {
        return $this->registry->isBonded('config');
    }

    public function getProvider(): object
    {
        return $this->registry->get('config') ?? throw new LogicException('No configuration provider set. Call setProvider() first.');
    }

    private function call(string $method, mixed ...$args): mixed
    {
        $call = [$this->getProvider(), $method];
        if (! is_callable($call)) {
            if ($method === 'validate') {
                throw new LogicException('Current configuration provider does not support validation.');
            }
            throw new LogicException("Missing configuration method $method");
        }

        return $call(...$args);
    }

    public function get(string $key, mixed $defaultValue = null): mixed
    {
        return $this->call('get', $key, $defaultValue);
    }

    public function getRequired(string $key): mixed
    {
        return $this->call('getRequired', $key);
    }

    public function getString(string $key, ?string $defaultValue = null): ?string
    {
        return $this->get($key, $defaultValue);
    }

    public static function number(string $value): ?float
    {
        $value = trim($value);
        if ($value === '') {
            return 0.0;
        }
        if (in_array($value, ['Infinity', '+Infinity', '-Infinity'], true)) {
            return $value[0] === '-' ? -INF : INF;
        }
        if (preg_match('/^0(?:x[0-9a-f]+|o[0-7]+|b[01]+)$/iD', $value)) {
            return (float) intval(substr($value, 2), match (strtolower($value[1])) {
                'x' => 16,'o' => 8,default => 2
            });
        }

        return is_numeric($value) ? (float) $value : null;
    }

    public function getNumber(string $key, ?float $defaultValue = null): ?float
    {
        $value = $this->getString($key);

        return $value === null ? $defaultValue : (self::number($value) ?? $defaultValue);
    }

    public function getBoolean(string $key, ?bool $defaultValue = null): ?bool
    {
        $value = $this->getString($key);

        return $value === null ? $defaultValue : in_array(strtolower($value), ['true', '1', 'yes'], true);
    }

    public function getJson(string $key, mixed $defaultValue = null): mixed
    {
        $value = $this->getString($key);
        if ($value === null || ! json_validate($value)) {
            return $defaultValue;
        }

        return json_decode($value, true, flags: JSON_THROW_ON_ERROR);
    }

    public function has(string $key): bool
    {
        return $this->call('has', $key);
    }

    /** @param list<array<string,mixed>> $schema
     * @return array<string,mixed> */
    public function validate(array $schema): array
    {
        return $this->call('validate', $schema);
    }
}
