<?php

declare(strict_types=1);

namespace Molecule\Bonds;

use Illuminate\Database\Connection;
use Molecule\Bonds;
use Molecule\Contracts\EmailTransport;
use Molecule\Core\Analytics;
use Molecule\Core\Cache;
use Molecule\Core\Config;
use Molecule\Core\Database;
use Molecule\Core\DataStore;
use Molecule\Core\ErrorTracking;
use Molecule\Core\Geolocation;
use Molecule\Core\Http;
use Molecule\Core\Jwt;
use Molecule\Core\Password;
use Molecule\Core\PushNotifications;
use Molecule\Core\Queue;
use Molecule\Core\RateLimit;
use Molecule\Core\Search;
use Molecule\Core\Secrets;
use Molecule\Core\TwoFactor;
use Molecule\Core\Uploads;
use Molecule\Core\UploadStorage;
use Molecule\Core\Webhook;
use Molecule\DeviceService;
use Molecule\Emails;
use Molecule\Middleware\BodyParser;
use Molecule\Middleware\CookieParser;
use Molecule\Middleware\Cors;
use Molecule\Middleware\ExpressBodyParser;
use Molecule\Middleware\ExpressCookies;
use Molecule\Middleware\ExpressCors;
use Molecule\Providers\Bcrypt;
use Molecule\Providers\ConsoleTracker;
use Molecule\Providers\EmailCapture;
use Molecule\Providers\EnvConfig;
use Molecule\Providers\Environment;
use Molecule\Providers\FetchClient;
use Molecule\Providers\FilesystemUploads;
use Molecule\Providers\HttpWebhook;
use Molecule\Providers\JsonWebToken;
use Molecule\Providers\MemoryCache;
use Molecule\Providers\MemoryRateLimit;
use Molecule\Providers\Nominatim;
use Molecule\Providers\PaymentsCapture;
use Molecule\Providers\PushCapture;
use Molecule\Providers\QueueProvider;
use Molecule\Providers\Totp;
use Molecule\Server\ExpressServer;

final class ExpressDefaultBonds
{
    /**
     * @param  array<string,string|null>|null  $env
     * @return array<string,string|null>
     */
    private static function readEnv(?array $env): array
    {
        if ($env !== null) {
            return $env;
        }
        $merged = [];
        foreach ($_ENV + getenv() as $k => $v) {
            if (is_string($k) && is_string($v)) {
                $merged[$k] = $v;
            }
        }

        return $merged;
    }

    /** @param array<string,string|null> $env */
    private static function devFallbackAllowed(array $env): bool
    {
        return ($env['NODE_ENV'] ?? '') !== 'production';
    }

    private static function logDevFallback(Bonds $bonds, string $category, string $missing, string $fallback): void
    {
        $bonds->getLogger()->info(
            "bonds: {$missing} not set — wiring {$fallback} for {$category} (zero-credential development default; the boot config report lists what production needs)"
        );
    }

    /** @param array<string,string|null>|null $env */
    public static function setupConfigEnv(Bonds $bonds, ?array $env = null): void
    {
        $clean = [];
        foreach (self::readEnv($env) as $k => $v) {
            if (is_string($v)) {
                $clean[$k] = $v;
            }
        }
        (new Config($bonds))->setProvider(new EnvConfig($clean));
    }

    public static function setupDatabasePostgresql(Bonds $bonds, Connection $pool, DataStore $store): void
    {
        $db = new Database($bonds);
        $db->setPool($pool);
        $db->setStore($store);
    }

    public static function setupJwtJsonwebtoken(Bonds $bonds): void
    {
        (new Jwt($bonds))->setProvider(new JsonWebToken);
    }

    public static function setupMiddlewareBodyParserExpress(Bonds $bonds): void
    {
        $adapter = new ExpressBodyParser;
        $parser = new BodyParser($bonds);
        $parser->setBodyParser($adapter);
        $parser->setJsonParserFactory($adapter->jsonParserFactory(...));
        $parser->setUploadParserFactory($adapter->uploadParserFactory(...));
    }

    public static function setupMiddlewareCookieParserExpress(Bonds $bonds): void
    {
        $adapter = new ExpressCookies;
        $parser = new CookieParser($bonds);
        $parser->setCookieParser($adapter);
        $parser->setCookieParserFactory($adapter->cookieParserFactory(...));
    }

    public static function setupMiddlewareCorsExpress(Bonds $bonds): void
    {
        $adapter = new ExpressCors;
        $cors = new Cors($bonds);
        $cors->setCors($adapter);
        $cors->setCorsFactory($adapter->corsFactory(...));
    }

    public static function setupPasswordBcrypt(Bonds $bonds): void
    {
        (new Password($bonds))->setProvider(new Bcrypt);
    }

    public static function setupSecretsEnv(Bonds $bonds): void
    {
        (new Secrets($bonds))->setProvider(new Environment);
    }

    public static function setupServiceDevice(Bonds $bonds): void
    {
        $bonds->bond('device', new DeviceService($bonds));
    }

    public static function setupTwoFactorOtplib(Bonds $bonds): void
    {
        (new TwoFactor($bonds))->setProvider(new Totp);
    }

    public static function setupEmailsCapture(Bonds $bonds): void
    {
        (new Emails($bonds))->setTransport(new EmailCapture($bonds));
    }

    /** @param array<string,string|null>|null $env */
    public static function setupEmailsMailgun(Bonds $bonds, EmailTransport $mailgunProvider, ?array $env = null): void
    {
        $vars = self::readEnv($env);
        if (self::devFallbackAllowed($vars) && (empty($vars['MAILGUN_API_KEY']) || empty($vars['MAILGUN_DOMAIN']))) {
            self::logDevFallback($bonds, 'emails', 'MAILGUN_API_KEY/MAILGUN_DOMAIN', '@molecule/api-emails-capture');
            (new Emails($bonds))->setTransport(new EmailCapture($bonds));

            return;
        }
        (new Emails($bonds))->setTransport($mailgunProvider);
    }

    public static function setupPaymentsStripe(Bonds $bonds, object $provider): void
    {
        $bonds->bond('payments', 'stripe', $provider);
    }

    /** @param array<string,mixed> $options */
    public static function setupPaymentsCapture(Bonds $bonds, array $options = []): void
    {
        $bonds->bond('payments', 'stripe', new PaymentsCapture($options));
    }

    /** @param array<string,string|null>|null $env */
    public static function setupSearchMeilisearch(Bonds $bonds, object $meilisearchProvider, object $postgresProvider, ?array $env = null): void
    {
        $vars = self::readEnv($env);
        if (self::devFallbackAllowed($vars) && empty($vars['MEILISEARCH_URL'])) {
            self::logDevFallback($bonds, 'search', 'MEILISEARCH_URL', '@molecule/api-search-postgres');
            (new Search($bonds))->setProvider($postgresProvider);

            return;
        }
        (new Search($bonds))->setProvider($meilisearchProvider);
    }

    /** @param array<string,string|null>|null $env */
    public static function setupUploadsS3(Bonds $bonds, UploadStorage $s3Provider, ?UploadStorage $filesystemProvider = null, ?array $env = null): void
    {
        $vars = self::readEnv($env);
        if (
            self::devFallbackAllowed($vars)
            && (empty($vars['AWS_ACCESS_KEY_ID']) || empty($vars['AWS_SECRET_ACCESS_KEY']) || empty($vars['AWS_S3_BUCKET']))
        ) {
            self::logDevFallback($bonds, 'uploads', 'AWS_* / AWS_S3_BUCKET', '@molecule/api-uploads-filesystem');
            (new Uploads($bonds))->setProvider($filesystemProvider ?? new FilesystemUploads($vars['FILE_UPLOAD_PATH'] ?? sys_get_temp_dir().'/molecule-uploads'));

            return;
        }
        (new Uploads($bonds))->setProvider($s3Provider);
    }

    /** @param array<string,string|null>|null $env */
    public static function setupPushNotificationsWebPush(Bonds $bonds, object $webPushProvider, ?array $env = null): void
    {
        $vars = self::readEnv($env);
        if (self::devFallbackAllowed($vars) && (empty($vars['VAPID_PUBLIC_KEY']) || empty($vars['VAPID_PRIVATE_KEY']))) {
            self::logDevFallback($bonds, 'push-notifications', 'VAPID_*', '@molecule/api-push-capture');
            (new PushNotifications($bonds))->setProvider(new PushCapture($bonds));

            return;
        }
        (new PushNotifications($bonds))->setProvider($webPushProvider);
    }

    /** @param array<string,string|null>|null $env */
    public static function setupGeolocationMapbox(Bonds $bonds, object $mapboxProvider, ?array $env = null): void
    {
        $vars = self::readEnv($env);
        if (self::devFallbackAllowed($vars) && empty($vars['MAPBOX_ACCESS_TOKEN'])) {
            self::logDevFallback($bonds, 'geolocation', 'MAPBOX_ACCESS_TOKEN', '@molecule/api-geolocation-nominatim');
            (new Geolocation($bonds))->setProvider(new Nominatim);

            return;
        }
        (new Geolocation($bonds))->setProvider($mapboxProvider);
    }

    /** @param array<string,string|null>|null $env */
    public static function setupGeolocationGoogle(Bonds $bonds, object $googleProvider, ?array $env = null): void
    {
        $vars = self::readEnv($env);
        if (self::devFallbackAllowed($vars) && empty($vars['GOOGLE_MAPS_API_KEY'])) {
            self::logDevFallback($bonds, 'geolocation', 'GOOGLE_MAPS_API_KEY', '@molecule/api-geolocation-nominatim');
            (new Geolocation($bonds))->setProvider(new Nominatim);

            return;
        }
        (new Geolocation($bonds))->setProvider($googleProvider);
    }

    /** @param array<string,string|null>|null $env */
    public static function setupCacheRedis(Bonds $bonds, object $redisProvider, ?array $env = null): void
    {
        $vars = self::readEnv($env);
        if (self::devFallbackAllowed($vars) && empty($vars['REDIS_URL'])) {
            self::logDevFallback($bonds, 'cache', 'REDIS_URL', '@molecule/api-cache-memory');
            (new Cache($bonds))->setProvider(new MemoryCache);

            return;
        }
        (new Cache($bonds))->setProvider($redisProvider);
    }

    public static function setupQueueMemory(Bonds $bonds): void
    {
        (new Queue($bonds))->setProvider(new QueueProvider);
    }

    /** @param array<string,string|null>|null $env */
    public static function setupQueueRedis(Bonds $bonds, object $redisProvider, ?array $env = null): void
    {
        $vars = self::readEnv($env);
        if (self::devFallbackAllowed($vars) && empty($vars['REDIS_URL'])) {
            self::logDevFallback($bonds, 'queue', 'REDIS_URL', '@molecule/api-queue-memory');
            self::setupQueueMemory($bonds);

            return;
        }
        (new Queue($bonds))->setProvider($redisProvider);
    }

    public static function setupApiAnalyticsDefault(Bonds $bonds): void
    {
        (new Analytics($bonds))->setProvider(new class
        {
            /** @param array<string,mixed> $user */
            public function identify(array $user): void {}

            /** @param array<string,mixed> $event */
            public function track(array $event): void {}

            /** @param array<string,mixed> $page */
            public function page(array $page): void {}
        });
    }

    public static function setupErrorTrackingConsole(Bonds $bonds): void
    {
        (new ErrorTracking($bonds))->setProvider(new ConsoleTracker($bonds->getLogger()));
    }

    public static function setupRateLimitMemory(Bonds $bonds): void
    {
        (new RateLimit($bonds))->setProvider(new MemoryRateLimit);
    }

    public static function setupHttpFetch(Bonds $bonds): void
    {
        (new Http($bonds))->setClient(new FetchClient);
    }

    public static function setupWebhookHttp(Bonds $bonds): void
    {
        (new Webhook($bonds))->setProvider(new HttpWebhook);
    }

    public static function setupRealtime(Bonds $bonds, object $provider): void
    {
        $bonds->bond('realtime', $provider);
        ExpressServer::registerServerCreatedHook(static function (ExpressServer $server) use ($provider): void {
            if (method_exists($provider, 'attachHttpServer')) {
                $provider->attachHttpServer($server);
            }
        });
    }

    /** @param array<string,string|null>|null $env */
    public static function nonProdDefaultModel(string $envVar, string $cheapModel, ?array $env = null): ?string
    {
        $vars = self::readEnv($env);
        if (! empty($vars[$envVar])) {
            return (string) $vars[$envVar];
        }
        if (self::devFallbackAllowed($vars)) {
            return $cheapModel;
        }

        return null;
    }
}
