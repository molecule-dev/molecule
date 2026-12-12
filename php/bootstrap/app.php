<?php

declare(strict_types=1);

use Illuminate\Foundation\Application;
use Illuminate\Foundation\Configuration\Exceptions;
use Illuminate\Foundation\Configuration\Middleware;
use Illuminate\Foundation\Http\Middleware\ConvertEmptyStringsToNull;
use Illuminate\Foundation\Http\Middleware\TrimStrings;
use Illuminate\Http\Middleware\HandleCors;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Route;
use Molecule\BondServiceProvider;
use Molecule\HttpMiddleware;
use Molecule\Providers\ProviderServiceProvider;
use Molecule\RequestGuard;

require_once dirname(__DIR__).'/vendor/autoload.php';

foreach (['bootstrap/cache', 'storage/framework/cache/data', 'storage/framework/views', 'storage/logs', 'database'] as $directory) {
    $path = dirname(__DIR__).'/'.$directory;
    if (! is_dir($path) && ! mkdir($path, 0700, true) && ! is_dir($path)) {
        throw new RuntimeException("Cannot initialize $directory");
    }
}

return Application::configure(basePath: dirname(__DIR__))
    ->withProviders([BondServiceProvider::class, ProviderServiceProvider::class], false)
    ->withRouting(api: __DIR__.'/../routes/api.php', then: static function (): void {
        Route::get('/health/ready', static function () {
            DB::connection()->getPdo();

            return response()->json(['status' => 'ok']);
        });
    })
    ->withMiddleware(static function (Middleware $middleware): void {
        $middleware->replace(HandleCors::class, HttpMiddleware::class);
        $middleware->remove([TrimStrings::class, ConvertEmptyStringsToNull::class]);
        $middleware->api(append: [RequestGuard::class]);
    })
    ->withExceptions(static function (Exceptions $exceptions): void {
        $exceptions->shouldRenderJsonWhen(static fn () => true);
    })->create();
