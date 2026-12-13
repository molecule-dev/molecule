<?php

declare(strict_types=1);

namespace Molecule\Testing;

/**
 * Call-recording spy matching `@molecule/api-testing`'s `createSpy`.
 */
final class Spy
{
    /** @var list<array{args:list<mixed>,result:mixed}> */
    public array $calls = [];

    /** @var callable|null */
    private readonly mixed $implementation;

    public function __construct(?callable $implementation = null)
    {
        $this->implementation = $implementation;
    }

    public function __invoke(mixed ...$args): mixed
    {
        $idx = count($this->calls);
        $this->calls[$idx] = ['args' => array_values($args), 'result' => null];
        if ($this->implementation !== null) {
            $result = ($this->implementation)(...$args);
            $this->calls[$idx]['result'] = $result;

            return $result;
        }

        return null;
    }

    public function callCount(): int
    {
        return count($this->calls);
    }

    public function reset(): void
    {
        $this->calls = [];
    }
}
