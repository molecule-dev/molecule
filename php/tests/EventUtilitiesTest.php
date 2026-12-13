<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Molecule\Utilities\RecurringSchedule;
use Molecule\Utilities\StackFingerprint;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class EventUtilitiesTest extends TestCase
{
    /** @return array<string,mixed> */
    private function reference(): array
    {
        $process = new Process(['node', __DIR__.'/published/event-utilities.mjs']);

        return json_decode($process->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
    }

    public function test_schedule(): void
    {
        $cases = $this->reference()['cases'];
        self::assertGreaterThanOrEqual(25, count($cases));
        foreach ($cases as $case) {
            $rule = $case['rule'];
            try {
                RecurringSchedule::validateRule($rule);
            } catch (\InvalidArgumentException $e) {
                self::assertSame($case['error'] ?? null, $e->getMessage());

                continue;
            }
            self::assertArrayNotHasKey('error', $case);
            self::assertSame($case['expanded'], RecurringSchedule::expandOccurrences($rule, $case['window'], $case['options']));
            self::assertSame($case['next'], RecurringSchedule::nextOccurrence($rule, $case['window']['start'], $case['options']));
        }
    }

    public function test_stack(): void
    {
        $data = $this->reference();
        self::assertGreaterThanOrEqual(52, count($data['stack']));
        foreach ($data['stack'] as $case) {
            $frames = StackFingerprint::parseStackFrames($case['input']['stack'] ?? null);
            self::assertSame($case['frames'], $frames);
            self::assertSame($case['normalized'], array_map(fn ($frame) => StackFingerprint::normalizeFrame($frame, $case['options']), $frames));
            self::assertSame($case['fingerprint'], StackFingerprint::fingerprintError($case['input'], $case['options']));
        }
        self::assertSame($data['groups'], StackFingerprint::groupErrors($data['errors']));
    }
}
