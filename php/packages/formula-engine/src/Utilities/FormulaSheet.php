<?php

declare(strict_types=1);

namespace Molecule\Utilities;

use DateTimeInterface;
use InvalidArgumentException;
use Throwable;

/**
 * Stateful in-memory single-sheet formula engine with incremental topological recompute
 * and circular-reference (`#CIRC!`) detection.
 */
final class FormulaSheet
{
    private readonly int $numCols;

    private readonly int $numRows;

    /** @var array<string,array{value:mixed,ast:?array<string,mixed>,formula:?string,precedents:array<string,true>,computed:mixed}> */
    private array $cells = [];

    /** @var array<string,array<string,true>> */
    private array $dependents = [];

    /** @param array{numCols?:int,numRows?:int} $config */
    public function __construct(array $config = [])
    {
        $this->numCols = $config['numCols'] ?? 16384;
        $this->numRows = $config['numRows'] ?? 1048576;
    }

    /** @param array{now?:callable():DateTimeInterface} $options */
    public function setValue(string $ref, mixed $value, array $options = []): void
    {
        $coord = $this->refToCoord($ref);
        $this->assignCell($coord, $value, null, null, $options);
    }

    /** @param array{now?:callable():DateTimeInterface} $options */
    public function setFormula(string $ref, string $formula, array $options = []): void
    {
        $coord = $this->refToCoord($ref);
        try {
            $ast = FormulaEngine::parseFormula($formula);
        } catch (Throwable $e) {
            $this->assignCell($coord, FormulaEngine::makeError('#VALUE!', $e->getMessage()), null, $formula, $options);

            return;
        }
        $this->assignCell($coord, null, $ast, $formula, $options);
    }

    /** @param array{now?:callable():DateTimeInterface} $options */
    public function clear(string $ref, array $options = []): void
    {
        $coord = $this->refToCoord($ref);
        $key = FormulaEngine::coordKey($coord);
        if (isset($this->cells[$key])) {
            foreach (array_keys($this->cells[$key]['precedents']) as $dep) {
                unset($this->dependents[$dep][$key]);
            }
        }
        unset($this->cells[$key]);
        $this->recomputeDownstream($key, $options);
    }

    public function getValue(string $ref): mixed
    {
        $coord = $this->refToCoord($ref);
        $key = FormulaEngine::coordKey($coord);

        return isset($this->cells[$key]) ? $this->cells[$key]['computed'] : null;
    }

    public function getFormula(string $ref): ?string
    {
        $coord = $this->refToCoord($ref);
        $key = FormulaEngine::coordKey($coord);

        return $this->cells[$key]['formula'] ?? null;
    }

    /** @param array{now?:callable():DateTimeInterface} $options */
    public function recomputeAll(array $options = []): void
    {
        $keys = array_keys($this->cells);
        $sorted = FormulaEngine::topologicalSort($this->dependentsMap(), $keys);
        $cycleSet = array_fill_keys($sorted['cycle'], true);
        foreach ($sorted['order'] as $k) {
            $this->evaluateKey($k, $options, $cycleSet);
        }
        foreach ($sorted['cycle'] as $k) {
            if (isset($this->cells[$k])) {
                $this->cells[$k]['computed'] = FormulaEngine::makeError('#CIRC!');
            }
        }
    }

    /** @param array{now?:callable():DateTimeInterface} $options */
    public function evaluateFormula(string $formula, array $options = []): mixed
    {
        try {
            $ast = FormulaEngine::parseFormula($formula);
        } catch (Throwable $e) {
            return FormulaEngine::makeError('#VALUE!', $e->getMessage());
        }

        return FormulaEngine::evaluate(
            $ast,
            fn (array $coord): mixed => $this->cells[FormulaEngine::coordKey($coord)]['computed'] ?? null,
            $options,
        );
    }

    /** @return array{col:int,row:int} */
    private function refToCoord(string $ref): array
    {
        $coord = FormulaEngine::parseCellReference($ref);
        if ($coord === null) {
            throw new InvalidArgumentException("Invalid cell reference: {$ref}");
        }
        if ($coord['col'] >= $this->numCols || $coord['row'] >= $this->numRows) {
            throw new InvalidArgumentException("Reference out of bounds: {$ref}");
        }

        return $coord;
    }

    /**
     * @param  array{col:int,row:int}  $coord
     * @param  array<string,mixed>|null  $ast
     * @param  array{now?:callable():DateTimeInterface}  $options
     */
    private function assignCell(array $coord, mixed $value, ?array $ast, ?string $formula, array $options): void
    {
        $key = FormulaEngine::coordKey($coord);
        if (isset($this->cells[$key])) {
            foreach (array_keys($this->cells[$key]['precedents']) as $dep) {
                unset($this->dependents[$dep][$key]);
            }
        }

        /** @var array<string,true> $precedents */
        $precedents = [];
        if ($ast !== null) {
            foreach (FormulaEngine::collectReferences($ast) as $c) {
                $k = FormulaEngine::coordKey($c);
                $precedents[$k] = true;
                $this->dependents[$k][$key] = true;
            }
        }

        $this->cells[$key] = [
            'value' => $value,
            'ast' => $ast,
            'formula' => $formula,
            'precedents' => $precedents,
            'computed' => $value,
        ];

        if ($ast !== null) {
            $this->evaluateKey($key, $options, []);
        }
        $this->recomputeDownstream($key, $options);
    }

    /** @param array{now?:callable():DateTimeInterface} $options */
    private function recomputeDownstream(string $rootKey, array $options): void
    {
        /** @var array<string,true> $affected */
        $affected = [];
        $stack = [$rootKey];
        while ($stack !== []) {
            $k = array_pop($stack);
            foreach (array_keys($this->dependents[$k] ?? []) as $t) {
                if (! isset($affected[$t])) {
                    $affected[$t] = true;
                    $stack[] = $t;
                }
            }
        }
        if ($affected === []) {
            return;
        }
        $keys = array_keys($affected);
        $sorted = FormulaEngine::topologicalSort($this->dependentsMap(), $keys);
        $cycleSet = array_fill_keys($sorted['cycle'], true);
        foreach ($sorted['order'] as $k) {
            $this->evaluateKey($k, $options, $cycleSet);
        }
        foreach ($sorted['cycle'] as $k) {
            if (isset($this->cells[$k])) {
                $this->cells[$k]['computed'] = FormulaEngine::makeError('#CIRC!');
            }
        }
    }

    /**
     * @param  array{now?:callable():DateTimeInterface}  $options
     * @param  array<string,true>  $cycleSet
     */
    private function evaluateKey(string $key, array $options, array $cycleSet): void
    {
        if (! isset($this->cells[$key])) {
            return;
        }
        if (isset($cycleSet[$key])) {
            $this->cells[$key]['computed'] = FormulaEngine::makeError('#CIRC!');

            return;
        }
        $ast = $this->cells[$key]['ast'];
        if ($ast === null) {
            $this->cells[$key]['computed'] = $this->cells[$key]['value'];

            return;
        }

        $value = FormulaEngine::evaluate(
            $ast,
            function (array $coord) use ($cycleSet): mixed {
                $k = FormulaEngine::coordKey($coord);
                if (isset($cycleSet[$k])) {
                    return FormulaEngine::makeError('#CIRC!');
                }

                return $this->cells[$k]['computed'] ?? null;
            },
            $options,
        );
        $this->cells[$key]['computed'] = $value;
        if (FormulaEngine::isError($value)) {
            $this->cells[$key]['value'] = $value;
        }
    }

    /** @return array<string,list<string>> */
    private function dependentsMap(): array
    {
        $out = [];
        foreach ($this->dependents as $k => $set) {
            $out[$k] = array_keys($set);
        }

        return $out;
    }
}
