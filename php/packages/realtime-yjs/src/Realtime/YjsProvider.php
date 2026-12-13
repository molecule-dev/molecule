<?php

declare(strict_types=1);

namespace Molecule\Realtime;

use DateTimeImmutable;
use DateTimeZone;
use RuntimeException;

/**
 * Yjs CRDT implementation of `Molecule\Realtime\RealtimeServer`.
 */
final class YjsProvider implements RealtimeServer
{
    public const string YJS_UPDATE_EVENT = 'yjs:update';

    public const string YJS_AWARENESS_EVENT = 'yjs:awareness';

    /** @var callable(array{roomId:string,clientId?:string,event:string,data:mixed}):void|null */
    private readonly mixed $transportSend;

    /** @var callable():string */
    private readonly mixed $generateRoomId;

    /**
     * @var array<string,array{
     *   room:array{id:string,name:string,clients:list<string>,metadata?:mixed},
     *   options:array{metadata?:mixed,maxClients?:int,persistent?:bool},
     *   doc:YjsDocument,
     *   awareness:YjsAwareness,
     *   presence:array<string,array{clientId:string,joinedAt:string,metadata?:array<string,mixed>}>,
     *   introducedAwarenessIds:array<string,array<int,true>>
     * }>
     */
    private array $rooms = [];

    /** @var array<string,array<string,mixed>> */
    private array $clients = [];

    /** @var list<callable> */
    private array $messageHandlers = [];

    /** @var list<callable> */
    private array $connectionHandlers = [];

    /** @var list<callable> */
    private array $disconnectionHandlers = [];

    /** @var list<array{roomId:string,clientId?:string,event:string,data:mixed}> */
    private array $outboundQueue = [];

    /**
     * @param  array{
     *   transport?:array{send:callable(array{roomId:string,clientId?:string,event:string,data:mixed}):void}|object,
     *   generateClientId?:callable():string,
     *   generateRoomId?:callable():string
     * }  $config
     */
    public function __construct(array $config = [])
    {
        $transport = $config['transport'] ?? null;
        if (is_array($transport)) {
            $this->transportSend = $transport['send'];
        } elseif (is_object($transport) && is_callable([$transport, 'send'])) {
            $this->transportSend = static fn (array $msg): mixed => $transport->send($msg);
        } else {
            $this->transportSend = null;
        }

        if (isset($config['generateRoomId'])) {
            $this->generateRoomId = $config['generateRoomId'];
        } else {
            $counter = 0;
            $this->generateRoomId = static function () use (&$counter): string {
                $counter++;

                return 'room_'.$counter;
            };
        }
    }

    public static function clientIdToAwarenessId(string $clientId): int
    {
        $utf16 = mb_convert_encoding($clientId, 'UTF-16BE', 'UTF-8');
        $hash = 2166136261;
        $byteLen = strlen($utf16);
        for ($i = 0; $i < $byteLen; $i += 2) {
            $codeUnit = (ord($utf16[$i]) << 8) | ord($utf16[$i + 1]);
            $hash ^= $codeUnit;
            $hash = ($hash * 16777619) & 0xFFFFFFFF;
        }

        return $hash;
    }

    public function listen(string $address): void
    {
        // Yjs uses injected transport hooks rather than owning a listening socket.
    }

    public function onJoinRequest(callable $guard): void
    {
        // Yjs rooms manage membership via joinRoom/leaveRoom directly.
    }

    public function onMessage(callable $handler): void
    {
        $this->messageHandlers[] = $handler;
    }

    public function onConnection(callable $handler): void
    {
        $this->connectionHandlers[] = $handler;
    }

    public function onDisconnection(callable $handler): void
    {
        $this->disconnectionHandlers[] = $handler;
    }

    public function createRoom(string $name, array $options = []): array
    {
        $id = ($this->generateRoomId)();
        $room = ['id' => $id, 'name' => $name, 'clients' => []];
        if (array_key_exists('metadata', $options)) {
            $room['metadata'] = $options['metadata'];
        }
        $this->rooms[$id] = [
            'room' => $room,
            'options' => $options,
            'doc' => new YjsDocument,
            'awareness' => new YjsAwareness,
            'presence' => [],
            'introducedAwarenessIds' => [],
        ];

        return $room;
    }

    public function joinRoom(string $roomId, string $clientId): void
    {
        if (! isset($this->rooms[$roomId])) {
            throw new RuntimeException("Room \"{$roomId}\" does not exist");
        }
        $state = &$this->rooms[$roomId];
        $max = $state['options']['maxClients'] ?? 0;
        if ($max > 0 && count($state['room']['clients']) >= $max) {
            throw new RuntimeException("Room \"{$roomId}\" is full (max {$max})");
        }
        if (in_array($clientId, $state['room']['clients'], true)) {
            return;
        }
        if (! array_key_exists($clientId, $this->clients)) {
            $this->clients[$clientId] = [];
            foreach ($this->connectionHandlers as $handler) {
                $handler($clientId);
            }
        }
        $state['room']['clients'][] = $clientId;
        $state['presence'][$clientId] = [
            'clientId' => $clientId,
            'joinedAt' => self::nowIso(),
        ];

        $snapshot = $state['doc']->encodeStateAsUpdate();
        $this->deliver([
            'roomId' => $roomId,
            'clientId' => $clientId,
            'event' => self::YJS_UPDATE_EVENT,
            'data' => $snapshot,
        ]);

        $peers = array_values(array_filter(
            array_keys($state['awareness']->getStates()),
            static fn (int $id): bool => $id !== $state['awareness']->clientID,
        ));
        if ($peers !== []) {
            $awarenessSnapshot = $state['awareness']->encodeUpdate($peers);
            $this->deliver([
                'roomId' => $roomId,
                'clientId' => $clientId,
                'event' => self::YJS_AWARENESS_EVENT,
                'data' => $awarenessSnapshot,
            ]);
        }
    }

    public function leaveRoom(string $roomId, string $clientId): void
    {
        if (! isset($this->rooms[$roomId])) {
            throw new RuntimeException("Room \"{$roomId}\" does not exist");
        }
        $state = &$this->rooms[$roomId];
        $idx = array_search($clientId, $state['room']['clients'], true);
        if ($idx === false) {
            return;
        }
        array_splice($state['room']['clients'], (int) $idx, 1);
        unset($state['presence'][$clientId]);

        $idsToRemove = $state['introducedAwarenessIds'][$clientId] ?? [];
        $idsToRemove[self::clientIdToAwarenessId($clientId)] = true;
        $liveStates = $state['awareness']->getStates();
        $liveIdsToRemove = array_values(array_filter(
            array_keys($idsToRemove),
            static fn (int $id): bool => isset($liveStates[$id]),
        ));
        if ($liveIdsToRemove !== []) {
            $state['awareness']->removeStates($liveIdsToRemove);
            $removalUpdate = $state['awareness']->encodeUpdate($liveIdsToRemove);
            $this->broadcastExcept($roomId, $clientId, self::YJS_AWARENESS_EVENT, $removalUpdate);
        }
        unset($state['introducedAwarenessIds'][$clientId]);

        if ($state['room']['clients'] === [] && empty($state['options']['persistent'])) {
            $state['awareness']->destroy();
            $state['doc']->destroy();
            unset($this->rooms[$roomId]);
        }
    }

    public function broadcast(string $room, string $event, mixed $data): void
    {
        if (! isset($this->rooms[$room])) {
            throw new RuntimeException("Room \"{$room}\" does not exist");
        }
        $state = &$this->rooms[$room];
        if ($event === self::YJS_UPDATE_EVENT) {
            $update = self::ensureBytes($data, self::YJS_UPDATE_EVENT);
            $state['doc']->applyUpdate($update);
        } elseif ($event === self::YJS_AWARENESS_EVENT) {
            $update = self::ensureBytes($data, self::YJS_AWARENESS_EVENT);
            $state['awareness']->applyUpdate($update);
        }
        foreach ($state['room']['clients'] as $cid) {
            $this->deliver([
                'roomId' => $room,
                'clientId' => $cid,
                'event' => $event,
                'data' => $data,
            ]);
        }
    }

    public function sendTo(string $clientId, string $event, mixed $data): void
    {
        if (! array_key_exists($clientId, $this->clients)) {
            throw new RuntimeException("Client \"{$clientId}\" is not connected");
        }
        $roomId = '';
        foreach ($this->rooms as $id => $state) {
            if (in_array($clientId, $state['room']['clients'], true)) {
                $roomId = (string) $id;
                break;
            }
        }
        $this->deliver([
            'roomId' => $roomId,
            'clientId' => $clientId,
            'event' => $event,
            'data' => $data,
        ]);
    }

    /** @return list<array{id:string,name:string,clients:list<string>,metadata?:mixed}> */
    public function getRooms(): array
    {
        return array_values(array_map(static fn (array $s): array => $s['room'], $this->rooms));
    }

    /** @return list<array{clientId:string,joinedAt:string,metadata?:array<string,mixed>}> */
    public function getPresence(string $room): array
    {
        if (! isset($this->rooms[$room])) {
            throw new RuntimeException("Room \"{$room}\" does not exist");
        }
        $state = $this->rooms[$room];
        $result = [];
        foreach ($state['presence'] as $cid => $info) {
            $awarenessState = $this->resolveAwarenessState($state, $cid);
            $entry = [
                'clientId' => $info['clientId'],
                'joinedAt' => $info['joinedAt'],
            ];
            if ($awarenessState !== null) {
                $entry['metadata'] = array_merge($info['metadata'] ?? [], ['awareness' => $awarenessState]);
            } elseif (isset($info['metadata'])) {
                $entry['metadata'] = $info['metadata'];
            }
            $result[] = $entry;
        }

        return $result;
    }

    /**
     * @param  array{roomId:string,clientId:string,event:string,data:mixed}  $message
     */
    public function applyInbound(array $message): void
    {
        $roomId = $message['roomId'];
        if (! isset($this->rooms[$roomId])) {
            return;
        }
        $clientId = $message['clientId'];
        $event = $message['event'];
        $data = $message['data'];

        if (! array_key_exists($clientId, $this->clients)) {
            $this->clients[$clientId] = [];
            foreach ($this->connectionHandlers as $handler) {
                $handler($clientId);
            }
        }

        $state = &$this->rooms[$roomId];
        if ($event === self::YJS_UPDATE_EVENT) {
            $update = self::ensureBytes($data, self::YJS_UPDATE_EVENT);
            $state['doc']->applyUpdate($update);
            $this->broadcastExcept($roomId, $clientId, self::YJS_UPDATE_EVENT, $update);

            return;
        }

        if ($event === self::YJS_AWARENESS_EVENT) {
            $update = self::ensureBytes($data, self::YJS_AWARENESS_EVENT);
            $changed = $state['awareness']->applyUpdate($update);
            foreach (array_merge($changed['added'], $changed['updated']) as $aid) {
                $state['introducedAwarenessIds'][$clientId][$aid] = true;
            }
            $this->broadcastExcept($roomId, $clientId, self::YJS_AWARENESS_EVENT, $update);

            return;
        }

        foreach ($this->messageHandlers as $handler) {
            $handler($roomId, $clientId, $event, $data);
        }
    }

    public function getDoc(string $roomId): ?YjsDocument
    {
        return $this->rooms[$roomId]['doc'] ?? null;
    }

    public function getAwareness(string $roomId): ?YjsAwareness
    {
        return $this->rooms[$roomId]['awareness'] ?? null;
    }

    /** @return list<array{roomId:string,clientId?:string,event:string,data:mixed}> */
    public function pending(): array
    {
        $drained = $this->outboundQueue;
        $this->outboundQueue = [];

        return $drained;
    }

    public function close(): void
    {
        foreach ($this->rooms as $state) {
            $state['awareness']->destroy();
            $state['doc']->destroy();
        }
        $this->rooms = [];
        $remainingClients = array_keys($this->clients);
        $this->clients = [];
        $this->messageHandlers = [];
        foreach ($remainingClients as $cid) {
            foreach ($this->disconnectionHandlers as $handler) {
                $handler((string) $cid, 'close');
            }
        }
        $this->connectionHandlers = [];
        $this->disconnectionHandlers = [];
        $this->outboundQueue = [];
    }

    /** @param array{roomId:string,clientId?:string,event:string,data:mixed} $message */
    private function deliver(array $message): void
    {
        if ($this->transportSend !== null) {
            ($this->transportSend)($message);
        } else {
            $this->outboundQueue[] = $message;
        }
    }

    private function broadcastExcept(string $roomId, ?string $excludeClientId, string $event, mixed $data): void
    {
        if (! isset($this->rooms[$roomId])) {
            return;
        }
        foreach ($this->rooms[$roomId]['room']['clients'] as $cid) {
            if ($cid === $excludeClientId) {
                continue;
            }
            $this->deliver([
                'roomId' => $roomId,
                'clientId' => $cid,
                'event' => $event,
                'data' => $data,
            ]);
        }
    }

    /**
     * @param  array{
     *   awareness:YjsAwareness,
     *   introducedAwarenessIds:array<string,array<int,true>>
     * }  $state
     * @return array<string,mixed>|null
     */
    private function resolveAwarenessState(array $state, string $clientId): ?array
    {
        $states = $state['awareness']->getStates();
        if (isset($state['introducedAwarenessIds'][$clientId])) {
            foreach (array_keys($state['introducedAwarenessIds'][$clientId]) as $aid) {
                if (isset($states[$aid])) {
                    return $states[$aid];
                }
            }
        }
        $hashId = self::clientIdToAwarenessId($clientId);

        return $states[$hashId] ?? null;
    }

    private static function ensureBytes(mixed $data, string $event): string
    {
        if (! is_string($data)) {
            throw new RuntimeException("Event \"{$event}\" requires Uint8Array data");
        }

        return $data;
    }

    private static function nowIso(): string
    {
        return (new DateTimeImmutable('now', new DateTimeZone('UTC')))->format('Y-m-d\TH:i:s.v\Z');
    }
}
