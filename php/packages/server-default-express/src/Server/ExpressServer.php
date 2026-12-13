<?php

declare(strict_types=1);

namespace Molecule\Server;

use Closure;
use Illuminate\Http\Request;
use Molecule\Bonds;
use Molecule\Core\ErrorTracking;
use Molecule\Middleware\BodyParser;
use Molecule\Middleware\CookieParser;
use Molecule\Middleware\Cors;
use Symfony\Component\HttpFoundation\Response;
use Throwable;

final class ExpressServer
{
    /** @var array<string,array{statusCode:int,errorKey:string,message:string}> */
    public const BODY_PARSER_CLIENT_ERRORS = [
        'entity.parse.failed' => [
            'statusCode' => 400,
            'errorKey' => 'middleware.error.badRequest',
            'message' => 'Bad request.',
        ],
        'request.aborted' => [
            'statusCode' => 400,
            'errorKey' => 'middleware.error.badRequest',
            'message' => 'Bad request.',
        ],
        'entity.too.large' => [
            'statusCode' => 413,
            'errorKey' => 'middleware.error.payloadTooLarge',
            'message' => 'The request is too large.',
        ],
        'encoding.unsupported' => [
            'statusCode' => 415,
            'errorKey' => 'middleware.error.badRequest',
            'message' => 'Unsupported content encoding.',
        ],
        'charset.unsupported' => [
            'statusCode' => 415,
            'errorKey' => 'middleware.error.badRequest',
            'message' => 'Unsupported charset.',
        ],
    ];

    public const KEEP_ALIVE_TIMEOUT_MS = 65000;

    public const HEADERS_TIMEOUT_MS = 66000;

    /** @var list<callable(self):void> */
    private static array $serverCreatedHooks = [];

    public function __construct(
        private readonly ExpressRouter $root,
        private readonly Bonds $bonds,
        private readonly ?ExpressLifecycle $lifecycle,
        private readonly int $port,
    ) {}

    /** @param callable(self):void $hook */
    public static function registerServerCreatedHook(callable $hook): void
    {
        self::$serverCreatedHooks[] = $hook;
    }

    public static function resetServerCreatedHooksForTests(): void
    {
        self::$serverCreatedHooks = [];
    }

    /** @return array{statusCode:int,errorKey:string,message:string}|null */
    public static function classifyTaggedError(mixed $error): ?array
    {
        if (is_array($error)) {
            if (isset($error['statusCode'], $error['errorKey']) && (is_int($error['statusCode']) || is_float($error['statusCode'])) && is_string($error['errorKey'])) {
                return [
                    'statusCode' => (int) $error['statusCode'],
                    'errorKey' => $error['errorKey'],
                    'message' => isset($error['message']) && is_string($error['message']) ? $error['message'] : 'Error',
                ];
            }
            if (isset($error['type']) && is_string($error['type']) && isset(self::BODY_PARSER_CLIENT_ERRORS[$error['type']])) {
                return self::BODY_PARSER_CLIENT_ERRORS[$error['type']];
            }

            return null;
        }
        if (is_object($error)) {
            $props = get_object_vars($error);
            $statusCode = $props['statusCode'] ?? null;
            $errorKey = $props['errorKey'] ?? null;
            if ((is_int($statusCode) || is_float($statusCode)) && is_string($errorKey)) {
                $message = $error instanceof Throwable
                    ? $error->getMessage()
                    : (isset($props['message']) && is_string($props['message']) ? $props['message'] : 'Error');

                return [
                    'statusCode' => (int) $statusCode,
                    'errorKey' => $errorKey,
                    'message' => $message,
                ];
            }
            $type = $props['type'] ?? null;
            if (is_string($type) && isset(self::BODY_PARSER_CLIENT_ERRORS[$type])) {
                return self::BODY_PARSER_CLIENT_ERRORS[$type];
            }
        }

        return null;
    }

    public static function securityHeadersMiddleware(Request $req, ExpressResponse $res, callable $next, ?bool $production = null): mixed
    {
        $res->set([
            'X-Content-Type-Options' => 'nosniff',
            'X-Frame-Options' => 'DENY',
            'X-XSS-Protection' => '0',
            'Referrer-Policy' => 'strict-origin-when-cross-origin',
            'Content-Security-Policy' => "frame-ancestors 'none'",
        ]);
        $isProd = $production ?? ((getenv('NODE_ENV') ?: ($_ENV['NODE_ENV'] ?? '')) === 'production');
        if ($isProd) {
            $res->setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload');
        }

        return $next();
    }

    public static function errorMiddleware(mixed $error, Request $req, ExpressResponse $res, ?Bonds $bonds = null): Response
    {
        $isHead = strtoupper($req->getMethod()) === 'HEAD';
        if (is_string($error) && preg_match('/^Unauthorized\.?$/D', $error) === 1) {
            if (! $res->headersSent) {
                $res->status(401)->send($error);
            }

            return $res->toSymfonyResponse($isHead);
        }
        $tagged = self::classifyTaggedError($error);
        if ($tagged !== null) {
            if ($tagged['statusCode'] >= 500 && $bonds !== null) {
                $bonds->getLogger()->warn($tagged['message'], ['errorKey' => $tagged['errorKey']]);
            }
            if (! $res->headersSent) {
                $res->status($tagged['statusCode'])->json([
                    'error' => $tagged['message'],
                    'errorKey' => $tagged['errorKey'],
                ]);
            }

            return $res->toSymfonyResponse($isHead);
        }
        if ($bonds !== null) {
            $bonds->getLogger()->error($error instanceof Throwable ? $error->getMessage() : (is_string($error) ? $error : 'Internal Server Error'));
            (new ErrorTracking($bonds))->captureException($error, [
                'tags' => ['source' => 'express'],
                'request' => ['method' => $req->getMethod(), 'url' => $req->getRequestUri()],
            ]);
        }
        if (! $res->headersSent) {
            $res->status(500)->json(['error' => 'Internal Server Error']);
        }

        return $res->toSymfonyResponse($isHead);
    }

    /**
     * @param  array{
     *   bonds?:Bonds,
     *   setupBonds:callable():void,
     *   runMigrations:callable():void,
     *   getRouter:callable():(array{router:ExpressRouter}|ExpressRouter),
     *   preBodyParser?:callable(ExpressRouter):void,
     *   postBondsSetup?:callable():void,
     *   preApiRouter?:callable(ExpressRouter):void,
     *   production?:bool,
     *   lifecycle?:array{disabled?:bool,provider?:ExpressLifecycle}
     * }  $options
     * @return Closure(?int):self
     */
    public static function createServerFactory(array $options): Closure
    {
        return static function (?int $port = null) use ($options): self {
            $bonds = $options['bonds'] ?? new Bonds;
            $lifecycleOpts = $options['lifecycle'] ?? [];
            $lifecycle = null;
            if (empty($lifecycleOpts['disabled'])) {
                $lifecycle = $lifecycleOpts['provider'] ?? new ExpressLifecycle;
                $bonds->bond('process-lifecycle', $lifecycle);
            }

            ($options['runMigrations'])();
            ($options['setupBonds'])();
            if (isset($options['postBondsSetup'])) {
                ($options['postBondsSetup'])();
            }

            $loaded = ($options['getRouter'])();
            $apiRouter = $loaded instanceof ExpressRouter ? $loaded : $loaded['router'];

            $root = new ExpressRouter;
            $production = $options['production'] ?? null;
            $root->use(static fn (Request $req, ExpressResponse $res, callable $next) => self::securityHeadersMiddleware($req, $res, $next, $production));

            if ($lifecycle !== null) {
                $root->use(static function (Request $req, ExpressResponse $res, callable $next) use ($lifecycle) {
                    $path = ExpressRouter::normalizePath($req->getPathInfo());
                    if ($lifecycle->isDraining()) {
                        $res->setHeader('connection', 'close');
                    }
                    if ($path !== '/health/live' && $path !== '/health/ready') {
                        $release = $lifecycle->beginRequest();
                        $res->once('finish', $release);
                    }

                    return $next();
                });
                $root->get('/health/live', static function (Request $req, ExpressResponse $res) use ($lifecycle): void {
                    $report = $lifecycle->isLive();
                    $res->setHeader('cache-control', 'no-store');
                    $res->status($report['live'] ? 200 : 503)->json([
                        'status' => $report['live'] ? 'live' : 'not_live',
                        'uptimeMs' => $report['uptimeMs'],
                        'checks' => $report['checks'],
                    ]);
                });
                $root->get('/health/ready', static function (Request $req, ExpressResponse $res) use ($lifecycle): void {
                    $report = $lifecycle->isReady();
                    $status = $report['ready'] ? 'ready' : ($report['draining'] ? 'draining' : 'not_ready');
                    $res->setHeader('cache-control', 'no-store');
                    if ($report['draining']) {
                        $res->setHeader('connection', 'close');
                    }
                    $res->status($report['ready'] ? 200 : 503)->json([
                        'status' => $status,
                        'state' => $report['state'],
                        'warm' => $report['warm'],
                        'inFlightRequests' => $report['inFlightRequests'],
                        'checks' => $report['checks'],
                    ]);
                });
            }

            $corsMw = self::bridgeCors($bonds);
            $cookieMw = self::bridgeCookies($bonds);
            $bodyMw = self::bridgeBodyParser($bonds);

            if (isset($options['preBodyParser'])) {
                $root->use($corsMw, $cookieMw);
                ($options['preBodyParser'])($root);
                $root->use($bodyMw);
            } else {
                $root->use($bodyMw, $cookieMw, $corsMw);
            }

            if (isset($options['preApiRouter'])) {
                ($options['preApiRouter'])($root);
            }

            $root->route('/api', $apiRouter);
            $root->get('/health', static function (Request $req, ExpressResponse $res): void {
                $res->json([
                    'status' => 'ok',
                    'timestamp' => gmdate('Y-m-d\TH:i:s.v\Z'),
                ]);
            });

            $resolvedPort = $port ?? ((int) (getenv('PORT') ?: 4000) ?: 4000);
            $server = new self($root, $bonds, $lifecycle, $resolvedPort);

            $hooks = self::$serverCreatedHooks;
            self::$serverCreatedHooks = [];
            foreach ($hooks as $hook) {
                $hook($server);
            }

            $realtime = $bonds->get('realtime');
            if (is_object($realtime) && method_exists($realtime, 'attachHttpServer')) {
                $realtime->attachHttpServer($server);
            }

            $lifecycle?->markReady();

            return $server;
        };
    }

    public function handle(Request $request): Response
    {
        $response = new ExpressResponse;
        $result = $this->root->dispatch(
            $request,
            $response,
            fn (mixed $error, Request $req, ExpressResponse $res): Response => self::errorMiddleware($error, $req, $res, $this->bonds),
        );
        if ($result !== null) {
            return $result;
        }
        $response->status(404)->send('Cannot '.$request->getMethod().' '.$request->getPathInfo());

        return $response->toSymfonyResponse(strtoupper($request->getMethod()) === 'HEAD');
    }

    public function lifecycle(): ?ExpressLifecycle
    {
        return $this->lifecycle;
    }

    public function port(): int
    {
        return $this->port;
    }

    public function keepAliveTimeout(): int
    {
        return self::KEEP_ALIVE_TIMEOUT_MS;
    }

    public function headersTimeout(): int
    {
        return self::HEADERS_TIMEOUT_MS;
    }

    private static function bridgeCors(Bonds $bonds): Closure
    {
        return static function (Request $req, ExpressResponse $res, callable $next) use ($bonds) {
            $cors = new Cors($bonds);
            if (! $cors->hasCors()) {
                return $next();
            }
            $sym = new Response;
            $called = false;
            $cors->cors($req, $sym, static function () use (&$called): void {
                $called = true;
            });
            $res->mergeFromSymfonyResponse($sym);
            if (! $called) {
                $res->status($sym->getStatusCode())->end((string) $sym->getContent());

                return null;
            }

            return $next();
        };
    }

    private static function bridgeCookies(Bonds $bonds): Closure
    {
        return static function (Request $req, ExpressResponse $res, callable $next) use ($bonds) {
            $cookies = new CookieParser($bonds);
            if (! $cookies->hasCookieParser()) {
                return $next();
            }

            return $cookies->cookieParser($req, $res, $next);
        };
    }

    private static function bridgeBodyParser(Bonds $bonds): Closure
    {
        return static function (Request $req, ExpressResponse $res, callable $next) use ($bonds) {
            $parser = new BodyParser($bonds);
            if (! $parser->hasBodyParser()) {
                return $next();
            }

            return $parser->bodyParser($req, $res, $next);
        };
    }
}
