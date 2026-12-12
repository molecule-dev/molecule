<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Routing\Router;
use Molecule\Bonds;
use Molecule\Core\ProcessLifecycle;
use Molecule\Core\ProcessLifecycleProvider;
use Symfony\Component\HttpFoundation\Response;

final class ExpressLifecycleHttp
{
    /** @param array<string,string>|null $headers */
    public static function applyDrainingResponseHeaders(ProcessLifecycleProvider $provider, Response $response, ?array $headers = null): void
    {
        if (! $provider->isDraining()) {
            return;
        }
        foreach ($headers ?? [] as $name => $value) {
            $response->headers->set($name, $value);
        }
        $response->headers->set('Connection', 'close');
    }

    /** @return Closure(Request,Closure(Request):Response):Response */
    public static function createDrainHeaderMiddleware(ProcessLifecycleProvider $provider): Closure
    {
        return static function (Request $request, Closure $next) use ($provider): Response {
            $drainingAtEntry = $provider->isDraining();
            $response = $next($request);
            if ($drainingAtEntry) {
                $response->headers->set('Connection', 'close');
            }

            return $response;
        };
    }

    /** @return Closure(Request,Closure(Request):Response):Response */
    public static function createLifecycleMiddleware(ProcessLifecycleProvider $provider): Closure
    {
        return static function (Request $request, Closure $next) use ($provider): Response {
            $path = $request->getPathInfo();
            $probePath = $path === '/health/live' || $path === '/health/ready';
            $drainingAtEntry = $provider->isDraining();
            if ($probePath) {
                $response = $next($request);
                if ($drainingAtEntry) {
                    $response->headers->set('Connection', 'close');
                }

                return $response;
            }

            $release = $provider->beginRequest();
            try {
                $response = $next($request);
            } finally {
                $release();
            }

            if ($drainingAtEntry) {
                $response->headers->set('Connection', 'close');
            }

            return $response;
        };
    }

    public static function livenessResponse(ProcessLifecycleProvider $provider): JsonResponse
    {
        $report = $provider->isLive();
        $body = [
            'status' => $report['live'] ? 'live' : 'not_live',
            'uptimeMs' => $report['uptimeMs'],
            'checks' => $report['checks'],
        ];
        $response = new JsonResponse($body, $report['live'] ? 200 : 503);
        $response->headers->set('Cache-Control', 'no-store');

        return $response;
    }

    /** @param (Closure(Request):(?array<string,string>))|null $drainingResponseHeaders */
    public static function readinessResponse(
        ProcessLifecycleProvider $provider,
        Request $request,
        ?Closure $drainingResponseHeaders = null,
    ): JsonResponse {
        $report = $provider->isReady();
        $status = $report['ready']
            ? 'ready'
            : ($report['draining'] ? 'draining' : 'not_ready');
        $body = [
            'status' => $status,
            'state' => $report['state'],
            'warm' => $report['warm'],
            'inFlightRequests' => $report['inFlightRequests'],
            'checks' => $report['checks'],
        ];
        $response = new JsonResponse($body, $report['ready'] ? 200 : 503);
        $response->headers->set('Cache-Control', 'no-store');
        if ($report['draining']) {
            $extra = $drainingResponseHeaders !== null ? $drainingResponseHeaders($request) : null;
            self::applyDrainingResponseHeaders($provider, $response, $extra);
        }

        return $response;
    }

    /** @param array{drainingResponseHeaders?:Closure(Request):(?array<string,string>)} $options */
    public static function mountLifecycleRoutes(Router $router, ProcessLifecycleProvider $provider, array $options = []): void
    {
        $drainingHeaders = $options['drainingResponseHeaders'] ?? null;
        $router->get('/health/live', static fn (): JsonResponse => self::livenessResponse($provider));
        $router->get('/health/ready', static fn (Request $request): JsonResponse => self::readinessResponse($provider, $request, $drainingHeaders));
    }

    /**
     * @param  array{
     *   router?:Router,
     *   bonds?:Bonds,
     *   provider?:ProcessLifecycleProvider,
     *   server?:object,
     *   mountRoutes?:bool,
     *   wireProvider?:bool,
     *   drainingResponseHeaders?:Closure(Request):(?array<string,string>),
     *   drainTimeoutMs?:int,
     *   flipWaitMs?:int,
     *   exit?:Closure(int):void,
     *   signals?:list<string>,
     *   logger?:object,
     *   environment?:array<string,string>
     * }  $options
     * @return array{
     *   provider:ProcessLifecycleProvider,
     *   middleware:Closure(Request,Closure(Request):Response):Response,
     *   markReady:Closure():void,
     *   attachServer:Closure(object):void,
     *   stop:Closure(?string=):void,
     *   uninstall:Closure():void
     * }
     */
    public static function install(array $options = []): array
    {
        $provider = $options['provider'] ?? new ExpressProcessLifecycle;
        if (($options['wireProvider'] ?? true) !== false && isset($options['bonds'])) {
            (new ProcessLifecycle($options['bonds']))->setProvider($provider);
        }

        $middleware = self::createLifecycleMiddleware($provider);
        if (($options['mountRoutes'] ?? true) !== false && isset($options['router'])) {
            $routeOptions = [];
            if (isset($options['drainingResponseHeaders'])) {
                $routeOptions['drainingResponseHeaders'] = $options['drainingResponseHeaders'];
            }
            self::mountLifecycleRoutes($options['router'], $provider, $routeOptions);
        }

        $shutdown = null;
        $attachServer = static function (object $server) use (&$shutdown, $options, $provider): void {
            $shutdown?->uninstall();
            $shutdownOptions = [
                'server' => $server,
                'provider' => $provider,
            ];
            foreach (['drainTimeoutMs', 'flipWaitMs', 'exit', 'signals', 'logger', 'bonds', 'environment'] as $key) {
                if (isset($options[$key])) {
                    $shutdownOptions[$key] = $options[$key];
                }
            }
            $shutdown = GracefulShutdown::install($shutdownOptions);
        };

        if (isset($options['server'])) {
            $attachServer($options['server']);
        }

        return [
            'provider' => $provider,
            'middleware' => $middleware,
            'markReady' => static fn () => $provider->markReady(),
            'attachServer' => $attachServer,
            'stop' => static function (?string $signal = null) use (&$shutdown): void {
                if ($shutdown === null) {
                    return;
                }
                $shutdown->stop($signal ?? 'SIGTERM');
            },
            'uninstall' => static function () use (&$shutdown): void {
                $shutdown?->uninstall();
            },
        ];
    }
}
