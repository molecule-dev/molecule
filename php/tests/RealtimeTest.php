<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Molecule\Bonds;
use Molecule\Realtime\Realtime;
use Molecule\Realtime\WebSocketProvider;
use PHPUnit\Framework\TestCase;
use RuntimeException;
use Symfony\Component\Process\Process;

final class RealtimeTest extends TestCase
{
    public function test_managed_rooms_against_published_provider(): void
    {
        /** @var list<non-empty-list<mixed>> $steps */
        $steps = [
            ['createRoom', 'one', ['metadata' => ['project' => 42], 'maxClients' => 2]],
            ['createRoom', 'two', ['persistent' => true]],
            ['joinRoom', 'room_1', 'a'], ['joinRoom', 'room_1', 'a'],
            ['joinRoom', 'room_1', 'b'], ['joinRoom', 'room_1', 'c'],
            ['getRooms'], ['getPresence', 'room_1'],
            ['leaveRoom', 'room_1', 'a'], ['leaveRoom', 'room_1', 'b'], ['getRooms'],
            ['joinRoom', 'room_2', 'c'], ['leaveRoom', 'room_2', 'c'],
            ['getPresence', 'room_2'], ['getRooms'],
            ['getPresence', 'missing'], ['joinRoom', 'missing', 'a'], ['leaveRoom', 'missing', 'b'],
            ['sendTo', 'missing', 'event', null], ['broadcast', 'missing', 'event', null],
            ['close'], ['close'], ['getRooms'],
        ];
        $node = new Process(['node', __DIR__.'/published/realtime.mjs', 'managed', json_encode($steps, JSON_THROW_ON_ERROR)]);
        $expected = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        $provider = new Realtime(new Bonds);
        self::assertFalse($provider->hasProvider());
        $ws = new WebSocketProvider;
        $provider->setProvider($ws);
        self::assertTrue($provider->hasProvider());
        self::assertSame($ws, $provider->getProvider());
        $actual = [];
        foreach ($steps as $step) {
            $method = array_shift($step);
            try {
                $result = $provider->$method(...$step);
                if ($method === 'getPresence') {
                    self::assertIsArray($result);
                    foreach ($result as $key => $client) {
                        self::assertMatchesRegularExpression('/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/', $client['joinedAt']);
                        unset($result[$key]['joinedAt']);
                    }
                }
                $actual[] = $result;
            } catch (RuntimeException $error) {
                $actual[] = ['error' => $error->getMessage()];
            }
        }
        self::assertSame($expected, $actual);
    }

    public function test_live_sse(): void
    {
        $socket = stream_socket_server('tcp://127.0.0.1:0');
        self::assertIsResource($socket);
        $address = stream_socket_get_name($socket, false);
        self::assertIsString($address);
        fclose($socket);
        $server = new Process([PHP_BINARY, __DIR__.'/fixtures/sse.php', $address]);
        $server->start();
        try {
            $node = new Process(['node', __DIR__.'/published/sse.mjs', $address], null, ['LOG_LEVEL' => 'silent']);
            $node->setTimeout(20);
            $result = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
            self::assertCount(49, $result['expected']);
            self::assertSame($result['expected'], $result['actual']);
        } finally {
            $server->stop();
        }
    }

    public function test_live_presence_against_published_provider(): void
    {
        $socket = stream_socket_server('tcp://127.0.0.1:0');
        self::assertIsResource($socket);
        $address = stream_socket_get_name($socket, false);
        self::assertIsString($address);
        fclose($socket);
        $server = new Process([PHP_BINARY, __DIR__.'/fixtures/realtime.php', $address]);
        $server->start();
        try {
            $node = new Process(['node', __DIR__.'/published/realtime.mjs', $address]);
            $node->setTimeout(20);
            $result = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
            self::assertCount(19, $result['expected']);
            self::assertSame($result['expected'], $result['actual']);
        } finally {
            $server->stop();
        }
    }
}
