<?php

declare(strict_types=1);

namespace Molecule\Realtime;

interface RealtimeServer
{
    public function listen(string $address): void;

    public function onJoinRequest(callable $guard): void;

    public function onMessage(callable $handler): void;

    public function onConnection(callable $handler): void;

    public function onDisconnection(callable $handler): void;

    public function broadcast(string $room, string $event, mixed $data): void;

    public function sendTo(string $clientId, string $event, mixed $data): void;

    /** @param array{metadata?:mixed,maxClients?:int,persistent?:bool} $options
     * @return array{id:string,name:string,clients:list<string>,metadata?:mixed}
     */
    public function createRoom(string $name, array $options = []): array;

    public function joinRoom(string $roomId, string $clientId): void;

    public function leaveRoom(string $roomId, string $clientId): void;

    /** @return list<array{id:string,name:string,clients:list<string>,metadata?:mixed}> */
    public function getRooms(): array;

    /** @return list<array{clientId:string,joinedAt:string}> */
    public function getPresence(string $room): array;

    public function close(): void;
}
