<?php

declare(strict_types=1);

namespace Molecule\Realtime;

use Illuminate\Support\Str;
use InvalidArgumentException;
use RuntimeException;
use Throwable;
use Workerman\Connection\TcpConnection;
use Workerman\Protocols\Http\Request;
use Workerman\Worker;

/** One worker owns all rooms, so every socket sees the same membership. */
final class WebSocketProvider implements RealtimeServer
{
    /** @var array<string,TcpConnection> */
    private array $clients = [];

    /** @var array<string,array{auth:mixed,headers:mixed}> */
    private array $handshakes = [];

    /** @var array<string,array<string,string>> */
    private array $protocol = [];

    /** @var array<string,array{name:string,options:array{metadata?:mixed,maxClients?:int,persistent?:bool},members:array<string,string>}> */
    private array $managed = [];

    /** @var list<callable> */
    private array $guards = [];

    /** @var list<callable> */
    private array $messages = [];

    /** @var list<callable> */
    private array $connections = [];

    /** @var list<callable> */
    private array $disconnections = [];

    private int $sequence = 0;

    public function listen(string $address): void
    {
        if (! preg_match('/^([a-z0-9.-]+|\[[a-f0-9:]+\]):([0-9]{1,5})$/iD', $address, $parts) || (int) $parts[2] < 1 || (int) $parts[2] > 65535) {
            throw new InvalidArgumentException('Expected a WebSocket host and port.');
        }
        $worker = new Worker("websocket://$address");
        $worker->name = 'Molecule';
        $worker->onWebSocketConnected = function (TcpConnection $socket, Request $request): void {
            $id = (string) Str::uuid();
            $this->clients[$id] = $socket;
            $this->handshakes[$id] = ['auth' => $request->get(), 'headers' => $request->header()];
            $socket->onMessage = function (TcpConnection $socket, string $message) use ($id): void {
                $this->receive($id, $message);
            };
            $code = 1006;
            $socket->onWebSocketClose = static function (TcpConnection $connection) use (&$code): void {
                // Workerman signals the peer's close frame without exposing its payload.
                $code = 1000;
                $connection->close("\x88\x02\x03\xe8", true);
            };
            $socket->onClose = function () use ($id, &$code): void {
                $this->disconnect($id, $code);
            };
            foreach ($this->connections as $handler) {
                $handler($id, ['remoteAddress' => $socket->getRemoteIp()]);
            }
        };
        $dir = dirname(__DIR__, 2).'/storage/logs';
        if (! is_dir($dir) && ! mkdir($dir, 0700, true) && ! is_dir($dir)) {
            throw new RuntimeException('Cannot initialize realtime logs.');
        }
        Worker::$pidFile = $dir.'/realtime-'.$parts[2].'.pid';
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
    private function room(string $id): array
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

    public function sendTo(string $clientId, string $event, mixed $data): void
    {
        $socket = $this->clients[$clientId] ?? throw new RuntimeException("Client \"$clientId\" is not connected");
        $socket->send(json_encode(['event' => $event, 'data' => $data], JSON_THROW_ON_ERROR));
    }

    public function broadcast(string $room, string $event, mixed $data): void
    {
        foreach ($this->getPresence($room) as $member) {
            if (isset($this->clients[$member['clientId']])) {
                $this->sendTo($member['clientId'], $event, $data);
            }
        }
    }

    private function announce(string $room): void
    {
        $members = array_keys($this->protocol[$room] ?? []);
        $presence = array_map(static fn (string $id): array => ['clientId' => $id], $members);
        foreach ($members as $id) {
            $this->sendTo($id, 'molecule:presence', compact('room', 'presence'));
        }
    }

    private function disconnect(string $id, int $code): void
    {
        unset($this->clients[$id],$this->handshakes[$id]);
        foreach ($this->managed as $room => $state) {
            unset($this->managed[$room]['members'][$id]);
        }
        foreach ($this->protocol as $room => $members) {
            if (isset($members[$id])) {
                $this->leave($id, (string) $room, false);
            }
        }
        foreach ($this->disconnections as $handler) {
            $handler($id, 'close:'.$code);
        }
    }

    private function leave(string $id, string $room, bool $ack = true): void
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

    private function join(string $id, string $room): void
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

    private function receive(string $id, string $text): void
    {
        $frame = json_decode($text);
        if (! is_object($frame) || (isset($frame->room) && ! is_string($frame->room))) {
            return;
        }
        $event = property_exists($frame, 'event') ? $frame->event : 'message';
        if (! is_string($event) || $event === '') {
            return;
        }
        $data = $frame->data ?? null;
        if (str_starts_with($event, 'molecule:')) {
            $room = $data->room ?? null;
            if (! is_string($room) || $room === '') {
                if ($event === 'molecule:join') {
                    $this->sendTo($id, 'molecule:join-denied', ['room' => '', 'reason' => 'invalid payload']);
                }

                return;
            }
            if ($event === 'molecule:join') {
                $this->join($id, $room);
            } elseif ($event === 'molecule:leave') {
                $this->leave($id, $room);
            } elseif ($event === 'molecule:room-send' && isset($this->protocol[$room][$id]) && is_string($data->event ?? null) && $data->event !== '') {
                $this->dispatch($room, $id, $data->event, $data->data ?? null);
            }

            return;
        }
        foreach ($this->getRooms() as $room) {
            if ((! isset($frame->room) || $frame->room === '' || $frame->room === $room['id']) && in_array($id, $room['clients'], true)) {
                $this->dispatch($room['id'], $id, $event, $data);
            }
        }
    }

    private function dispatch(string $room, string $clientId, string $event, mixed $data): void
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
