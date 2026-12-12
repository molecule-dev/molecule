<?php

declare(strict_types=1);

use Molecule\Bonds;
use Molecule\Realtime\Realtime;
use Molecule\Realtime\SseProvider;

require dirname(__DIR__, 2).'/vendor/autoload.php';

$realtime = new Realtime(new Bonds);
$realtime->onJoinRequest(static fn (array $request): bool => $request['auth']['client'] === 'test' && $request['room'] !== 'private');
$realtime->onMessage(static function (string $room, string $sender, string $event, mixed $payload) use ($realtime): void {
    if ($event === 'echo') {
        $realtime->sendTo($sender, $event, $payload);
    } else {
        $realtime->broadcast($room, $event, $payload);
    }
});
$realtime->setProvider(new SseProvider(corsOrigin: 'https://example.test', headers: ['X-Test' => 'stream']));
$realtime->onJoinRequest(static fn (array $request): bool => $request['room'] === 'broken' ? throw new RuntimeException : true);
$realtime->listen($argv[1]);
