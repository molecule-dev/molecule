<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Molecule\Core\Payments;
use Molecule\Providers\PaymentsCapture;
use Molecule\Providers\PaymentsCaptureError;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class PaymentCaptureTest extends TestCase
{
    public function test_capture(): void
    {
        $node = new Process(['node', __DIR__.'/published/payment-capture.mjs']);
        $suite = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        self::assertCount(56, $suite['cases']);
        $now = 0;
        $provider = new PaymentsCapture($suite['options'] + ['now' => static function () use (&$now) {
            return $now;
        }], new Payments(['APP_ORIGIN' => 'https://local.example']));
        foreach ($suite['cases'] as $i => $case) {
            $now = $case['time'];
            $method = $case['method'];
            try {
                $actual = $provider->$method(...$case['args']);
                self::assertArrayHasKey('result', $case);
                self::assertSame($case['result'], json_decode(json_encode($actual, JSON_THROW_ON_ERROR), true, flags: JSON_THROW_ON_ERROR), "case $i $method");
            } catch (PaymentsCaptureError $e) {
                self::assertSame($case['error'], $e->getMessage());
                self::assertSame($case['key'], $e->errorKey);
                self::assertSame($case['status'], $e->statusCode);
            }
        }
    }
}
