<?php

declare(strict_types=1);

namespace Molecule;

use Closure;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Str;
use Throwable;

final class DeviceService
{
    /** @var array<int,Closure(?string):void> */
    private array $listeners = [];

    public function __construct(private readonly Bonds $registry) {}

    /** @param Closure(?string):void $listener */
    public function onRevoked(Closure $listener): Closure
    {
        $key = spl_object_id($listener);
        $this->listeners[$key] = $listener;

        return function () use ($key): void {
            unset($this->listeners[$key]);
        };
    }

    private function revoked(?string $id): void
    {
        foreach ($this->listeners as $listener) {
            $listener($id);
        }
    }

    /** @param array<string,mixed> $event */
    public function track(array $event): void
    {
        try {
            $this->registry->getAnalytics()->track($event);
        } catch (Throwable) {
            $this->registry->getLogger()->debug('Device analytics failed');
        }
    }

    public function createOrUpdate(string $userId, string $deviceName): ?string
    {
        try {
            $row = DB::table('devices')->where(['userId' => $userId, 'name' => $deviceName])->where('expiresAt', '>', time())->first();
            if ($row) {
                $this->updateLastSeen($row->id);

                return $row->id;
            }

            return $this->register($userId, $deviceName, time() + (int) env('JWT_EXPIRES_TIME', 604800));
        } catch (Throwable) {
            $this->registry->getLogger()->error('Device registration failed');

            return null;
        }
    }

    public function register(string $userId, string $name, int $expiresAt): string
    {
        $id = (string) Str::uuid();
        $now = now()->format('Y-m-d\TH:i:s.v\Z');
        DB::table('devices')->insert(compact('id', 'userId', 'name', 'expiresAt') + ['createdAt' => $now, 'updatedAt' => $now]);
        $this->track(['name' => 'device.registered', 'userId' => $userId, 'properties' => ['deviceId' => $id]]);

        return $id;
    }

    public function updateLastSeen(string $deviceId): void
    {
        DB::table('devices')->where('id', $deviceId)->update(['updatedAt' => now()->format('Y-m-d\TH:i:s.v\Z')]);
    }

    public function exists(string $deviceId): bool
    {
        return DB::table('devices')->where('id', $deviceId)->exists();
    }

    public function delete(string $deviceId): void
    {
        DB::table('devices')->where('id', $deviceId)->delete();
        $this->revoked($deviceId);
    }

    public function deleteByUserId(string $userId): void
    {
        DB::table('devices')->where('userId', $userId)->delete();
        $this->revoked(null);
    }

    public function deleteOthersByUserId(string $userId, string $keepDeviceId): void
    {
        DB::table('devices')->where('userId', $userId)->where('id', '!=', $keepDeviceId)->delete();
        $this->revoked(null);
    }

    /** @return array<string,mixed> */
    public static function props(object $row): array
    {
        $data = (array) $row;
        unset($data['expiresAt']);
        if (isset($data['pushSubscription'])) {
            $data['pushSubscription'] = json_decode($data['pushSubscription'], false, flags: JSON_THROW_ON_ERROR);
        }
        if (isset($data['hasPushSubscription'])) {
            $data['hasPushSubscription'] = (bool) $data['hasPushSubscription'];
        }

        return $data;
    }

    /** @return list<array<string,mixed>> */
    public function getWithPushSubscription(string $userId): array
    {
        $rows = DB::table('devices')->where(['userId' => $userId, 'hasPushSubscription' => true])->get();

        return array_values($rows->map(self::props(...))->all());
    }
}
