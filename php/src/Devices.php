<?php

declare(strict_types=1);

namespace Molecule;

use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Str;
use Molecule\Catalogs\Locales;
use Throwable;

final readonly class Devices
{
    public function __construct(private DeviceService $devices, private Bonds $registry) {}

    private function error(string $name, int $status): JsonResponse
    {
        $key = 'device.error.'.$name;
        $text = (new Locales('@molecule/api-locales-device'))->t($key, request()->getLocale());

        return response()->json(['error' => $text, 'errorKey' => $key], $status);
    }

    private function owned(Request $request, string $id): object
    {
        $device = Str::isUuid($id) ? DB::table('devices')->where(['userId' => $request->attributes->get('userId'), 'id' => $id])->first() : null;
        if (! $device) {
            abort(response()->json(['error' => 'Unauthorized.', 'errorKey' => 'resource.error.unauthorized'], 403));
        }

        return $device;
    }

    public function query(Request $request): JsonResponse
    {
        $query = DB::table('devices')->where('userId', $request->attributes->get('userId'));
        foreach (['before' => '<', 'after' => '>'] as $name => $op) {
            foreach (['createdAt', 'updatedAt'] as $field) {
                $value = $request->input($name.'.'.$field);
                if (is_string($value) && $value !== '') {
                    $query->where($field, $op, $value);
                }
            }
        }
        $limit = min(500, max(1, $request->integer('limit') ?: 100));
        $order = $request->query('orderBy') === 'createdAt' ? 'createdAt' : 'updatedAt';
        $rows = $query->orderBy($order, $request->query('orderDirection') === 'asc' ? 'asc' : 'desc')->limit($limit)->get();
        $result = [];
        foreach ($rows as $row) {
            $props = DeviceService::props($row);
            if ($row->id === $request->attributes->get('deviceId')) {
                array_unshift($result, $props + ['isCurrent' => true]);
            } else {
                $result[] = $props;
            }
        }

        return response()->json($result);
    }

    public function read(Request $request, string $id): JsonResponse
    {
        return response()->json(['props' => DeviceService::props($this->owned($request, $id))]);
    }

    /** @return array<string,mixed>|null */
    private function parse(Request $request): ?array
    {
        $data = json_decode($request->getContent());
        if (! $data instanceof \stdClass) {
            return null;
        }
        $props = array_intersect_key((array) $data, array_flip(['name', 'pushPlatform', 'pushSubscription', 'hasPushSubscription']));
        if (array_key_exists('name', $props) && ! is_string($props['name'])) {
            return null;
        }
        if (array_key_exists('hasPushSubscription', $props) && ! is_bool($props['hasPushSubscription'])) {
            return null;
        }
        if (array_key_exists('pushPlatform', $props) && ! in_array($props['pushPlatform'], ['web', 'fcm', 'apn'], true)) {
            return null;
        }
        if (isset($props['pushSubscription'])) {
            $sub = $props['pushSubscription'];
            if (! $sub instanceof \stdClass) {
                return null;
            }
            if (is_string($sub->registrationId ?? null)) {
                $clean = ['registrationId' => $sub->registrationId];
                if (($sub->registrationType ?? null) === 'FCM') {
                    $clean['registrationType'] = 'FCM';
                }
            } else {
                $clean = [];
                if (property_exists($sub, 'endpoint')) {
                    if (! is_string($sub->endpoint)) {
                        return null;
                    }
                    $clean['endpoint'] = $sub->endpoint;
                }
                if (property_exists($sub, 'keys')) {
                    if (! is_string($sub->keys->p256dh ?? null) || ! is_string($sub->keys->auth ?? null)) {
                        return null;
                    }
                    $clean['keys'] = ['p256dh' => $sub->keys->p256dh, 'auth' => $sub->keys->auth];
                }
            }
            $props['pushSubscription'] = (object) $clean;
        }

        return $props;
    }

    public function update(Request $request, string $id): JsonResponse
    {
        $this->owned($request, $id);
        $props = $this->parse($request);
        if ($props === null) {
            return $this->error('badRequest', 400);
        }
        $props['updatedAt'] = now()->format('Y-m-d\TH:i:s.v\Z');
        $stored = $props;
        if (isset($stored['pushSubscription'])) {
            $stored['pushSubscription'] = json_encode($stored['pushSubscription'], JSON_THROW_ON_ERROR);
        }
        DB::table('devices')->where(['id' => $id, 'userId' => $request->attributes->get('userId')])->update($stored);
        if (array_key_exists('pushSubscription', $props) || isset($props['hasPushSubscription'])) {
            $this->devices->track(['name' => 'device.push_subscribed', 'properties' => ['deviceId' => $id] + array_intersect_key($props, ['hasPushSubscription' => true])]);
        }

        return response()->json(['props' => $props]);
    }

    public function delete(Request $request, string $id): JsonResponse
    {
        $this->owned($request, $id);
        $this->devices->delete($id);
        $this->devices->track(['name' => 'device.deleted', 'properties' => ['deviceId' => $id]]);

        return response()->json(['props' => ['id' => $id]]);
    }

    public function publicKey(): JsonResponse
    {
        $push = $this->registry->get('push-notifications');
        if (! is_object($push) || ! is_callable([$push, 'getPublicKey'])) {
            return $this->error('pushNotConfigured', 404);
        }
        try {
            $key = is_callable([$push, 'fetchPublicKey']) ? $push->fetchPublicKey() : $push->getPublicKey();
        } catch (Throwable) {
            $key = null;
        }

        return $key ? response()->json(['publicKey' => $key]) : $this->error('pushNotConfigured', 503);
    }
}
