<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Molecule\Bonds;
use Molecule\Core\TextProvenance;
use Molecule\Providers\Overlap;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class OverlapTest extends TestCase
{
    public function test_overlap(): void
    {
        $ref = new Process(['node', __DIR__.'/published/overlap.mjs']);
        $cases = json_decode($ref->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        self::assertCount(21, $cases);
        $core = new TextProvenance(new Bonds);
        $core->setProvider(new Overlap);
        foreach ($cases as $case) {
            $result = $core->attributeText($case['input']);
            self::assertSame($case['result'], $result);
        }
    }
}
