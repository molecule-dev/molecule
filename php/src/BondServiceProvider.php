<?php

declare(strict_types=1);

namespace Molecule;

use Illuminate\Database\DatabaseManager;
use Illuminate\Support\ServiceProvider;

final class BondServiceProvider extends ServiceProvider
{
    public function register(): void
    {
        $this->app->singleton(Bonds::class);
        $this->app->singleton(DeviceService::class);
        if (in_array('@molecule/api-resource-device', config('bonds'), true)) {
            $this->app->make(Bonds::class)->bond('device', $this->app->make(DeviceService::class));
        }
        $this->app->singleton(Core\Logger::class);
        $this->app->singleton(Core\Analytics::class);
        $this->app->singleton(Core\Secrets::class);
        $this->app->singleton(Catalogs\EmailTemplates::class);
        $this->app->singleton(Realtime\Realtime::class);
        if (in_array('@molecule/api-realtime-ws', config('bonds'), true)) {
            $this->app->singleton(Realtime\RealtimeServer::class, Realtime\WebSocketProvider::class);
            $this->app->make(Realtime\Realtime::class)->setProvider($this->app->make(Realtime\RealtimeServer::class));
        }
        $driver = match (true) {
            in_array('@molecule/api-database-postgresql', config('bonds'), true) => 'pgsql',
            in_array('@molecule/api-database-mysql', config('bonds'), true) => 'mysql',
            default => 'sqlite',
        };
        config(['database.default' => $driver]);
        $this->app->afterResolving('db', function (DatabaseManager $manager): void {
            $this->app->make(Bonds::class)->bond('database', $manager->connection());
        });
    }
}
