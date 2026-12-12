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
        if (in_array('@molecule/api-realtime-sse', config('bonds'), true)) {
            $this->app->singleton(Realtime\RealtimeServer::class, static fn () => new Realtime\SseProvider(corsOrigin: env('SSE_CORS_ORIGIN', env('APP_ORIGIN', env('SITE_ORIGIN')))));
            $this->app->make(Realtime\Realtime::class)->setProvider($this->app->make(Realtime\RealtimeServer::class));
        } elseif (in_array('@molecule/api-realtime-ws', config('bonds'), true)) {
            $this->app->singleton(Realtime\RealtimeServer::class, Realtime\WebSocketProvider::class);
            $this->app->make(Realtime\Realtime::class)->setProvider($this->app->make(Realtime\RealtimeServer::class));
        }
        $driver = match (true) {
            in_array('@molecule/api-database-postgresql', config('bonds'), true) => 'pgsql',
            in_array('@molecule/api-database-mysql', config('bonds'), true) => 'mysql',
            default => 'sqlite',
        };
        config(['database.default' => $driver]);
        $this->app->singleton(Core\Database::class, function () {
            $this->app->make('db');

            return new Core\Database($this->app->make(Bonds::class));
        });
        $this->app->bind(Core\DataStore::class, fn () => $this->app->make(Core\Database::class)->getStore());
        $this->app->afterResolving('db', function (DatabaseManager $manager): void {
            $pool = $manager->connection();
            $registry = new Core\Database($this->app->make(Bonds::class));
            $registry->setPool($pool);
            $registry->setStore(match ($pool->getDriverName()) {
                'pgsql' => new Providers\PostgresStore($pool),
                'mysql' => new Providers\MysqlStore($pool),
                'sqlite' => new Providers\SqliteStore($pool),
                default => throw new \LogicException('Unsupported database driver.')
            });
        });
    }
}
