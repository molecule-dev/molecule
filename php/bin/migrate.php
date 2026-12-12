<?php

declare(strict_types=1);

use Illuminate\Contracts\Console\Kernel;

$app = require dirname(__DIR__).'/bootstrap/app.php';
$app->make(Kernel::class)->bootstrap();
if (config('database.default') === 'sqlite') {
    $path = config('database.connections.sqlite.database');
    if (! is_file($path) && $path !== ':memory:') {
        touch($path);
        chmod($path, 0600);
    }
}
require dirname(__DIR__).'/database/schema.php';
