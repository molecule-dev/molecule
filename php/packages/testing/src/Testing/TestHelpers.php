<?php

declare(strict_types=1);

namespace Molecule\Testing;

use Ramsey\Uuid\Uuid;
use RuntimeException;
use Throwable;

/**
 * Test helper utilities matching `@molecule/api-testing`.
 */
final class TestHelpers
{
    public static function wait(int $ms): void
    {
        if ($ms > 0) {
            usleep($ms * 1000);
        }
    }

    /**
     * @param  callable():bool  $condition
     * @param  array{timeout?:int,interval?:int}  $options
     */
    public static function waitFor(callable $condition, array $options = []): void
    {
        $timeout = $options['timeout'] ?? 5000;
        $interval = $options['interval'] ?? 100;
        $deadline = hrtime(true) + $timeout * 1000000;

        for (; ;) {
            if ($condition()) {
                return;
            }
            if (hrtime(true) >= $deadline) {
                break;
            }
            self::wait($interval);
        }

        throw new RuntimeException("waitFor timed out after {$timeout}ms");
    }

    /**
     * @param  class-string<Throwable>|null  $errorType
     */
    public static function expectThrows(callable $fn, ?string $errorType = null): Throwable
    {
        $sentinel = new RuntimeException('Expected function to throw');
        try {
            $fn();
            throw $sentinel;
        } catch (Throwable $error) {
            if ($error === $sentinel) {
                throw $error;
            }
            if ($errorType !== null && ! ($error instanceof $errorType)) {
                $shortExpected = str_contains($errorType, '\\') ? substr($errorType, (int) strrpos($errorType, '\\') + 1) : $errorType;
                $shortActual = str_contains($error::class, '\\') ? substr($error::class, (int) strrpos($error::class, '\\') + 1) : $error::class;
                throw new RuntimeException("Expected error of type {$shortExpected}, got {$shortActual}", 0, $error);
            }

            return $error;
        }
    }

    public static function createSpy(?callable $implementation = null): Spy
    {
        return new Spy($implementation);
    }

    public static function randomString(int $length = 10): string
    {
        $chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
        $max = strlen($chars) - 1;
        $out = '';
        for ($i = 0; $i < $length; $i++) {
            $out .= $chars[random_int(0, $max)];
        }

        return $out;
    }

    public static function randomEmail(): string
    {
        return self::randomString(8).'@test.molecule.dev';
    }

    public static function randomUUID(): string
    {
        return Uuid::uuid4()->toString();
    }
}
