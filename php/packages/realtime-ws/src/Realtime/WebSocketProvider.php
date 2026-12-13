<?php

declare(strict_types=1);

namespace Molecule\Realtime;

use Illuminate\Support\Str;
use InvalidArgumentException;
use RuntimeException;
use Workerman\Connection\TcpConnection;
use Workerman\Protocols\Http\Request;
use Workerman\Worker;

final class WebSocketProvider extends RoomServer
{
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
                $this->disconnect($id, 'close:'.$code);
            };
            foreach ($this->connections as $handler) {
                $handler($id, ['remoteAddress' => $socket->getRemoteIp()]);
            }
        };
        $this->run($parts[2]);
    }

    public function sendTo(string $clientId, string $event, mixed $data): void
    {
        $socket = $this->clients[$clientId] ?? throw new RuntimeException("Client \"$clientId\" is not connected");
        $socket->send(json_encode(['event' => $event, 'data' => $data], JSON_THROW_ON_ERROR));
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
}
