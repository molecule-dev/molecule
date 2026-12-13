<?php

declare(strict_types=1);

namespace Molecule\Realtime;

use InvalidArgumentException;
use Ramsey\Uuid\Uuid;
use RuntimeException;
use Workerman\Connection\TcpConnection;
use Workerman\Protocols\Http\Request;
use Workerman\Protocols\Http\Response;
use Workerman\Timer;
use Workerman\Worker;

final class SseProvider extends RoomServer
{
    private const int LIMIT = 1048576;

    private readonly string $origin;

    /** @param array<string,string> $headers */
    public function __construct(private readonly string $path = '/sse', ?string $corsOrigin = null, private readonly int $keepAliveInterval = 30000, private readonly array $headers = [])
    {
        $production = (getenv('NODE_ENV') ?: getenv('APP_ENV')) === 'production';
        $this->origin = $corsOrigin ?? ($production ? (getenv('APP_ORIGIN') ?: getenv('SITE_ORIGIN') ?: '*') : '*');
        if ($keepAliveInterval < 1 || preg_match('/[\r\n]/', $this->origin)) {
            throw new InvalidArgumentException('Invalid SSE configuration');
        }
        foreach ($headers as $name => $value) {
            if (! preg_match('/^[a-z0-9-]+$/iD', $name) || preg_match('/[\r\n]/', $value)) {
                throw new InvalidArgumentException('Invalid SSE header');
            }
        }
    }

    /** @return array<string,string> */
    private function cors(): array
    {
        $headers = ['Access-Control-Allow-Origin' => $this->origin];
        if ($this->origin !== '*') {
            $headers['Access-Control-Allow-Credentials'] = 'true';
        }

        return $headers;
    }

    public function listen(string $address): void
    {
        if (! preg_match('/^([a-z0-9.-]+|\[[a-f0-9:]+\]):([0-9]{1,5})$/iD', $address, $match) || (int) $match[2] < 1 || (int) $match[2] > 65535) {
            throw new InvalidArgumentException('Expected an SSE host and port.');
        }
        $worker = new Worker("http://$address");
        $worker->name = 'Molecule SSE';
        $worker->onConnect = static function (TcpConnection $socket): void {
            $socket->maxPackageSize = self::LIMIT + 65536;
        };
        $worker->onMessage = function (TcpConnection $socket, Request $request): void {
            if ($request->path() !== $this->path) {
                $socket->send(new Response(404, $this->cors()));

                return;
            }
            switch ($request->method()) {
                case 'OPTIONS':$socket->send(new Response(204, $this->cors() + ['Access-Control-Allow-Methods' => 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers' => 'Content-Type, Authorization']));
                    break;
                case 'GET':$this->subscribe($socket, $request);
                    break;
                case 'POST':
                    try {
                        [$status,$error] = $this->post($request);
                    } catch (\Throwable) {
                        $status = 500;
                        $error = 'Internal error';
                    }
                    $socket->send(new Response($status, $this->cors() + ['Content-Type' => 'application/json'], json_encode($error === null ? ['ok' => true] : ['error' => $error], JSON_THROW_ON_ERROR)));
                    break;
                default:$socket->send(new Response(405, $this->cors()));
            }
        };
        $this->run($match[2]);
    }

    private function subscribe(TcpConnection $socket, Request $request): void
    {
        $id = Uuid::uuid4()->toString();
        $head = "HTTP/1.1 200 OK\r\n";
        foreach ($this->headers + $this->cors() + ['Content-Type' => 'text/event-stream', 'Cache-Control' => 'no-cache', 'Connection' => 'keep-alive', 'X-Accel-Buffering' => 'no'] as $name => $value) {
            $head .= "$name: $value\r\n";
        }
        $socket->send($head."\r\n", true);
        $rooms = $auth = [];
        foreach (explode('&', $request->queryString()) as $pair) {
            if ($pair === '') {
                continue;
            }
            [$key,$value] = array_map('urldecode', explode('=', $pair, 2) + [1 => '']);
            if ($key !== 'room' && $key !== 'rooms') {
                $auth[$key] = $value;

                continue;
            }
            foreach (explode(',', $value) as $part) {
                $room = trim($part);
                if ($room !== '' && ! in_array($room, $rooms, true)) {
                    $rooms[] = $room;
                }
            }
        }
        $headers = $request->header();
        if (isset($headers['authorization'])) {
            $auth['authorization'] = $headers['authorization'];
        }
        $this->clients[$id] = $socket;
        $this->handshakes[$id] = compact('auth', 'headers');
        $socket->onMessage = static fn (TcpConnection $connection) => $connection->destroy();
        $timer = Timer::add($this->keepAliveInterval / 1000, fn () => $this->frame($socket, ": keepalive\n\n"));
        $socket->onClose = function () use ($timer, $id): void {
            Timer::del($timer);
            $this->disconnect($id, 'connection closed');
        };
        $this->sendTo($id, 'connected', ['clientId' => $id]);
        foreach ($this->connections as $handler) {
            $handler($id, ['remoteAddress' => $socket->getRemoteIp()]);
        }
        foreach ($rooms as $name) {
            $this->join($id, $name);
        }
    }

    private function frame(TcpConnection $socket, string $text): void
    {
        if ($socket->getSendBufferQueueSize() + strlen($text) > self::LIMIT) {
            $socket->close();

            return;
        }
        $socket->send($text, true);
    }

    public function sendTo(string $clientId, string $event, mixed $data): void
    {
        $socket = $this->clients[$clientId] ?? throw new RuntimeException("Client \"$clientId\" is not connected");
        if ($event === '' || preg_match('/[\r\n]/', $event)) {
            throw new RuntimeException('Invalid SSE event name');
        }
        $this->frame($socket, "event: $event\ndata: ".json_encode($data, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR)."\n\n");
    }

    private function matches(string $id, Request $request): bool
    {
        $state = $this->handshakes[$id] ?? null;
        if (! $state) {
            return false;
        }
        foreach (['authorization', 'cookie'] as $key) {
            if (isset($state['headers'][$key]) && ! hash_equals($state['headers'][$key], $request->header($key, ''))) {
                return false;
            }
        }
        $token = $state['auth']['token'] ?? null;
        $given = $request->get('token') ?: preg_replace('/^Bearer /', '', $request->header('authorization', ''));

        return ! is_string($token) || (is_string($given) && hash_equals($token, $given));
    }

    /** @return array{int,?string} */
    private function post(Request $request): array
    {
        $raw = $request->rawBody();
        if (strlen($raw) > self::LIMIT) {
            return [413, 'Message is too large'];
        }
        try {
            $body = json_decode($raw, flags: JSON_THROW_ON_ERROR);
        } catch (\JsonException) {
            return [400, 'Invalid JSON'];
        }
        $id = $body->clientId ?? null;
        if (! is_string($id) || $id === '') {
            return [400, 'Missing clientId'];
        }
        if (! $this->matches($id, $request)) {
            return [404, 'Unknown clientId'];
        }
        $event = property_exists($body, 'event') ? $body->event : 'message';
        if (! is_string($event) || $event === '' || preg_match('/[\r\n]/', $event)) {
            return [400, 'Invalid event'];
        }
        $data = $body->data ?? null;
        if (str_starts_with($event, 'molecule:')) {
            $room = $data->room ?? null;
            $op = substr($event, 9);
            if (! in_array($op, ['join', 'leave', 'room-send'], true)) {
                return [400, "Unknown reserved event \"$event\""];
            }
            if (! is_string($room) || $room === '') {
                return [400, "Invalid $op payload"];
            }
            if ($op === 'join') {
                $this->join($id, $room);

                return [202, null];
            }
            if ($op === 'leave') {
                $this->leave($id, $room);

                return [202, null];
            }
            if (! is_string($data->event ?? null) || $data->event === '') {
                return [400, 'Invalid room-send payload'];
            }
            if (! isset($this->protocol[$room][$id])) {
                return [403, "Not joined to room \"$room\""];
            }
            $this->dispatch($room, $id, $data->event, $data->data ?? null);
        } else {
            foreach ($this->getRooms() as $row) {
                if ((! isset($body->room) || $body->room === '' || $body->room === $row['id']) && in_array($id, $row['clients'], true)) {
                    $this->dispatch($row['id'], $id, $event, $data);
                }
            }
        }

        return [200, null];
    }
}
