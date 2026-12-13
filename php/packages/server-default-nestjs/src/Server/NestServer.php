<?php

declare(strict_types=1);

namespace Molecule\Server;

use Closure;
use Molecule\Bonds;
use Molecule\Middleware\BodyParser;
use Molecule\Middleware\CookieParser;
use Molecule\Middleware\Cors;
use RuntimeException;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\HttpFoundation\Response;

final class NestServer
{
    public const KEEP_ALIVE_TIMEOUT_MS = 65000;

    public const HEADERS_TIMEOUT_MS = 66000;

    /** @var list<callable(self):void> */
    private static array $serverCreatedHooks = [];

    private bool $serverHooksRan = false;

    public function __construct(
        private readonly NestResourceRouter $root,
        private readonly Bonds $bonds,
        private readonly ?NestLifecycle $lifecycle,
        private readonly NestModule $module,
        private readonly bool $production,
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

    /** @param array{clientAddress?:callable(Request):?string} $options */
    public static function createResourceRouter(array $options = []): NestResourceRouter
    {
        return new NestResourceRouter($options['clientAddress'] ?? null);
    }

    /** @return array{statusCode:int,errorKey:string,message:string}|null */
    public static function classifyTaggedError(mixed $error): ?array
    {
        return NestResourceRouter::classifyTaggedError($error);
    }

    /**
     * @param  array{
     *   setup?:callable():void,
     *   mount:callable(NestResourceRouter):(NestResourceRouter|void),
     *   production?:bool,
     *   clientAddress?:callable(Request):?string,
     *   beforeBodyParser?:callable(NestResourceRouter):void,
     *   lifecycle?:array{disabled?:bool,provider?:NestLifecycle},
     *   bonds?:list<string|array{category:string,name?:string,optional?:bool}>,
     *   providers?:list<array{provide:string,useValue?:mixed,useFactory?:callable}>,
     *   controllers?:list<array{prefix:string,routes:list<array{method:string,path:string,handler:callable(NestModule,Request):mixed}>}>
     * }  $options
     */
    public static function createServer(array $options, ?Bonds $bonds = null): self
    {
        $bonds ??= new Bonds;
        $lifecycleOpts = $options['lifecycle'] ?? [];
        $lifecycle = null;
        if (empty($lifecycleOpts['disabled'])) {
            $lifecycle = $lifecycleOpts['provider'] ?? new NestLifecycle;
            $bonds->bond('process-lifecycle', $lifecycle);
        }

        if (isset($options['setup'])) {
            ($options['setup'])();
        }

        $bodyParser = new BodyParser($bonds);
        $cookieParser = new CookieParser($bonds);
        $cors = new Cors($bonds);
        if (! $bodyParser->hasBodyParser() || ! $cookieParser->hasCookieParser() || ! $cors->hasCors()) {
            throw new RuntimeException('Wire the NestJS body parser, cookie parser, and CORS bonds before creating the server.');
        }

        $module = NestModule::forRoot([
            'lifecycle' => $lifecycle,
            'bonds' => $options['bonds'] ?? [],
            'providers' => $options['providers'] ?? [],
        ], $bonds);

        $root = self::createResourceRouter($options);
        $production = ! empty($options['production']);

        if (isset($options['beforeBodyParser'])) {
            ($options['beforeBodyParser'])($root);
        }

        if ($lifecycle !== null) {
            $root->get('/health/live', static function (Request $req, NestResourceResponse $res) use ($lifecycle): void {
                $report = $lifecycle->isLive();
                $res->setHeader('cache-control', 'no-store');
                $res->status($report['live'] ? 200 : 503)->json([
                    'status' => $report['live'] ? 'live' : 'not_live',
                    'uptimeMs' => $report['uptimeMs'],
                    'checks' => $report['checks'],
                ]);
            });
            $root->get('/health/ready', static function (Request $req, NestResourceResponse $res) use ($lifecycle): void {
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

        $root->get('/health', static function (Request $req, NestResourceResponse $res): void {
            $res->json([
                'status' => 'ok',
                'timestamp' => gmdate('Y-m-d\TH:i:s.v\Z'),
            ]);
        });

        $apiScope = self::createResourceRouter($options);
        $apiScope->use(static fn (Request $req, NestResourceResponse $res, callable $next) => $bodyParser->bodyParser($req, $res, $next));
        $apiRouter = self::createResourceRouter($options);
        $mounted = ($options['mount'])($apiRouter);
        $apiScope->route('/', $mounted instanceof NestResourceRouter ? $mounted : $apiRouter);
        $root->route('/api', $apiScope);

        foreach ($options['controllers'] ?? [] as $controller) {
            $ctrlRouter = self::createResourceRouter($options);
            foreach ($controller['routes'] as $route) {
                $handler = $route['handler'];
                $ctrlRouter->on($route['method'], $route['path'], static function (Request $req, NestResourceResponse $res) use ($handler, $module): void {
                    $result = $handler($module, $req);
                    if (! $res->sent) {
                        $res->json($result);
                    }
                });
            }
            $root->route($controller['prefix'], $ctrlRouter);
        }

        return new self($root, $bonds, $lifecycle, $module, $production);
    }

    public function get(string $token): mixed
    {
        return $this->module->get($token);
    }

    public function module(): NestModule
    {
        return $this->module;
    }

    public function listen(): self
    {
        if (! $this->serverHooksRan) {
            $this->serverHooksRan = true;
            $hooks = self::$serverCreatedHooks;
            self::$serverCreatedHooks = [];
            foreach ($hooks as $hook) {
                $hook($this);
            }
            $realtime = $this->bonds->get('realtime');
            if (is_object($realtime) && method_exists($realtime, 'attachHttpServer')) {
                $realtime->attachHttpServer($this);
            }
        }
        $this->lifecycle?->markReady();

        return $this;
    }

    public function handle(Request $request): Response
    {
        $response = new NestResourceResponse($request);
        $response->set([
            'X-Content-Type-Options' => 'nosniff',
            'X-Frame-Options' => 'DENY',
            'X-XSS-Protection' => '0',
            'Referrer-Policy' => 'strict-origin-when-cross-origin',
            'Content-Security-Policy' => "frame-ancestors 'none'",
        ]);
        if ($this->production) {
            $response->setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload');
        }

        if ($this->lifecycle !== null) {
            $path = NestResourceRouter::normalizePath($request->getPathInfo());
            if ($this->lifecycle->isDraining()) {
                $response->setHeader('connection', 'close');
            }
            if ($path !== '/health/live' && $path !== '/health/ready') {
                $release = $this->lifecycle->beginRequest();
                $response->once('finish', $release);
            }
        }

        $cors = new Cors($this->bonds);
        $cookies = new CookieParser($this->bonds);
        $globalChain = [
            self::bridgeCors($cors),
            static fn (Request $req, NestResourceResponse $res, callable $next) => $cookies->cookieParser($req, $res, $next),
        ];

        $handled = NestResourceRouter::runHandlers($globalChain, $request, $response, $this->bonds);
        if ($handled !== null) {
            return $handled;
        }

        $result = $this->root->dispatch($request, $response, $this->bonds);
        if ($result !== null) {
            return $result;
        }

        $response->status(404)->send('404 Not Found');

        return $response->toResponse(strtoupper($request->getMethod()) === 'HEAD');
    }

    public function lifecycle(): ?NestLifecycle
    {
        return $this->lifecycle;
    }

    public function keepAliveTimeout(): int
    {
        return self::KEEP_ALIVE_TIMEOUT_MS;
    }

    public function headersTimeout(): int
    {
        return self::HEADERS_TIMEOUT_MS;
    }

    private static function bridgeCors(Cors $cors): Closure
    {
        return static function (Request $req, NestResourceResponse $res, callable $next) use ($cors) {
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
}
