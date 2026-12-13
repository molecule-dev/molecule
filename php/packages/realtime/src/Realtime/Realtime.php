<?php

declare(strict_types=1);

namespace Molecule\Realtime;

use LogicException;
use Molecule\Bonds;

/** Callback registration can precede booting the transport and binding its listener. */
final class Realtime implements RealtimeServer
{
    /** @var array<string,list<callable>> */
    private array $pending = ['onConnection' => [], 'onDisconnection' => [], 'onMessage' => [], 'onJoinRequest' => []];

    public function __construct(private readonly Bonds $registry)
    {
        $registry->expectBond('realtime');
    }

    public function setProvider(RealtimeServer $provider): void
    {
        $this->registry->bond('realtime', $provider);
        foreach ($this->pending as $method => $handlers) {
            foreach ($handlers as $handler) {
                $provider->$method($handler);
            }
            $this->pending[$method] = [];
        }
    }

    public function hasProvider(): bool
    {
        return $this->registry->isBonded('realtime');
    }

    public function getProvider(): RealtimeServer
    {
        $provider = $this->registry->get('realtime');
        if (! $provider instanceof RealtimeServer) {
            throw new LogicException("Realtime provider not configured. Bond one first using bond('realtime', provider).");
        }

        return $provider;
    }

    private function register(string $method, callable $handler): void
    {
        if ($this->hasProvider()) {
            $this->getProvider()->$method($handler);
        } else {
            $this->pending[$method][] = $handler;
        }
    }

    public function onConnection(callable $handler): void
    {
        $this->register(__FUNCTION__, $handler);
    }

    public function onDisconnection(callable $handler): void
    {
        $this->register(__FUNCTION__, $handler);
    }

    public function onJoinRequest(callable $guard): void
    {
        $this->register(__FUNCTION__, $guard);
    }

    public function onMessage(callable $handler): void
    {
        $this->register(__FUNCTION__, $handler);
    }

    public function listen(string $address): void
    {
        $this->getProvider()->listen($address);
    }

    public function createRoom(string $name, array $options = []): array
    {
        return $this->getProvider()->createRoom($name, $options);
    }

    public function joinRoom(string $roomId, string $clientId): void
    {
        $this->getProvider()->joinRoom($roomId, $clientId);
    }

    public function leaveRoom(string $roomId, string $clientId): void
    {
        $this->getProvider()->leaveRoom($roomId, $clientId);
    }

    public function broadcast(string $room, string $event, mixed $data): void
    {
        $this->getProvider()->broadcast($room, $event, $data);
    }

    public function sendTo(string $clientId, string $event, mixed $data): void
    {
        $this->getProvider()->sendTo($clientId, $event, $data);
    }

    public function getPresence(string $room): array
    {
        return $this->getProvider()->getPresence($room);
    }

    public function getRooms(): array
    {
        return $this->getProvider()->getRooms();
    }

    public function close(): void
    {
        $this->getProvider()->close();
    }
}
