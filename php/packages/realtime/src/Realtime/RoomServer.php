<?php

declare(strict_types=1);

namespace Molecule\Realtime;

use RuntimeException;
use Throwable;
use Workerman\Connection\TcpConnection;
use Workerman\Worker;

/** One worker owns all rooms, so every socket sees the same membership. */
abstract class RoomServer implements RealtimeServer
{
    /** @var array<string,TcpConnection> */
    protected array $clients = [];

    /** @var array<string,array{auth:mixed,headers:mixed}> */
    protected array $handshakes = [];

    /** @var array<string,array<string,string>> */
    protected array $protocol = [];

    /** @var array<string,array{name:string,options:array{metadata?:mixed,maxClients?:int,persistent?:bool},members:array<string,string>}> */
    protected array $managed = [];

    /** @var list<callable> */
    protected array $guards = [];

    /** @var list<callable> */
    protected array $messages = [];

    /** @var list<callable> */
    protected array $connections = [];

    /** @var list<callable> */
    protected array $disconnections = [];

    protected int $sequence = 0;

    protected function run(string $port): void
    {
        $dir = getcwd().'/storage/logs';
        if (! is_dir($dir) && ! mkdir($dir, 0700, true) && ! is_dir($dir)) {
            throw new RuntimeException('Cannot initialize realtime logs.');
        }
        Worker::$pidFile = $dir.'/realtime-'.$port.'.pid';
        Worker::$logFile = $dir.'/realtime.log';
        Worker::$command = 'start';
        Worker::runAll();
    }

    public function onJoinRequest(callable $guard): void
    {
        $this->guards[] = $guard;
    }

    public function onMessage(callable $handler): void
    {
        $this->messages[] = $handler;
    }

    public function onConnection(callable $handler): void
    {
        $this->connections[] = $handler;
    }

    public function onDisconnection(callable $handler): void
    {
        $this->disconnections[] = $handler;
    }

    public function createRoom(string $name, array $options = []): array
    {
        $id = 'room_'.++$this->sequence;
        $this->managed[$id] = ['name' => $name, 'options' => $options, 'members' => []];

        return $this->room($id);
    }

    /** @return array{id:string,name:string,clients:list<string>,metadata?:mixed} */
    protected function room(string $id): array
    {
        $state = $this->managed[$id];
        $room = ['id' => $id, 'name' => $state['name'], 'clients' => array_map('strval', array_keys($state['members']))];
        if (array_key_exists('metadata', $state['options'])) {
            $room['metadata'] = $state['options']['metadata'];
        }

        return $room;
    }

    public function joinRoom(string $roomId, string $clientId): void
    {
        $state = $this->managed[$roomId] ?? throw new RuntimeException("Room \"$roomId\" does not exist");
        $max = $state['options']['maxClients'] ?? 0;
        if ($max && count($state['members']) >= $max) {
            throw new RuntimeException("Room \"$roomId\" is full (max $max)");
        }
        $this->managed[$roomId]['members'][$clientId] ??= now('UTC')->format('Y-m-d\TH:i:s.v\Z');
    }

    public function leaveRoom(string $roomId, string $clientId): void
    {
        if (! isset($this->managed[$roomId])) {
            throw new RuntimeException("Room \"$roomId\" does not exist");
        }
        if (! isset($this->managed[$roomId]['members'][$clientId])) {
            return;
        }
        unset($this->managed[$roomId]['members'][$clientId]);
        if (! $this->managed[$roomId]['members'] && empty($this->managed[$roomId]['options']['persistent'])) {
            unset($this->managed[$roomId]);
        }
    }

    public function getRooms(): array
    {
        $rooms = array_map($this->room(...), array_keys($this->managed));
        foreach ($this->protocol as $name => $members) {
            $rooms[] = ['id' => (string) $name, 'name' => (string) $name, 'clients' => array_keys($members)];
        }

        return $rooms;
    }

    public function getPresence(string $room): array
    {
        $members = $this->managed[$room]['members'] ?? $this->protocol[$room] ?? throw new RuntimeException("Room \"$room\" does not exist");
        $presence = [];
        foreach ($members as $id => $at) {
            $presence[] = ['clientId' => (string) $id, 'joinedAt' => $at];
        }

        return $presence;
    }

    public function broadcast(string $room, string $event, mixed $data): void
    {
        foreach ($this->getPresence($room) as $member) {
            if (isset($this->clients[$member['clientId']])) {
                $this->sendTo($member['clientId'], $event, $data);
            }
        }
    }

    protected function announce(string $room): void
    {
        $members = array_keys($this->protocol[$room] ?? []);
        $presence = array_map(static fn (string $id): array => ['clientId' => $id], $members);
        foreach ($members as $id) {
            $this->sendTo($id, 'molecule:presence', compact('room', 'presence'));
        }
    }

    protected function disconnect(string $id, string $reason): void
    {
        unset($this->clients[$id],$this->handshakes[$id]);
        foreach ($this->managed as $room => $state) {
            $this->leaveRoom((string) $room, $id);
        }
        foreach ($this->protocol as $room => $members) {
            if (isset($members[$id])) {
                $this->leave($id, (string) $room, false);
            }
        }
        foreach ($this->disconnections as $handler) {
            $handler($id, $reason);
        }
    }

    protected function leave(string $id, string $room, bool $ack = true): void
    {
        $changed = isset($this->protocol[$room][$id]);
        unset($this->protocol[$room][$id]);
        if (empty($this->protocol[$room])) {
            unset($this->protocol[$room]);
        }
        if ($ack) {
            $this->sendTo($id, 'molecule:left', compact('room'));
        }
        if ($changed) {
            $this->announce($room);
        }
    }

    protected function join(string $id, string $room): void
    {
        foreach ($this->guards as $guard) {
            try {
                if ($guard(['clientId' => $id, 'room' => $room, ...$this->handshakes[$id]])) {
                    continue;
                }
                $reason = 'denied';
            } catch (Throwable $exception) {
                error_log('Realtime join guard failed: '.$exception::class);
                $reason = 'guard error';
            }
            $this->sendTo($id, 'molecule:join-denied', compact('room', 'reason'));

            return;
        }
        $new = ! isset($this->protocol[$room][$id]);
        $this->protocol[$room][$id] ??= now('UTC')->format('Y-m-d\TH:i:s.v\Z');
        $this->sendTo($id, 'molecule:joined', compact('room'));
        if ($new) {
            $this->announce($room);
        }
    }

    protected function dispatch(string $room, string $clientId, string $event, mixed $data): void
    {
        foreach ($this->messages as $handler) {
            $handler($room, $clientId, $event, $data);
        }
    }

    public function close(): void
    {
        $this->protocol = $this->managed = [];
        $this->connections = $this->disconnections = $this->messages = $this->guards = [];
        foreach ($this->clients as $socket) {
            $socket->destroy();
        }
        $this->clients = $this->handshakes = [];
    }
}
