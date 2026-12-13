<?php

declare(strict_types=1);

use Illuminate\Contracts\Console\Kernel;
use Molecule\Realtime\RealtimeServer;

$app = require dirname(__DIR__).'/bootstrap/app.php';
$app->make(Kernel::class)->bootstrap();
if (! $app->bound(RealtimeServer::class)) {
    fwrite(STDERR, "Inject a realtime provider to enable the WebSocket server.\n");
    exit(1);
}
$app->make(RealtimeServer::class)->listen(env('MOLECULE_REALTIME_ADDR', '127.0.0.1:4001'));
