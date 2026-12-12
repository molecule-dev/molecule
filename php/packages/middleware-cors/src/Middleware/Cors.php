<?php

declare(strict_types=1);

namespace Molecule\Middleware;

use Closure;
use LogicException;
use Molecule\Bonds;

final readonly class Cors
{
    private const KEY = 'middleware:cors';

    public function __construct(private Bonds $bonds) {}

    public function setCors(callable $handler): void
    {
        $this->bonds->bond(self::KEY, Closure::fromCallable($handler));
    }

    public function hasCors(): bool
    {
        return $this->bonds->isBonded(self::KEY);
    }

    public function getCors(): callable
    {
        return $this->bonds->get(self::KEY) ?? throw new LogicException('No CORS implementation has been bonded. Install a CORS bond (e.g., @molecule/api-middleware-cors-express).');
    }

    public function cors(mixed $request, mixed $response, callable $next): mixed
    {
        return ($this->getCors())($request, $response, $next);
    }

    public function setCorsFactory(callable $factory): void
    {
        $this->bonds->bond(self::KEY.':factory', Closure::fromCallable($factory));
    }

    public function getCorsFactory(): ?callable
    {
        return $this->bonds->get(self::KEY.':factory');
    }

    /**
     * @param array<string,mixed> $options */
    public function createCorsMiddleware(array $options): callable
    {
        $factory = $this->getCorsFactory() ?? throw new LogicException('No CORS factory has been bonded. Install a CORS bond (e.g., @molecule/api-middleware-cors-express).');

        return $factory($options);
    }

    public const CAPACITOR_ORIGINS = ['capacitor://localhost', 'https://localhost', 'capacitor-electron://-'];

    public const LOCAL = '/^https?:\\/\\/(localhost|127\\.0\\.0\\.1)(:\\d+)?$/D';

    /** @param array<string,mixed> $env
     * @return array{origin:list<string>,credentials:bool,exposedHeaders:string} */
    public static function createDefaultCorsOptions(array $env): array
    {
        $origin = ['capacitor://localhost', 'capacitor-electron://-'];
        if (in_array($env['NODE_ENV'] ?? null, ['test', 'development'], true)) {
            $origin[] = self::LOCAL;
        }
        if (in_array($env['CAPACITOR_ANDROID'] ?? null, ['true', '1', true], true)) {
            $host = trim($env['CAPACITOR_ANDROID_HOSTNAME'] ?? '');
            $origin[] = 'https://'.(preg_match('/^[a-z0-9.-]+$/iD', $host) ? $host : 'localhost');
        }
        foreach (['APP_ORIGIN', 'SITE_ORIGIN', 'CORS_ORIGIN', 'APP_URL'] as $name) {
            foreach (explode(',', $env[$name] ?? '') as $value) {
                $value = trim($value);
                if ($value === '') {
                    continue;
                }
                $url = parse_url($value);
                $scheme = strtolower($url['scheme'] ?? '');
                if (isset($url['host']) && in_array($scheme, ['http', 'https'], true)) {
                    $port = $url['port'] ?? null;
                    $value = $scheme.'://'.strtolower($url['host']).($port !== null && $port !== ($scheme === 'https' ? 443 : 80) ? ':'.$port : '');
                }
                $origin[] = $value;
            }
        }
        if (! empty($env['APP_URL_SCHEME'])) {
            $origin[] = $env['APP_URL_SCHEME'].'://-';
        }

        return ['origin' => array_values(array_unique($origin)), 'credentials' => true, 'exposedHeaders' => 'authorization, set-authorization'];
    }
}
