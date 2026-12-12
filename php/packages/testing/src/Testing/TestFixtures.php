<?php

declare(strict_types=1);

namespace Molecule\Testing;

use DateTimeImmutable;
use DateTimeZone;
use Ramsey\Uuid\Uuid;

/**
 * Resource test fixtures matching `@molecule/api-testing`.
 */
final class TestFixtures
{
    /**
     * @param  array{id?:string,username?:string,email?:string,name?:?string,createdAt?:string,updatedAt?:string}  $overrides
     * @return array{id:string,username:string,email:string,name:?string,createdAt:string,updatedAt:string}
     */
    public static function createUserFixture(array $overrides = []): array
    {
        $now = self::nowIso();

        return [
            'id' => $overrides['id'] ?? Uuid::uuid4()->toString(),
            'username' => $overrides['username'] ?? 'user_'.bin2hex(random_bytes(4)),
            'email' => $overrides['email'] ?? bin2hex(random_bytes(4)).'@test.molecule.dev',
            'name' => array_key_exists('name', $overrides) ? $overrides['name'] : null,
            'createdAt' => $overrides['createdAt'] ?? $now,
            'updatedAt' => $overrides['updatedAt'] ?? $now,
        ];
    }

    /**
     * @param  array{id?:string,userId?:string,platform?:string,createdAt?:string,updatedAt?:string}  $overrides
     * @return array{id:string,userId:string,platform:string,createdAt:string,updatedAt:string}
     */
    public static function createDeviceFixture(array $overrides = []): array
    {
        $now = self::nowIso();

        return [
            'id' => $overrides['id'] ?? Uuid::uuid4()->toString(),
            'userId' => $overrides['userId'] ?? Uuid::uuid4()->toString(),
            'platform' => $overrides['platform'] ?? 'web',
            'createdAt' => $overrides['createdAt'] ?? $now,
            'updatedAt' => $overrides['updatedAt'] ?? $now,
        ];
    }

    /**
     * @param  array{userId?:string,deviceId?:string,token?:string,expiresAt?:string}  $overrides
     * @return array{userId:string,deviceId:string,token:string,expiresAt:string}
     */
    public static function createSessionFixture(array $overrides = []): array
    {
        $expires = (new DateTimeImmutable('now', new DateTimeZone('UTC')))
            ->modify('+7 days')
            ->format('Y-m-d\TH:i:s.v\Z');

        return [
            'userId' => $overrides['userId'] ?? Uuid::uuid4()->toString(),
            'deviceId' => $overrides['deviceId'] ?? Uuid::uuid4()->toString(),
            'token' => $overrides['token'] ?? 'test_token_'.bin2hex(random_bytes(8)),
            'expiresAt' => $overrides['expiresAt'] ?? $expires,
        ];
    }

    /**
     * @template T
     *
     * @param  callable(int):T  $factory
     * @return list<T>
     */
    public static function createMany(callable $factory, int $count): array
    {
        $out = [];
        for ($i = 0; $i < $count; $i++) {
            $out[] = $factory($i);
        }

        return $out;
    }

    private static function nowIso(): string
    {
        return (new DateTimeImmutable('now', new DateTimeZone('UTC')))->format('Y-m-d\TH:i:s.v\Z');
    }
}
