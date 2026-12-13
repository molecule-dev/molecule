<?php

declare(strict_types=1);

namespace Molecule\Utilities;

use Closure;
use DateTimeImmutable;
use DateTimeInterface;
use DateTimeZone;
use InvalidArgumentException;
use Molecule\Core\DataStore;
use Molecule\Realtime\RealtimeServer;
use RuntimeException;

/**
 * Authenticated, capacity-bounded, role-aware named pub/sub rooms.
 *
 * @phpstan-type Room array{id:string,kind:string,ownerId:string,capacity?:int,joinCode?:string,isPublic:bool,createdAt:DateTimeImmutable}
 * @phpstan-type RoomMember array{roomId:string,userId:string,role:'host'|'guest',joinedAt:DateTimeImmutable}
 * @phpstan-type RoomEvent array{roomId:string,kind:string,payload:mixed,sentAt:DateTimeImmutable}
 * @phpstan-type CreateRoomOptions array{kind:string,ownerId:string,capacity?:?int,joinCode?:?string,isPublic?:?bool,id?:?string}
 * @phpstan-type BroadcastOptions array{kind:string,payload:mixed,sentAt?:?DateTimeInterface}
 */
final class RealtimeRooms
{
    public const string ROOMS_TABLE = 'realtime_rooms';

    public const string MEMBERS_TABLE = 'realtime_room_members';

    /** @var array<string,array{roomId:string,handlers:array<int,callable(RoomEvent):void>}> */
    private array $channelSubscriptions = [];

    private int $nextSubscriptionId = 1;

    public function __construct(
        private readonly DataStore $store,
        private readonly RealtimeServer $realtime,
    ) {
        $this->realtime->onMessage(
            function (string $channel, string $_clientId, string $kind, mixed $data): void {
                $this->dispatchTransportMessage($channel, $kind, $data);
            },
        );
    }

    public static function channelFor(string $roomId): string
    {
        return "realtime-rooms:{$roomId}";
    }

    /**
     * @param  CreateRoomOptions  $options
     * @return Room
     */
    public function createRoom(array $options): array
    {
        if (isset($options['capacity']) && $options['capacity'] < 1) {
            throw new InvalidArgumentException("Room capacity must be >= 1, got {$options['capacity']}");
        }

        $now = new DateTimeImmutable('now', new DateTimeZone('UTC'));
        $nowIso = self::formatIso($now);
        $joinCode = isset($options['joinCode']) && $options['joinCode'] !== '' ? $options['joinCode'] : null;
        $isPublic = $joinCode !== null ? false : ($options['isPublic'] ?? true);

        $insert = [
            'kind' => $options['kind'],
            'owner_id' => $options['ownerId'],
            'capacity' => $options['capacity'] ?? null,
            'join_code' => $joinCode,
            'is_public' => $isPublic ? 1 : 0,
            'created_at' => $nowIso,
        ];
        if (isset($options['id']) && $options['id'] !== '') {
            $insert['id'] = $options['id'];
        }

        $result = $this->store->create(self::ROOMS_TABLE, $insert);
        $row = $result['data'];
        if ($row === null && isset($options['id']) && $options['id'] !== '') {
            $row = $this->store->findOne(self::ROOMS_TABLE, [
                ['field' => 'id', 'operator' => '=', 'value' => $options['id']],
            ]);
            if ($row === null) {
                throw new RuntimeException("createRoom: insert succeeded but row {$options['id']} not found");
            }
        }
        if ($row === null) {
            throw new RuntimeException('createRoom: DataStore did not return inserted row and no `id` was supplied');
        }

        $roomId = (string) $row['id'];
        $this->store->create(self::MEMBERS_TABLE, [
            'room_id' => $roomId,
            'user_id' => $options['ownerId'],
            'role' => 'host',
            'joined_at' => $nowIso,
        ]);

        return self::toRoom($row);
    }

    public function closeRoom(string $roomId): void
    {
        $this->store->deleteMany(self::MEMBERS_TABLE, [
            ['field' => 'room_id', 'operator' => '=', 'value' => $roomId],
        ]);
        $this->store->deleteMany(self::ROOMS_TABLE, [
            ['field' => 'id', 'operator' => '=', 'value' => $roomId],
        ]);
    }

    /** @return RoomMember */
    public function joinRoom(string $roomId, string $userId, ?string $joinCode = null): array
    {
        $room = $this->loadRoom($roomId);

        if (isset($room['joinCode']) && $room['joinCode'] !== '' && $room['joinCode'] !== $joinCode) {
            throw new InvalidJoinCodeError($roomId);
        }

        $existing = $this->store->findOne(self::MEMBERS_TABLE, [
            ['field' => 'room_id', 'operator' => '=', 'value' => $roomId],
            ['field' => 'user_id', 'operator' => '=', 'value' => $userId],
        ]);
        if ($existing !== null) {
            return self::toMember($existing);
        }

        if (isset($room['capacity'])) {
            $current = $this->store->count(self::MEMBERS_TABLE, [
                ['field' => 'room_id', 'operator' => '=', 'value' => $roomId],
            ]);
            if ($current >= $room['capacity']) {
                throw new RoomCapacityExceededError($roomId, $room['capacity']);
            }
        }

        $joinedAt = new DateTimeImmutable('now', new DateTimeZone('UTC'));
        $this->store->create(self::MEMBERS_TABLE, [
            'room_id' => $roomId,
            'user_id' => $userId,
            'role' => 'guest',
            'joined_at' => self::formatIso($joinedAt),
        ]);

        return [
            'roomId' => $roomId,
            'userId' => $userId,
            'role' => 'guest',
            'joinedAt' => $joinedAt,
        ];
    }

    public function leaveRoom(string $roomId, string $userId): void
    {
        $this->store->deleteMany(self::MEMBERS_TABLE, [
            ['field' => 'room_id', 'operator' => '=', 'value' => $roomId],
            ['field' => 'user_id', 'operator' => '=', 'value' => $userId],
        ]);
    }

    /** @return list<RoomMember> */
    public function listMembers(string $roomId): array
    {
        $rows = $this->store->findMany(self::MEMBERS_TABLE, [
            'where' => [['field' => 'room_id', 'operator' => '=', 'value' => $roomId]],
            'orderBy' => [['field' => 'joined_at', 'direction' => 'asc']],
        ]);

        return array_map(self::toMember(...), $rows);
    }

    /** @return RoomMember */
    public function assertCanAct(string $roomId, string $userId, ?string $requiredRole = null): array
    {
        $row = $this->store->findOne(self::MEMBERS_TABLE, [
            ['field' => 'room_id', 'operator' => '=', 'value' => $roomId],
            ['field' => 'user_id', 'operator' => '=', 'value' => $userId],
        ]);
        if ($row === null) {
            throw new UnauthorizedRoomActionError($roomId, $userId, $requiredRole);
        }
        if ($requiredRole === 'host' && (string) $row['role'] !== 'host') {
            throw new UnauthorizedRoomActionError($roomId, $userId, 'host');
        }

        return self::toMember($row);
    }

    /**
     * @param  BroadcastOptions  $event
     * @return RoomEvent
     */
    public function broadcast(string $roomId, array $event): array
    {
        $sentAt = isset($event['sentAt'])
            ? DateTimeImmutable::createFromInterface($event['sentAt'])->setTimezone(new DateTimeZone('UTC'))
            : new DateTimeImmutable('now', new DateTimeZone('UTC'));

        $payload = $event['payload'] ?? null;
        $roomEvent = [
            'roomId' => $roomId,
            'kind' => $event['kind'],
            'payload' => $payload,
            'sentAt' => $sentAt,
        ];

        $this->realtime->broadcast(self::channelFor($roomId), $event['kind'], [
            'roomId' => $roomId,
            'payload' => $payload,
            'sentAt' => self::formatIso($sentAt),
        ]);

        return $roomEvent;
    }

    /**
     * @param  callable(RoomEvent):void  $handler
     * @return Closure():void
     */
    public function subscribe(string $roomId, callable $handler): Closure
    {
        $channel = self::channelFor($roomId);
        if (! isset($this->channelSubscriptions[$channel])) {
            $this->channelSubscriptions[$channel] = [
                'roomId' => $roomId,
                'handlers' => [],
            ];
        }
        $subId = $this->nextSubscriptionId++;
        $this->channelSubscriptions[$channel]['handlers'][$subId] = $handler;

        $active = true;

        return function () use (&$active, $channel, $subId): void {
            if (! $active) {
                return;
            }
            $active = false;
            if (! isset($this->channelSubscriptions[$channel])) {
                return;
            }
            unset($this->channelSubscriptions[$channel]['handlers'][$subId]);
            if ($this->channelSubscriptions[$channel]['handlers'] === []) {
                unset($this->channelSubscriptions[$channel]);
            }
        };
    }

    /** @return Room */
    private function loadRoom(string $roomId): array
    {
        $row = $this->store->findOne(self::ROOMS_TABLE, [
            ['field' => 'id', 'operator' => '=', 'value' => $roomId],
        ]);
        if ($row === null) {
            throw new RoomNotFoundError($roomId);
        }

        return self::toRoom($row);
    }

    private function dispatchTransportMessage(string $channel, string $kind, mixed $data): void
    {
        $sub = $this->channelSubscriptions[$channel] ?? null;
        if ($sub === null || $sub['handlers'] === []) {
            return;
        }
        [$payload, $sentAt] = self::normaliseEventData($data);
        $event = [
            'roomId' => $sub['roomId'],
            'kind' => $kind,
            'payload' => $payload,
            'sentAt' => $sentAt,
        ];
        foreach (array_values($sub['handlers']) as $handler) {
            $handler($event);
        }
    }

    /** @return array{0:mixed,1:DateTimeImmutable} */
    private static function normaliseEventData(mixed $data): array
    {
        $payload = is_array($data) && array_key_exists('payload', $data) ? $data['payload'] : $data;
        $sentAtRaw = is_array($data) && array_key_exists('sentAt', $data) ? $data['sentAt'] : null;
        if ($sentAtRaw instanceof DateTimeInterface) {
            $sentAt = DateTimeImmutable::createFromInterface($sentAtRaw)->setTimezone(new DateTimeZone('UTC'));
        } elseif (is_string($sentAtRaw) && $sentAtRaw !== '') {
            $sentAt = new DateTimeImmutable($sentAtRaw, new DateTimeZone('UTC'));
        } else {
            $sentAt = new DateTimeImmutable('now', new DateTimeZone('UTC'));
        }

        return [$payload, $sentAt];
    }

    /**
     * @param  array<string,mixed>  $row
     * @return Room
     */
    private static function toRoom(array $row): array
    {
        $createdAtRaw = $row['created_at'] ?? 'now';
        $createdAt = $createdAtRaw instanceof DateTimeInterface
            ? DateTimeImmutable::createFromInterface($createdAtRaw)->setTimezone(new DateTimeZone('UTC'))
            : new DateTimeImmutable((string) $createdAtRaw, new DateTimeZone('UTC'));

        $room = [
            'id' => (string) $row['id'],
            'kind' => (string) $row['kind'],
            'ownerId' => (string) $row['owner_id'],
            'isPublic' => (bool) $row['is_public'],
            'createdAt' => $createdAt,
        ];
        if (isset($row['capacity']) && is_numeric($row['capacity'])) {
            $room['capacity'] = (int) $row['capacity'];
        }
        if (isset($row['join_code']) && is_string($row['join_code']) && $row['join_code'] !== '') {
            $room['joinCode'] = $row['join_code'];
        }

        return $room;
    }

    /**
     * @param  array<string,mixed>  $row
     * @return RoomMember
     */
    private static function toMember(array $row): array
    {
        $joinedAtRaw = $row['joined_at'] ?? 'now';
        $joinedAt = $joinedAtRaw instanceof DateTimeInterface
            ? DateTimeImmutable::createFromInterface($joinedAtRaw)->setTimezone(new DateTimeZone('UTC'))
            : new DateTimeImmutable((string) $joinedAtRaw, new DateTimeZone('UTC'));

        $role = (string) $row['role'] === 'host' ? 'host' : 'guest';

        return [
            'roomId' => (string) $row['room_id'],
            'userId' => (string) $row['user_id'],
            'role' => $role,
            'joinedAt' => $joinedAt,
        ];
    }

    private static function formatIso(DateTimeInterface $date): string
    {
        return DateTimeImmutable::createFromInterface($date)
            ->setTimezone(new DateTimeZone('UTC'))
            ->format('Y-m-d\TH:i:s.v\Z');
    }
}
