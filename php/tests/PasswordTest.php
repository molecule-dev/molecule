<?php

declare(strict_types=1);

namespace Molecule\Tests;

use LogicException;
use Molecule\Bonds;
use Molecule\Contracts\PasswordProvider;
use Molecule\Core\Password;
use Molecule\Providers\Bcrypt;
use PHPUnit\Framework\TestCase;
use RangeException;
use Symfony\Component\Process\Process;

final class PasswordTest extends TestCase
{
    public function test_bcrypt_interoperability_and_boundaries(): void
    {
        $core = new Password(new Bonds);
        $states = [$core->hasProvider()];
        try {
            $core->getProvider();
        } catch (LogicException $e) {
            $states[] = $e->getMessage();
        }
        $provider = new Bcrypt;
        $core->setProvider($provider);
        array_push($states, $core->hasProvider(), $core->getProvider() === $provider);
        $password = 'тест'.bin2hex(random_bytes(12));
        $hash = $core->hash($password, 4);
        $node = new Process(['node', __DIR__.'/published/password.mjs']);
        $node->setInput(json_encode(compact('password', 'hash'), JSON_THROW_ON_ERROR))->mustRun();
        $expected = json_decode($node->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        self::assertSame($expected['states'], $states);
        self::assertSame([true, false], $expected['verified']);
        self::assertTrue($core->compare($password, $expected['generated']));
        self::assertFalse($core->compare($password.'!', $expected['generated']));
        $errors = [];
        foreach ([[str_repeat('é', 37), 4], [$password, 3], [$password, 17]] as [$input,$cost]) {
            try {
                $core->hash($input, $cost);
            } catch (RangeException $e) {
                $errors[] = $e->getMessage();
            }
        }
        self::assertCount(3, $errors);
        self::assertSame($expected['errors'], $errors);
        $core->setProvider(new class implements PasswordProvider
        {
            public function hash(string $password, ?int $saltRounds = null): string
            {
                return (string) $saltRounds;
            }

            public function compare(string $password, string $passwordHash): bool
            {
                return hash_equals($passwordHash, $password);
            }
        });
        $costs = [];
        $original = $_ENV['SALT_ROUNDS'] ?? null;
        try {
            foreach (['3', '12', '18', '0', 'invalid'] as $value) {
                $_ENV['SALT_ROUNDS'] = $value;
                $costs[] = $core->hash($password);
            }
        } finally {
            if ($original === null) {
                unset($_ENV['SALT_ROUNDS']);
            } else {
                $_ENV['SALT_ROUNDS'] = $original;
            }
        }
        self::assertSame($expected['costs'], $costs);
    }
}
