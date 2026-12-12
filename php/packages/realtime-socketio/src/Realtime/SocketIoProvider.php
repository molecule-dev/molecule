<?php

declare(strict_types=1);

namespace Molecule\Realtime;

use DateTimeImmutable;
use DateTimeZone;
use InvalidArgumentException;
use Molecule\Bonds;
use Molecule\Contracts\LogWriter;
use RuntimeException;
use Throwable;
use Workerman\Connection\TcpConnection;
use Workerman\Protocols\Http\Request;
use Workerman\Worker;

/**
 * Socket.IO v4 realtime provider conforming to `Molecule\Realtime\RealtimeServer`.
 *
 * Implements the Molecule client-initiated room-join protocol (`molecule:join`,
 * `molecule:leave`, `molecule:room-send`, `molecule:joined`, `molecule:join-denied`,
 * `molecule:left`, `molecule:presence`), managed rooms, and Engine.IO/Socket.IO v4
 * packet framing over Workerman WebSocket connections or injected client emitters.
 */
final class SocketIoProvider extends RoomServer
{
    private readonly int $port;

    private readonly string $namespace;

    private readonly bool $deferAttach;

    private readonly ?LogWriter $logger;

    /** @var array<string,callable(string,mixed):void> */
    private array $emitters = [];

    private bool $attached = false;

    /**
     * @param  array{port?:int,namespace?:string,deferAttach?:bool,serverOptions?:array<string,mixed>}  $config
     */
    public function __construct(array $config = [], ?Bonds $bonds = null)
    {
        $this->namespace = $config['namespace'] ?? '/';
        $this->deferAttach = (bool) ($config['deferAttach'] ?? false);
        $this->logger = $bonds?->getLogger();

        $envSocketPort = getenv('SOCKETIO_PORT');
        $envApiPort = getenv('PORT');
        if (isset($config['port'])) {
            $this->port = $config['port'];
        } elseif (is_string($envSocketPort) && is_numeric($envSocketPort)) {
            $this->port = (int) $envSocketPort;
        } elseif (is_string($envApiPort) && is_numeric($envApiPort)) {
            $this->port = ((int) $envApiPort) + 1000;
        } else {
            $this->port = 3000;
        }
    }

    public function getPort(): int
    {
        return $this->port;
    }

    public function getNamespace(): string
    {
        return $this->namespace;
    }

    public function isDeferred(): bool
    {
        return $this->deferAttach;
    }

    public function isAttached(): bool
    {
        return $this->attached;
    }

    public function attachHttpServer(mixed $server = null): void
    {
        $this->attached = true;
    }

    public function listen(string $address): void
    {
        if (! preg_match('/^([a-z0-9.-]+|\[[a-f0-9:]+\]):([0-9]{1,5})$/iD', $address, $parts) || (int) $parts[2] < 1 || (int) $parts[2] > 65535) {
            throw new InvalidArgumentException('Expected a Socket.IO host and port.');
        }
        $this->attached = true;
        $worker = new Worker("websocket://{$address}");
        $worker->name = 'MoleculeSocketIO';
        $worker->onWebSocketConnected = function (TcpConnection $socket, Request $request): void {
            $id = bin2hex(random_bytes(10));
            $this->clients[$id] = $socket;
            $this->handshakes[$id] = [
                'auth' => $request->get(),
                'headers' => $request->header(),
            ];
            $socket->send('0'.json_encode([
                'sid' => $id,
                'upgrades' => [],
                'pingInterval' => 25000,
                'pingTimeout' => 20000,
                'maxPayload' => 1000000,
            ], JSON_THROW_ON_ERROR));

            $socket->onMessage = function (TcpConnection $conn, string $frame) use ($id): void {
                $this->handleEngineFrame($id, $conn, $frame);
            };
            $socket->onClose = function () use ($id): void {
                $this->handleDisconnect($id, 'transport close');
            };
            foreach ($this->connections as $handler) {
                $handler($id, ['remoteAddress' => $socket->getRemoteIp()]);
            }
        };
        $this->run($parts[2]);
    }

    /**
     * Registers a simulated or adapter-backed client connection for protocol dispatch.
     *
     * @param  array<string,mixed>  $auth
     * @param  array<string,string|list<string>>  $headers
     * @param  callable(string,mixed):void  $emitter
     */
    public function connectClient(string $clientId, callable $emitter, array $auth = [], array $headers = [], string $remoteAddress = '127.0.0.1'): void
    {
        $this->emitters[$clientId] = $emitter;
        $this->handshakes[$clientId] = ['auth' => $auth, 'headers' => $headers];
        foreach ($this->connections as $handler) {
            $handler($clientId, ['remoteAddress' => $remoteAddress]);
        }
    }

    /**
     * Handles an incoming client event on a connected client.
     */
    public function handleClientEvent(string $clientId, string $event, mixed $payload = null): void
    {
        if ($event === 'molecule:join') {
            $room = self::extractRoom($payload);
            if ($room === null) {
                $this->emitToClient($clientId, 'molecule:join-denied', ['room' => '', 'reason' => 'invalid payload']);

                return;
            }
            $this->joinProtocolRoom($clientId, $room);

            return;
        }

        if ($event === 'molecule:leave') {
            $room = self::extractRoom($payload);
            if ($room === null) {
                $this->logger?->debug('Realtime molecule:leave with malformed payload ignored', ['clientId' => $clientId]);

                return;
            }
            $this->leave($clientId, $room);

            return;
        }

        if ($event === 'molecule:room-send') {
            if (! is_array($payload)) {
                return;
            }
            $room = $payload['room'] ?? null;
            $appEvent = $payload['event'] ?? null;
            $data = $payload['data'] ?? null;
            if (! is_string($room) || $room === '' || ! is_string($appEvent) || $appEvent === '') {
                return;
            }
            if (! isset($this->protocol[$room][$clientId])) {
                $this->logger?->debug(
                    "Realtime molecule:room-send to un-joined room \"{$room}\" ignored (client \"{$clientId}\")",
                );

                return;
            }
            $this->dispatch($room, $clientId, $appEvent, $data);

            return;
        }

        if (str_starts_with($event, 'molecule:')) {
            return;
        }

        foreach ($this->managed as $roomId => $state) {
            if (isset($state['members'][$clientId])) {
                $this->dispatch((string) $roomId, $clientId, $event, $payload);
            }
        }
        foreach ($this->protocol as $room => $members) {
            if (isset($members[$clientId])) {
                $this->dispatch((string) $room, $clientId, $event, $payload);
            }
        }
    }

    public function handleDisconnect(string $clientId, string $reason = 'client namespace disconnect'): void
    {
        unset($this->emitters[$clientId]);
        $this->disconnect($clientId, $reason);
    }

    public function joinRoom(string $roomId, string $clientId): void
    {
        $state = $this->managed[$roomId] ?? throw new RuntimeException("Room \"{$roomId}\" does not exist");
        if (isset($state['members'][$clientId])) {
            return;
        }
        $max = $state['options']['maxClients'] ?? 0;
        if ($max > 0 && count($state['members']) >= $max) {
            throw new RuntimeException("Room \"{$roomId}\" is full (max {$max})");
        }
        $this->managed[$roomId]['members'][$clientId] = self::nowIso();
    }

    /**
     * Broadcast is always safe in Socket.IO — emitting to a room with no subscribers is a no-op.
     */
    public function broadcast(string $room, string $event, mixed $data): void
    {
        $members = $this->managed[$room]['members'] ?? $this->protocol[$room] ?? null;
        if ($members === null) {
            return;
        }
        foreach (array_keys($members) as $clientId) {
            $id = (string) $clientId;
            if (isset($this->clients[$id]) || isset($this->emitters[$id])) {
                $this->emitToClient($id, $event, $data);
            }
        }
    }

    public function sendTo(string $clientId, string $event, mixed $data): void
    {
        if (! isset($this->clients[$clientId]) && ! isset($this->emitters[$clientId])) {
            throw new RuntimeException("Client \"{$clientId}\" is not connected");
        }
        $this->emitToClient($clientId, $event, $data);
    }

    public function close(): void
    {
        $this->emitters = [];
        $this->attached = false;
        parent::close();
    }

    protected function joinProtocolRoom(string $id, string $room): void
    {
        $handshake = $this->handshakes[$id] ?? ['auth' => [], 'headers' => []];
        foreach ($this->guards as $guard) {
            try {
                if ($guard(['clientId' => $id, 'room' => $room, 'auth' => $handshake['auth'], 'headers' => $handshake['headers']])) {
                    continue;
                }
                $reason = 'denied';
            } catch (Throwable $exception) {
                $this->logger?->warn(
                    "Realtime join guard threw for room \"{$room}\" (client \"{$id}\") — denying join",
                    ['error' => $exception->getMessage()],
                );
                $reason = 'guard error';
            }
            $this->emitToClient($id, 'molecule:join-denied', ['room' => $room, 'reason' => $reason]);

            return;
        }
        $new = ! isset($this->protocol[$room][$id]);
        $this->protocol[$room][$id] ??= self::nowIso();
        $this->emitToClient($id, 'molecule:joined', ['room' => $room]);
        if ($new) {
            $this->announce($room);
        }
    }

    private function emitToClient(string $clientId, string $event, mixed $data): void
    {
        if (isset($this->emitters[$clientId])) {
            ($this->emitters[$clientId])($event, $data);

            return;
        }
        if (isset($this->clients[$clientId])) {
            $prefix = $this->namespace === '/' ? '42' : '42'.$this->namespace.',';
            $this->clients[$clientId]->send($prefix.json_encode([$event, $data], JSON_THROW_ON_ERROR));
        }
    }

    private function handleEngineFrame(string $id, TcpConnection $conn, string $frame): void
    {
        if ($frame === '2') {
            $conn->send('3');

            return;
        }
        if (str_starts_with($frame, '40')) {
            $prefix = $this->namespace === '/' ? '40' : '40'.$this->namespace.',';
            $conn->send($prefix.json_encode(['sid' => $id], JSON_THROW_ON_ERROR));

            return;
        }
        if (! str_starts_with($frame, '42')) {
            return;
        }
        $payload = substr($frame, 2);
        if (str_starts_with($payload, '/')) {
            $comma = strpos($payload, ',');
            if ($comma === false) {
                return;
            }
            $payload = substr($payload, $comma + 1);
        }
        $decoded = json_decode($payload, true);
        if (! is_array($decoded) || ! isset($decoded[0]) || ! is_string($decoded[0])) {
            return;
        }
        $this->handleClientEvent($id, $decoded[0], $decoded[1] ?? null);
    }

    private static function extractRoom(mixed $payload): ?string
    {
        if (! is_array($payload)) {
            return null;
        }
        $room = $payload['room'] ?? null;

        return is_string($room) && $room !== '' ? $room : null;
    }

    private static function nowIso(): string
    {
        return (new DateTimeImmutable('now', new DateTimeZone('UTC')))->format('Y-m-d\TH:i:s.v\Z');
    }
}
