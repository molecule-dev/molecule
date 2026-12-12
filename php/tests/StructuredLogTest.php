<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Illuminate\Http\Client\Factory;
use Molecule\Providers\Axiom;
use Molecule\Providers\AxiomLogger;
use Molecule\Providers\Pino;
use Molecule\Providers\Winston;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class StructuredLogTest extends TestCase
{
    public function test_pino(): void
    {
        $this->compare('pino');
    }

    public function test_winston(): void
    {
        $this->compare('winston');
    }

    public function test_axiom(): void
    {
        $this->compare('axiom');
    }

    private function compare(string $kind): void
    {
        $ref = new Process(['node', __DIR__.'/published/log.mjs']);
        $data = json_decode($ref->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        self::assertCount(11, $data['calls']);
        $count = 0;
        foreach ($data['cases'] as $case) {
            if ($case['kind'] !== $kind) {
                continue;
            }
            $count++;
            $rows = [];
            $options = ['level' => $case['level'], 'name' => 'test', 'destination' => static function (string $line) use (&$rows): void {
                $row = json_decode($line, true, flags: JSON_THROW_ON_ERROR);
                unset($row['timestamp'],$row['time'],$row['hostname'],$row['pid']);
                $rows[] = $row;
            }];
            $logger = match ($kind) {
                'pino' => new Pino($options),
                'winston' => new Winston($options),
                default => new AxiomLogger(new Axiom(new Factory, 'fixture', 'test', ['service' => 'test', 'env' => 'spec', 'beforeSend' => static function (array $row) use (&$rows): null {
                    unset($row['_time']);
                    $rows[] = array_replace(array_intersect_key($row, ['service' => 1, 'env' => 1]), $row);

                    return null;
                }]), $options, null)
            };
            foreach ($data['calls'] as $call) {
                $method = array_shift($call);
                $logger->$method(...$call);
            }
            if ($logger instanceof AxiomLogger) {
                $logger->shutdown();
            }
            self::assertCount(count($case['rows']), $rows);
            foreach ($rows as $i => $row) {
                self::assertSame($case['rows'][$i], $row);
            }
        }
        self::assertSame($kind === 'axiom' ? 3 : 4, $count);
    }
}
