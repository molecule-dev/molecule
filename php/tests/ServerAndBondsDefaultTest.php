<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Illuminate\Database\SQLiteConnection;
use Illuminate\Http\Request;
use InvalidArgumentException;
use Molecule\Bonds;
use Molecule\Bonds\ExpressBillingRouter;
use Molecule\Bonds\ExpressDefaultBonds;
use Molecule\Bonds\ExpressHandlers;
use Molecule\Bonds\FastifyDefaultBonds;
use Molecule\Bonds\HonoDefaultBonds;
use Molecule\Bonds\NestDefaultBonds;
use Molecule\Contracts\EmailTransport;
use Molecule\Contracts\LogWriter;
use Molecule\Core\Config;
use Molecule\Core\DataStore;
use Molecule\Core\ErrorTracking;
use Molecule\Core\Jwt;
use Molecule\Core\Password;
use Molecule\Emails;
use Molecule\Middleware\BodyParser;
use Molecule\Middleware\CookieParser;
use Molecule\Middleware\Cors;
use Molecule\Middleware\ExpressBodyParser;
use Molecule\Middleware\ExpressCookies;
use Molecule\Middleware\ExpressCors;
use Molecule\Middleware\FastifyBodyParser;
use Molecule\Middleware\FastifyCookies;
use Molecule\Middleware\FastifyCors;
use Molecule\Middleware\HonoBodyParser;
use Molecule\Middleware\HonoCookies;
use Molecule\Middleware\HonoCors;
use Molecule\Middleware\InvalidFields;
use Molecule\Middleware\NestBodyParser;
use Molecule\Middleware\NestCookies;
use Molecule\Middleware\NestCors;
use Molecule\Providers\Bcrypt;
use Molecule\Providers\Scrypt;
use Molecule\Providers\SqliteStore;
use Molecule\Server\ExpressResponse;
use Molecule\Server\ExpressRouter;
use Molecule\Server\ExpressServer;
use Molecule\Server\FastifyLifecycle;
use Molecule\Server\FastifyResourceResponse;
use Molecule\Server\FastifyResourceRouter;
use Molecule\Server\FastifyServer;
use Molecule\Server\HonoResourceResponse;
use Molecule\Server\HonoResourceRouter;
use Molecule\Server\HonoServer;
use Molecule\Server\NestBondService;
use Molecule\Server\NestExceptionFilter;
use Molecule\Server\NestHttpException;
use Molecule\Server\NestLifecycle;
use Molecule\Server\NestModule;
use Molecule\Server\NestResourceResponse;
use Molecule\Server\NestResourceRouter;
use Molecule\Server\NestServer;
use PDO;
use PHPUnit\Framework\TestCase;
use RuntimeException;
use Symfony\Component\HttpFoundation\Request as SymfonyRequest;
use Symfony\Component\Process\Process;

final class ServerAndBondsDefaultTest extends TestCase
{
    /** @return array<string,mixed> */
    private static function publishedRef(): array
    {
        static $ref;

        return $ref ??= json_decode(
            (new Process(['node', __DIR__.'/published/server-bonds-published.mjs'], null, ['LOG_LEVEL' => 'silent', 'NODE_NO_WARNINGS' => '1']))->mustRun()->getOutput(),
            true,
            flags: JSON_THROW_ON_ERROR,
        );
    }

    /** @return array<string,mixed> */
    private static function workspaceRef(): array
    {
        if (! is_dir(__DIR__.'/../../packages/api')) {
            self::markTestSkipped('Requires monorepo workspace sources for unpublished Fastify/NestJS packages');
        }
        static $ref;

        return $ref ??= json_decode(
            (new Process(['node', __DIR__.'/published/fastify-nestjs-server-bonds.mjs'], null, ['LOG_LEVEL' => 'silent', 'NODE_NO_WARNINGS' => '1']))->mustRun()->getOutput(),
            true,
            flags: JSON_THROW_ON_ERROR,
        );
    }

    private static function silentBonds(): Bonds
    {
        $bonds = new Bonds;
        $bonds->bond('logger', new class implements LogWriter
        {
            public function trace(mixed ...$args): void {}

            public function debug(mixed ...$args): void {}

            public function info(mixed ...$args): void {}

            public function warn(mixed ...$args): void {}

            public function error(mixed ...$args): void {}
        });

        return $bonds;
    }

    /** @return array{pool:SQLiteConnection,store:SqliteStore} */
    private static function makeSqlite(): array
    {
        $pdo = new PDO('sqlite::memory:');
        $pdo->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION);
        $pdo->exec('CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, email TEXT, name TEXT, passwordHash TEXT, createdAt TEXT, updatedAt TEXT)');
        $pdo->exec('CREATE TABLE devices (id TEXT PRIMARY KEY, userId TEXT, name TEXT, expiresAt INTEGER, createdAt TEXT, updatedAt TEXT)');
        $conn = new SQLiteConnection($pdo, ':memory:', '', ['driver' => 'sqlite']);

        return ['pool' => $conn, 'store' => new SqliteStore($conn)];
    }

    /** @return array{tracker:object,captured:\Closure():list<array<string,mixed>>} */
    private static function makeErrorTracker(): array
    {
        $captured = [];
        $tracker = new class($captured)
        {
            /** @var list<array<string,mixed>> */
            private array $ref;

            /** @param list<array<string,mixed>> $ref */
            public function __construct(array &$ref)
            {
                $this->ref = &$ref;
            }

            /** @param array<string,mixed> $ctx */
            public function captureException(mixed $err, array $ctx = []): string
            {
                $this->ref[] = [
                    'source' => $ctx['tags']['source'] ?? null,
                    'method' => $ctx['request']['method'] ?? null,
                    'url' => $ctx['request']['url'] ?? null,
                ];

                return 'evt-1';
            }
        };

        return [
            'tracker' => $tracker,
            'captured' => static function () use (&$captured): array {
                return $captured;
            },
        ];
    }

    public function test_server_default_express(): void
    {
        $ref = self::publishedRef()['serverExpress'];

        $classified = array_map(
            static fn (mixed $err): ?array => ExpressServer::classifyTaggedError($err),
            [
                ['statusCode' => 503, 'errorKey' => 'config.notConfigured', 'message' => 'Stripe key missing'],
                ['statusCode' => 404, 'errorKey' => 'user.notFound'],
                ['statusCode' => 500, 'message' => 'AWS error without errorKey'],
                ['type' => 'entity.parse.failed'],
                ['type' => 'request.aborted'],
                ['type' => 'entity.too.large'],
                ['type' => 'encoding.unsupported'],
                ['type' => 'charset.unsupported'],
                new RuntimeException('plain'),
                'Unauthorized.',
            ],
        );
        self::assertSame($ref['classify'], $classified);

        foreach (['test' => false, 'production' => true] as $envKey => $isProd) {
            $res = new ExpressResponse;
            $called = false;
            ExpressServer::securityHeadersMiddleware(Request::create('/'), $res, static function () use (&$called): void {
                $called = true;
            }, $isProd);
            self::assertSame($ref['securityHeaders'][$envKey]['next'], $called);
            self::assertSame($ref['securityHeaders'][$envKey]['headers'], $res->allHeaders());
        }

        $bonds = self::silentBonds();
        $tracker = self::makeErrorTracker();
        (new ErrorTracking($bonds))->setProvider($tracker['tracker']);

        $errResults = [];
        $tagged503 = new class('Missing Stripe key') extends RuntimeException
        {
            public int $statusCode = 503;

            public string $errorKey = 'config.notConfigured';
        };
        foreach (['Unauthorized', 'Unauthorized.', $tagged503, ['type' => 'entity.too.large'], new RuntimeException('Sensitive DB failure')] as $err) {
            $res = new ExpressResponse;
            $sym = ExpressServer::errorMiddleware($err, Request::create('/api/secret', 'POST'), $res, $bonds);
            $content = (string) $sym->getContent();
            $decoded = str_starts_with((string) $sym->headers->get('content-type'), 'application/json')
                ? json_decode($content, true, flags: JSON_THROW_ON_ERROR)
                : $content;
            $errResults[] = ['status' => $sym->getStatusCode(), 'body' => $decoded];
        }
        self::assertSame($ref['errorMiddleware'], $errResults);

        ExpressServer::resetServerCreatedHooksForTests();
        $serverBonds = $bonds;
        $bootOrder = [];
        $hookCalled = false;
        ExpressServer::registerServerCreatedHook(static function () use (&$hookCalled, &$bootOrder): void {
            $hookCalled = true;
            $bootOrder[] = 'serverHook';
        });
        $create = ExpressServer::createServerFactory([
            'bonds' => $serverBonds,
            'production' => false,
            'runMigrations' => static function () use (&$bootOrder): void {
                $bootOrder[] = 'migrations';
            },
            'setupBonds' => static function () use ($serverBonds, &$bootOrder): void {
                $bootOrder[] = 'bonds';
                $bp = new ExpressBodyParser;
                $bodyReg = new BodyParser($serverBonds);
                $bodyReg->setBodyParser($bp);
                $bodyReg->setJsonParserFactory($bp->jsonParserFactory(...));
                $cp = new ExpressCookies;
                $cookieReg = new CookieParser($serverBonds);
                $cookieReg->setCookieParser($cp->cookieParserFactory(str_repeat('a', 32)));
                $cookieReg->setCookieParserFactory($cp->cookieParserFactory(...));
                $cors = new ExpressCors;
                $corsReg = new Cors($serverBonds);
                $corsReg->setCors($cors->corsFactory([
                    'origin' => ['https://app.example.test'],
                    'credentials' => true,
                    'exposedHeaders' => 'authorization, set-authorization',
                ]));
                $corsReg->setCorsFactory($cors->corsFactory(...));
            },
            'postBondsSetup' => static function () use (&$bootOrder): void {
                $bootOrder[] = 'postBonds';
            },
            'preBodyParser' => static function (ExpressRouter $app): void {
                $app->post('/webhooks/raw', static function (Request $req, ExpressResponse $res): void {
                    $res->json(['raw' => (string) $req->getContent()]);
                });
            },
            'preApiRouter' => static function (ExpressRouter $app): void {
                $app->get('/api/pre', static function (Request $req, ExpressResponse $res): void {
                    $res->json(['pre' => true]);
                });
            },
            'getRouter' => static function () use (&$bootOrder): array {
                $bootOrder[] = 'router';
                $r = new ExpressRouter;
                $r->post('/echo', static function (Request $req, ExpressResponse $res): void {
                    $res->status(201)->json([
                        'body' => $req->attributes->get('body'),
                        'rawBody' => $req->attributes->get('rawBody'),
                    ]);
                });
                $r->get('/unauth', static fn (Request $req, ExpressResponse $res, callable $next) => $next('Unauthorized.'));
                $r->get('/tagged', static fn (Request $req, ExpressResponse $res, callable $next) => $next(new class extends RuntimeException
                {
                    public int $statusCode = 503;

                    public string $errorKey = 'config.notConfigured';

                    public function __construct()
                    {
                        parent::__construct('Stripe key missing');
                    }
                }));
                $r->get('/boom', static fn (Request $req, ExpressResponse $res, callable $next) => $next(new RuntimeException('leaked db error')));

                return ['router' => $r];
            },
        ]);

        $server = $create(0);
        self::assertSame($ref['bootOrder'], $bootOrder);
        self::assertSame($ref['hookCalled'], $hookCalled);
        self::assertSame(65000, $server->keepAliveTimeout());
        self::assertSame(66000, $server->headersTimeout());

        $live = $ref['live'];
        $h = $server->handle(Request::create('/health', 'GET'));
        self::assertSame($live['health'], [
            'status' => $h->getStatusCode(),
            'bodyStatus' => json_decode((string) $h->getContent(), true, flags: JSON_THROW_ON_ERROR)['status'],
            'xFrame' => $h->headers->get('x-frame-options'),
            'xContentType' => $h->headers->get('x-content-type-options'),
        ]);

        $hl = $server->handle(Request::create('/health/live', 'GET'));
        self::assertSame($live['live']['status'], $hl->getStatusCode());
        self::assertSame($live['live']['bodyStatus'], json_decode((string) $hl->getContent(), true, flags: JSON_THROW_ON_ERROR)['status']);
        self::assertStringContainsString('no-store', (string) $hl->headers->get('cache-control'));

        $hrFirst = $server->handle(Request::create('/health/ready', 'GET'));
        self::assertSame($live['readyFirst'], [
            'status' => $hrFirst->getStatusCode(),
            'bodyStatus' => json_decode((string) $hrFirst->getContent(), true, flags: JSON_THROW_ON_ERROR)['status'],
        ]);

        $hr = $server->handle(Request::create('/health/ready', 'GET'));
        self::assertSame($live['ready'], [
            'status' => $hr->getStatusCode(),
            'bodyStatus' => json_decode((string) $hr->getContent(), true, flags: JSON_THROW_ON_ERROR)['status'],
        ]);

        $lifecycle = $server->lifecycle();
        self::assertNotNull($lifecycle);
        $rmCheck = $lifecycle->registerReadinessCheck(['name' => 'db', 'check' => static fn (): bool => false]);
        $unready = $server->handle(Request::create('/health/ready', 'GET'));
        self::assertSame($live['unready'], [
            'status' => $unready->getStatusCode(),
            'bodyStatus' => json_decode((string) $unready->getContent(), true, flags: JSON_THROW_ON_ERROR)['status'],
        ]);
        $rmCheck();

        $pre = $server->handle(Request::create('/api/pre', 'GET'));
        self::assertSame($live['preApi'], ['status' => $pre->getStatusCode(), 'body' => json_decode((string) $pre->getContent(), true, flags: JSON_THROW_ON_ERROR)]);

        $rawWh = $server->handle(Request::create('/webhooks/raw', 'POST', [], [], [], ['CONTENT_TYPE' => 'application/json'], '{"raw":"kept"}'));
        self::assertSame($live['rawWebhook'], ['status' => $rawWh->getStatusCode(), 'body' => json_decode((string) $rawWh->getContent(), true, flags: JSON_THROW_ON_ERROR)]);

        $echo = $server->handle(Request::create('/api/echo', 'POST', [], [], [], ['CONTENT_TYPE' => 'application/json'], '{"hello":"express"}'));
        self::assertSame($live['echo'], ['status' => $echo->getStatusCode(), 'body' => json_decode((string) $echo->getContent(), true, flags: JSON_THROW_ON_ERROR)]);

        $badJson = $server->handle(Request::create('/api/echo', 'POST', [], [], [], ['CONTENT_TYPE' => 'application/json'], '{"broken":'));
        $badBody = json_decode((string) $badJson->getContent(), true, flags: JSON_THROW_ON_ERROR);
        self::assertSame($live['badJson']['status'], $badJson->getStatusCode());
        self::assertSame($live['badJson']['body']['errorKey'], $badBody['errorKey']);
        self::assertIsString($badBody['error']);
        self::assertNotSame('', $badBody['error']);

        $preflightReq = Request::create('/api/echo', 'OPTIONS');
        $preflightReq->headers->set('origin', 'https://app.example.test');
        $preflightReq->headers->set('access-control-request-method', 'POST');
        $preflightReq->headers->set('access-control-request-headers', 'content-type');
        $preflight = $server->handle($preflightReq);
        self::assertSame($live['preflight'], [
            'status' => $preflight->getStatusCode(),
            'allowOrigin' => $preflight->headers->get('access-control-allow-origin'),
            'allowCreds' => $preflight->headers->get('access-control-allow-credentials'),
        ]);

        $unauth = $server->handle(Request::create('/api/unauth', 'GET'));
        self::assertSame($live['unauth'], ['status' => $unauth->getStatusCode(), 'text' => (string) $unauth->getContent()]);

        $tagged = $server->handle(Request::create('/api/tagged', 'GET'));
        self::assertSame($live['tagged'], [
            'status' => $tagged->getStatusCode(),
            'body' => json_decode((string) $tagged->getContent(), true, flags: JSON_THROW_ON_ERROR),
        ]);

        $boom = $server->handle(Request::create('/api/boom', 'GET'));
        self::assertSame($live['boom'], ['status' => $boom->getStatusCode(), 'body' => json_decode((string) $boom->getContent(), true, flags: JSON_THROW_ON_ERROR)]);
        self::assertSame($ref['captured'], ($tracker['captured'])());

        $lifecycle->startDraining('SIGTERM');
        $draining = $server->handle(Request::create('/health/ready', 'GET'));
        self::assertSame($live['draining'], [
            'status' => $draining->getStatusCode(),
            'bodyStatus' => json_decode((string) $draining->getContent(), true, flags: JSON_THROW_ON_ERROR)['status'],
        ]);
    }

    public function test_server_default_hono(): void
    {
        $ref = self::publishedRef()['serverHono'];

        try {
            HonoServer::createServer(['mount' => static function (): void {}], new Bonds);
            self::fail('Expected missing bonds error');
        } catch (RuntimeException $e) {
            self::assertSame($ref['missingBondsError'], $e->getMessage());
        }

        $bonds = self::silentBonds();
        $tracker = self::makeErrorTracker();
        (new ErrorTracking($bonds))->setProvider($tracker['tracker']);

        $tagged503 = new class('Stripe key missing') extends RuntimeException
        {
            public int $statusCode = 503;

            public string $errorKey = 'config.notConfigured';
        };

        $app = HonoServer::createServer([
            'production' => true,
            'setup' => static function () use ($bonds): void {
                $bp = new HonoBodyParser;
                $bodyReg = new BodyParser($bonds);
                $bodyReg->setBodyParser($bp);
                $bodyReg->setJsonParserFactory($bp->jsonParserFactory(...));
                $cp = new HonoCookies;
                $cookieReg = new CookieParser($bonds);
                $cookieReg->setCookieParser($cp->cookieParserFactory(str_repeat('a', 32)));
                $cookieReg->setCookieParserFactory($cp->cookieParserFactory(...));
                $cors = new HonoCors;
                $corsReg = new Cors($bonds);
                $corsReg->setCors($cors->corsFactory([
                    'origin' => ['https://app.example.test'],
                    'credentials' => true,
                    'exposedHeaders' => 'authorization, set-authorization',
                ]));
                $corsReg->setCorsFactory($cors->corsFactory(...));
            },
            'beforeBodyParser' => static function (HonoResourceRouter $root): void {
                $root->post('/webhooks/raw', static function (SymfonyRequest $req, HonoResourceResponse $res): void {
                    $res->json(['raw' => (string) $req->getContent()]);
                });
            },
            'mount' => static function (HonoResourceRouter $router) use ($tagged503): void {
                $router->get('/items/:id', static function (SymfonyRequest $req, HonoResourceResponse $res): void {
                    $params = $req->attributes->get('params', []);
                    $query = $req->attributes->get('query', []);
                    $res->json(['id' => $params['id'] ?? null, 'tag' => $query['tag'] ?? null]);
                });
                $router->post('/echo', static function (SymfonyRequest $req, HonoResourceResponse $res): void {
                    $res->status(201)->json([
                        'body' => $req->attributes->get('body'),
                        'rawBody' => $req->attributes->get('rawBody'),
                    ]);
                });
                $router->get('/empty', static function (SymfonyRequest $req, HonoResourceResponse $res): void {
                    $res->status(204)->end();
                });
                $router->get('/stream', static function (SymfonyRequest $req, HonoResourceResponse $res): void {
                    $res->setHeader('content-type', 'text/event-stream');
                    $res->write("data: first\n\n");
                    $res->write("data: second\n\n");
                    $res->end();
                });
                $router->get('/unauthorized', static fn (SymfonyRequest $req, HonoResourceResponse $res, callable $next) => $next('Unauthorized.'));
                $router->get('/tagged-503', static fn (SymfonyRequest $req, HonoResourceResponse $res, callable $next) => $next($tagged503));
                $router->get('/boom', static function (SymfonyRequest $req, HonoResourceResponse $res, callable $next): mixed {
                    $res->setHeader('authorization', 'Bearer secret');
                    $res->cookie('session', 'secret', ['httpOnly' => true]);

                    return $next(new RuntimeException('Sensitive failure'));
                });
                $router->get('/bad-status', static function (SymfonyRequest $req, HonoResourceResponse $res): void {
                    try {
                        $res->status(199);
                    } catch (InvalidArgumentException $e) {
                        $res->json(['error' => $e->getMessage()]);
                    }
                });
            },
        ], $bonds);

        $exp = $ref['res'];
        $h = $app->handle(SymfonyRequest::create('/health', 'GET'));
        self::assertSame($exp['health'], [
            'status' => $h->getStatusCode(),
            'bodyStatus' => json_decode((string) $h->getContent(), true, flags: JSON_THROW_ON_ERROR)['status'],
            'xFrame' => $h->headers->get('x-frame-options'),
            'hsts' => $h->headers->get('strict-transport-security'),
        ]);

        $item = $app->handle(SymfonyRequest::create('/api/items/abc?tag=one&tag=two', 'GET'));
        self::assertSame($exp['item'], ['status' => $item->getStatusCode(), 'body' => json_decode((string) $item->getContent(), true, flags: JSON_THROW_ON_ERROR)]);

        $head = $app->handle(SymfonyRequest::create('/api/items/abc?tag=one', 'HEAD'));
        self::assertSame($exp['head'], ['status' => $head->getStatusCode(), 'body' => (string) $head->getContent(), 'hasContentLength' => $head->headers->has('content-length')]);

        $echo = $app->handle(SymfonyRequest::create('/api/echo', 'POST', [], [], [], ['CONTENT_TYPE' => 'application/json'], '{"hello":"hono"}'));
        self::assertSame($exp['echo'], ['status' => $echo->getStatusCode(), 'body' => json_decode((string) $echo->getContent(), true, flags: JSON_THROW_ON_ERROR)]);

        $raw = $app->handle(SymfonyRequest::create('/webhooks/raw', 'POST', [], [], [], ['CONTENT_TYPE' => 'application/json'], '{"raw":"preserved"}'));
        self::assertSame($exp['raw'], ['status' => $raw->getStatusCode(), 'body' => json_decode((string) $raw->getContent(), true, flags: JSON_THROW_ON_ERROR)]);

        $empty = $app->handle(SymfonyRequest::create('/api/empty', 'GET'));
        self::assertSame($exp['empty'], ['status' => $empty->getStatusCode(), 'text' => (string) $empty->getContent(), 'contentType' => $empty->headers->get('content-type')]);

        $stream = $app->handle(SymfonyRequest::create('/api/stream', 'GET'));
        self::assertSame($exp['stream'], ['status' => $stream->getStatusCode(), 'contentType' => $stream->headers->get('content-type'), 'text' => (string) $stream->getContent()]);

        $preflightReq = SymfonyRequest::create('/api/echo', 'OPTIONS');
        $preflightReq->headers->set('origin', 'https://app.example.test');
        $preflightReq->headers->set('access-control-request-method', 'POST');
        $preflightReq->headers->set('access-control-request-headers', 'authorization,content-type');
        $preflight = $app->handle($preflightReq);
        self::assertSame($exp['preflight'], [
            'status' => $preflight->getStatusCode(),
            'allowOrigin' => $preflight->headers->get('access-control-allow-origin'),
            'allowCreds' => $preflight->headers->get('access-control-allow-credentials'),
        ]);

        $deniedReq = SymfonyRequest::create('/api/echo', 'OPTIONS');
        $deniedReq->headers->set('origin', 'https://evil.test');
        $deniedReq->headers->set('access-control-request-method', 'POST');
        $denied = $app->handle($deniedReq);
        self::assertSame($exp['denied'], ['allowOrigin' => $denied->headers->get('access-control-allow-origin')]);

        $unauth = $app->handle(SymfonyRequest::create('/api/unauthorized', 'GET'));
        self::assertSame($exp['unauth'], ['status' => $unauth->getStatusCode(), 'text' => (string) $unauth->getContent()]);

        $tagged = $app->handle(SymfonyRequest::create('/api/tagged-503', 'GET'));
        self::assertSame($exp['tagged'], ['status' => $tagged->getStatusCode(), 'body' => json_decode((string) $tagged->getContent(), true, flags: JSON_THROW_ON_ERROR)]);

        $boom = $app->handle(SymfonyRequest::create('/api/boom', 'GET'));
        self::assertSame($exp['boom'], [
            'status' => $boom->getStatusCode(),
            'text' => (string) $boom->getContent(),
            'authHeader' => $boom->headers->get('authorization'),
            'setCookie' => $boom->headers->all('set-cookie'),
        ]);

        $notFound = $app->handle(SymfonyRequest::create('/nope', 'GET'));
        self::assertSame($exp['notFound'], [
            'status' => $notFound->getStatusCode(),
            'text' => (string) $notFound->getContent(),
            'xFrame' => $notFound->headers->get('x-frame-options'),
        ]);

        $badStatus = $app->handle(SymfonyRequest::create('/api/bad-status', 'GET'));
        self::assertSame($exp['badStatus'], json_decode((string) $badStatus->getContent(), true, flags: JSON_THROW_ON_ERROR));
        self::assertSame($exp['captured'], ($tracker['captured'])());
    }

    public function test_server_default_fastify(): void
    {
        $ref = self::workspaceRef()['serverFastify'];

        // Error classification parity
        $classifyInputs = [
            ['statusCode' => 404, 'errorKey' => 'user.notFound', 'message' => 'Missing'],
            ['statusCode' => 503, 'errorKey' => 'config.notConfigured'],
            ['statusCode' => 500, 'message' => 'AWS error without errorKey'],
            ['statusCode' => 400, 'errorKey' => ''],
            ['statusCode' => 200, 'errorKey' => 'not.error'],
            ['code' => 'FST_ERR_CTP_INVALID_JSON_BODY'],
            ['code' => 'FST_ERR_CTP_BODY_TOO_LARGE'],
            ['code' => 'FST_ERR_CTP_INVALID_MEDIA_TYPE'],
            ['type' => 'entity.parse.failed'],
            ['type' => 'entity.too.large'],
            ['type' => 'encoding.unsupported'],
            new RuntimeException('plain'),
        ];
        self::assertSame($ref['error']['classified'], array_map(FastifyServer::classifyTaggedError(...), $classifyInputs));

        // Sanitized error & error tracking parity
        $bonds = self::silentBonds();
        $tracker = self::makeErrorTracker();
        (new ErrorTracking($bonds))->setProvider($tracker['tracker']);
        $tagged503 = new class('Stripe key missing') extends RuntimeException
        {
            public int $statusCode = 503;

            public string $errorKey = 'config.notConfigured';
        };
        $sanitized = [];
        foreach (['Unauthorized.', $tagged503, new RuntimeException('Sensitive DB query failed')] as $err) {
            $req = SymfonyRequest::create('/api/test', 'GET');
            $req->attributes->set('secret', str_repeat('a', 32));
            $res = new FastifyResourceResponse($req);
            $res->setHeader('authorization', 'Bearer leak');
            $res->cookie('session', 'leak', ['httpOnly' => true]);
            FastifyResourceRouter::sendSanitizedError($err, $req, $res, $bonds);
            $sanitized[] = [
                'status' => $res->statusCode,
                'contentType' => $res->getHeader('content-type'),
                'authorization' => $res->getHeader('authorization'),
                'setCookie' => $res->getHeader('set-cookie'),
                'sent' => $res->sent,
            ];
        }
        self::assertSame($ref['error']['sanitized'], $sanitized);
        self::assertSame($ref['error']['captured'], ($tracker['captured'])());

        try {
            (new FastifyResourceResponse(SymfonyRequest::create('/')))->status(199);
            self::fail('Expected invalid status exception');
        } catch (InvalidArgumentException $e) {
            self::assertSame($ref['error']['badStatusMsg'], $e->getMessage());
        }

        // Lifecycle parity
        $lc = new FastifyLifecycle;
        $initReady = $lc->isReady();
        $initLive = $lc->isLive();
        $lc->markReady();
        $afterMark = $lc->isReady();
        $rmCheck = $lc->registerReadinessCheck(['name' => 'db', 'check' => static fn (): bool => false]);
        $failedReady = $lc->isReady();
        $rmCheck();
        $release = $lc->beginRequest();
        $inFlight1 = $lc->inFlightRequests();
        $release();
        $release();
        $inFlight0 = $lc->inFlightRequests();
        $order = [];
        $lc->registerDrainHook(['name' => 'd2', 'order' => 20, 'run' => static function () use (&$order): void {
            $order[] = 'd2';
        }]);
        $lc->registerDrainHook(['name' => 'd1', 'order' => 10, 'run' => static function () use (&$order): void {
            $order[] = 'd1';
        }]);
        $lc->registerShutdownHook(['name' => 's2', 'order' => 20, 'run' => static function () use (&$order): void {
            $order[] = 's2';
        }]);
        $lc->registerShutdownHook(['name' => 's1', 'order' => 10, 'run' => static function () use (&$order): void {
            $order[] = 's1';
        }]);
        $lc->startDraining('SIGTERM');
        $drainingReady = $lc->isReady();
        $drainingLive = $lc->isLive();
        $drainReports = $lc->runDrainHooks('SIGTERM');
        $shutdownReport = $lc->runShutdownHooks('SIGTERM');
        $stoppedLive = $lc->isLive();
        self::assertSame($ref['lifecycle'], [
            'initState' => $initReady['state'],
            'initReady' => $initReady['ready'],
            'initLive' => $initLive['live'],
            'afterMarkReady' => $afterMark['ready'],
            'failedReady' => $failedReady['ready'],
            'inFlight' => [$inFlight1, $inFlight0],
            'drainingReady' => ['ready' => $drainingReady['ready'], 'state' => $drainingReady['state'], 'draining' => $drainingReady['draining']],
            'drainingLive' => $drainingLive['live'],
            'drainCount' => count($drainReports),
            'shutdownState' => $shutdownReport['state'],
            'shutdownReason' => $shutdownReport['reason'] ?? null,
            'stoppedLive' => $stoppedLive['live'],
            'order' => $order,
        ]);

        // Full FastifyServer integration: missing bonds fail-fast, beforeBodyParser, sub-router, signed cookies, streaming, hooks
        try {
            FastifyServer::createServer(['mount' => static function (): void {}], new Bonds);
            self::fail('Expected missing bonds error');
        } catch (RuntimeException $e) {
            self::assertSame('Wire the Fastify body parser, cookie parser, and CORS bonds before creating the server.', $e->getMessage());
        }

        FastifyServer::resetServerCreatedHooksForTests();
        $srvBonds = self::silentBonds();
        $hookAttached = false;
        FastifyServer::registerServerCreatedHook(static function () use (&$hookAttached): void {
            $hookAttached = true;
        });
        $server = FastifyServer::createServer([
            'production' => true,
            'setup' => static function () use ($srvBonds): void {
                $bp = new FastifyBodyParser;
                $b = new BodyParser($srvBonds);
                $b->setBodyParser($bp);
                $b->setJsonParserFactory($bp->jsonParserFactory(...));
                $b->setUploadParserFactory($bp->uploadParserFactory(...));
                $cp = new FastifyCookies;
                $c = new CookieParser($srvBonds);
                $c->setCookieParser($cp->cookieParserFactory(str_repeat('a', 32)));
                $c->setCookieParserFactory($cp->cookieParserFactory(...));
                $cors = new FastifyCors;
                $cr = new Cors($srvBonds);
                $cr->setCors($cors->corsFactory(['origin' => ['https://app.example.test'], 'credentials' => true]));
                $cr->setCorsFactory($cors->corsFactory(...));
            },
            'beforeBodyParser' => static function (FastifyResourceRouter $root): void {
                $root->post('/webhooks/raw', static function (SymfonyRequest $req, FastifyResourceResponse $res): void {
                    $res->json(['raw' => (string) $req->getContent()]);
                });
            },
            'mount' => static function (FastifyResourceRouter $router): void {
                $router->use(static function (SymfonyRequest $req, FastifyResourceResponse $res, callable $next): mixed {
                    $res->locals['step'] = 'mw1';

                    return $next();
                });
                $sub = FastifyServer::createResourceRouter();
                $sub->get('/:id', static function (SymfonyRequest $req, FastifyResourceResponse $res): void {
                    $params = $req->attributes->get('params', []);
                    $query = $req->attributes->get('query', []);
                    $res->status(200)->json(['id' => $params['id'] ?? null, 'tag' => $query['tag'] ?? null, 'step' => $res->locals['step'] ?? null]);
                });
                $router->route('/items', $sub);
                $router->get('/signed', static function (SymfonyRequest $req, FastifyResourceResponse $res): void {
                    $res->cookie('fastify-proof', 'molecule', ['signed' => true, 'httpOnly' => true, 'sameSite' => 'lax']);
                    $res->status(204)->end();
                });
                $router->get('/read-signed', static function (SymfonyRequest $req, FastifyResourceResponse $res): void {
                    $res->json($req->attributes->get('signedCookies', []));
                });
            },
        ], $srvBonds);

        // Before listen -> /health/ready is 503
        self::assertSame(503, $server->handle(SymfonyRequest::create('/health/ready', 'GET'))->getStatusCode());
        $server->listen();
        self::assertTrue($hookAttached);
        self::assertSame(200, $server->handle(SymfonyRequest::create('/health/ready', 'GET'))->getStatusCode());
        self::assertSame(200, $server->handle(SymfonyRequest::create('/health', 'GET'))->getStatusCode());

        $chainRes = $server->handle(SymfonyRequest::create('/api/items/abc?tag=one&tag=two', 'GET'));
        self::assertSame($ref['chain'][0], [
            'status' => $chainRes->getStatusCode(),
            'body' => json_decode((string) $chainRes->getContent(), true, flags: JSON_THROW_ON_ERROR),
        ]);

        $rawRes = $server->handle(SymfonyRequest::create('/webhooks/raw', 'POST', [], [], [], ['CONTENT_TYPE' => 'application/json'], '{"raw":"ok"}'));
        self::assertSame(['raw' => '{"raw":"ok"}'], json_decode((string) $rawRes->getContent(), true, flags: JSON_THROW_ON_ERROR));

        $signedRes = $server->handle(SymfonyRequest::create('/api/signed', 'GET'));
        self::assertSame(204, $signedRes->getStatusCode());
        $setCookie = $signedRes->headers->all('set-cookie')[0] ?? '';
        $cookiePair = explode(';', (string) $setCookie)[0];
        $readReq = SymfonyRequest::create('/api/read-signed', 'GET');
        $readReq->headers->set('cookie', $cookiePair);
        self::assertSame(['fastify-proof' => 'molecule'], json_decode((string) $server->handle($readReq)->getContent(), true, flags: JSON_THROW_ON_ERROR));
    }

    public function test_server_default_nestjs(): void
    {
        $ref = self::workspaceRef()['serverNestjs'];

        $classifyInputs = [
            ['statusCode' => 404, 'errorKey' => 'user.notFound', 'message' => 'Missing'],
            ['statusCode' => 503, 'errorKey' => 'config.notConfigured'],
            ['statusCode' => 500, 'message' => 'AWS error without errorKey'],
            ['statusCode' => 400, 'errorKey' => ''],
            ['statusCode' => 200, 'errorKey' => 'not.error'],
            ['code' => 'FST_ERR_CTP_INVALID_JSON_BODY'],
            ['code' => 'FST_ERR_CTP_BODY_TOO_LARGE'],
            ['code' => 'FST_ERR_CTP_INVALID_MEDIA_TYPE'],
            ['type' => 'entity.parse.failed'],
            ['type' => 'entity.too.large'],
            ['type' => 'encoding.unsupported'],
            new RuntimeException('plain'),
        ];
        self::assertSame($ref['error']['classified'], array_map(NestServer::classifyTaggedError(...), $classifyInputs));

        $bonds = self::silentBonds();
        $tracker = self::makeErrorTracker();
        (new ErrorTracking($bonds))->setProvider($tracker['tracker']);
        $tagged503 = new class('Stripe key missing') extends RuntimeException
        {
            public int $statusCode = 503;

            public string $errorKey = 'config.notConfigured';
        };
        $sanitized = [];
        foreach (['Unauthorized.', $tagged503, new RuntimeException('Sensitive DB query failed')] as $err) {
            $req = SymfonyRequest::create('/api/test', 'GET');
            $req->attributes->set('secret', str_repeat('a', 32));
            $res = new NestResourceResponse($req);
            $res->setHeader('authorization', 'Bearer leak');
            $res->cookie('session', 'leak', ['httpOnly' => true]);
            NestResourceRouter::sendSanitizedError($err, $req, $res, $bonds);
            $sanitized[] = [
                'status' => $res->statusCode,
                'contentType' => $res->getHeader('content-type'),
                'authorization' => $res->getHeader('authorization'),
                'setCookie' => $res->getHeader('set-cookie'),
                'sent' => $res->sent,
            ];
        }
        self::assertSame($ref['error']['sanitized'], $sanitized);
        self::assertSame($ref['error']['captured'], ($tracker['captured'])());

        try {
            (new NestResourceResponse(SymfonyRequest::create('/')))->status(199);
            self::fail('Expected invalid status exception');
        } catch (InvalidArgumentException $e) {
            self::assertSame($ref['error']['badStatusMsg'], $e->getMessage());
        }

        // Lifecycle parity
        $lc = new NestLifecycle;
        $initReady = $lc->isReady();
        $initLive = $lc->isLive();
        $lc->markReady();
        $afterMark = $lc->isReady();
        $rmCheck = $lc->registerReadinessCheck(['name' => 'db', 'check' => static fn (): bool => false]);
        $failedReady = $lc->isReady();
        $rmCheck();
        $release = $lc->beginRequest();
        $inFlight1 = $lc->inFlightRequests();
        $release();
        $release();
        $inFlight0 = $lc->inFlightRequests();
        $order = [];
        $lc->registerDrainHook(['name' => 'd2', 'order' => 20, 'run' => static function () use (&$order): void {
            $order[] = 'd2';
        }]);
        $lc->registerDrainHook(['name' => 'd1', 'order' => 10, 'run' => static function () use (&$order): void {
            $order[] = 'd1';
        }]);
        $lc->registerShutdownHook(['name' => 's2', 'order' => 20, 'run' => static function () use (&$order): void {
            $order[] = 's2';
        }]);
        $lc->registerShutdownHook(['name' => 's1', 'order' => 10, 'run' => static function () use (&$order): void {
            $order[] = 's1';
        }]);
        $lc->startDraining('SIGTERM');
        $drainingReady = $lc->isReady();
        $drainingLive = $lc->isLive();
        $drainReports = $lc->runDrainHooks('SIGTERM');
        $shutdownReport = $lc->runShutdownHooks('SIGTERM');
        $stoppedLive = $lc->isLive();
        self::assertSame($ref['lifecycle'], [
            'initState' => $initReady['state'],
            'initReady' => $initReady['ready'],
            'initLive' => $initLive['live'],
            'afterMarkReady' => $afterMark['ready'],
            'failedReady' => $failedReady['ready'],
            'inFlight' => [$inFlight1, $inFlight0],
            'drainingReady' => ['ready' => $drainingReady['ready'], 'state' => $drainingReady['state'], 'draining' => $drainingReady['draining']],
            'drainingLive' => $drainingLive['live'],
            'drainCount' => count($drainReports),
            'shutdownState' => $shutdownReport['state'],
            'shutdownReason' => $shutdownReport['reason'] ?? null,
            'stoppedLive' => $stoppedLive['live'],
            'order' => $order,
        ]);

        // MoleculeModule & DI tokens parity
        $diBonds = self::silentBonds();
        $diBonds->bond('greeting', ['label' => 'hello-di']);
        $diBonds->bond('payments', 'stripe', ['mode' => 'live']);
        $mod = NestModule::forRoot([
            'bonds' => ['greeting', ['category' => 'payments', 'name' => 'stripe'], ['category' => 'missing', 'optional' => true]],
        ], $diBonds);
        $feat = NestModule::forFeature(['greeting'], $diBonds);
        /** @var NestBondService $svc */
        $svc = $mod->get(NestBondService::class);
        self::assertSame($ref['module']['tokenSingleton'], NestModule::moleculeBondToken('greeting'));
        self::assertSame($ref['module']['tokenNamed'], NestModule::moleculeBondToken('payments', 'stripe'));
        self::assertSame($ref['module']['resolved']['molecule:bond:greeting'], $mod->get(NestModule::moleculeBondToken('greeting')));
        self::assertSame($ref['module']['resolved']['molecule:bond:payments:stripe'], $mod->get(NestModule::moleculeBondToken('payments', 'stripe')));
        self::assertNull($mod->get(NestModule::moleculeBondToken('missing')));
        self::assertSame($ref['module']['featureExports'], $feat['exports']);
        self::assertSame($ref['module']['serviceChecks'], [
            'isBonded' => $svc->isBonded('greeting'),
            'getNamed' => $svc->get('payments', 'stripe'),
        ]);

        // ExceptionFilter parity
        $filter = new NestExceptionFilter;
        $filterResults = [];
        foreach ([
            new NestHttpException('Bad input', 400),
            new NestHttpException(['statusCode' => 503, 'errorKey' => 'config.notConfigured', 'message' => 'Missing key'], 503),
            new NestHttpException('Internal leak', 500),
        ] as $exc) {
            $req = SymfonyRequest::create('/nest/test', 'GET');
            $res = new NestResourceResponse($req);
            $out = $filter->catch($exc, $req, $res, $diBonds);
            $filterResults[] = ['status' => $out->getStatusCode(), 'body' => json_decode((string) $out->getContent(), true, flags: JSON_THROW_ON_ERROR)];
        }
        self::assertSame($ref['exceptionFilter'], $filterResults);

        // Full NestServer with native controller DI + missing bonds guard
        try {
            NestServer::createServer(['mount' => static function (): void {}], new Bonds);
            self::fail('Expected missing bonds error');
        } catch (RuntimeException $e) {
            self::assertSame('Wire the NestJS body parser, cookie parser, and CORS bonds before creating the server.', $e->getMessage());
        }

        $srvBonds = self::silentBonds();
        $server = NestServer::createServer([
            'production' => true,
            'bonds' => ['greeting'],
            'controllers' => [[
                'prefix' => '/nest-native',
                'routes' => [
                    [
                        'method' => 'GET',
                        'path' => '/hello',
                        'handler' => static function (NestModule $m): array {
                            /** @var NestBondService $bs */
                            $bs = $m->get(NestBondService::class);
                            /** @var array{label:string} $g */
                            $g = $m->get(NestModule::moleculeBondToken('greeting'));

                            return ['di' => $g['label'], 'bonded' => $bs->isBonded('greeting')];
                        },
                    ],
                    [
                        'method' => 'GET',
                        'path' => '/boom',
                        'handler' => static function (): never {
                            throw new NestHttpException('DB credentials leaked', 500);
                        },
                    ],
                ],
            ]],
            'setup' => static function () use ($srvBonds): void {
                $srvBonds->bond('greeting', ['label' => 'hello-from-molecule-di']);
                $bp = new NestBodyParser;
                $b = new BodyParser($srvBonds);
                $b->setBodyParser($bp);
                $b->setJsonParserFactory($bp->jsonParserFactory(...));
                $b->setUploadParserFactory($bp->uploadParserFactory(...));
                $cp = new NestCookies;
                $c = new CookieParser($srvBonds);
                $c->setCookieParser($cp->cookieParserFactory(str_repeat('a', 32)));
                $c->setCookieParserFactory($cp->cookieParserFactory(...));
                $cors = new NestCors;
                $cr = new Cors($srvBonds);
                $cr->setCors($cors->corsFactory(['origin' => ['https://app.example.test'], 'credentials' => true]));
                $cr->setCorsFactory($cors->corsFactory(...));
            },
            'mount' => static function (NestResourceRouter $router): void {
                $router->post('/echo', static function (SymfonyRequest $req, NestResourceResponse $res): void {
                    $res->status(201)->json(['body' => $req->attributes->get('body')]);
                });
            },
        ], $srvBonds);
        $server->listen();
        $nativeOk = $server->handle(SymfonyRequest::create('/nest-native/hello', 'GET'));
        self::assertSame(200, $nativeOk->getStatusCode());
        self::assertSame(['di' => 'hello-from-molecule-di', 'bonded' => true], json_decode((string) $nativeOk->getContent(), true, flags: JSON_THROW_ON_ERROR));
        $nativeBoom = $server->handle(SymfonyRequest::create('/nest-native/boom', 'GET'));
        self::assertSame(500, $nativeBoom->getStatusCode());
        self::assertSame('{"error":"Internal Server Error"}', (string) $nativeBoom->getContent());
    }

    public function test_bonds_default_express(): void
    {
        $ref = self::publishedRef()['bondsExpress'];
        $h = $ref['handlers'];

        $emptyRes = new ExpressResponse;
        $authedRes = new ExpressResponse;
        $authedRes->locals['session'] = ['userId' => 'u-9'];
        self::assertSame($h['getUserIdNone'], ExpressHandlers::getUserId($emptyRes));
        self::assertSame($h['getUserIdSome'], ExpressHandlers::getUserId($authedRes));

        $rUnauth = new ExpressResponse;
        $retUnauth = ExpressHandlers::requireUser($rUnauth);
        self::assertSame($h['requireUserNone']['ret'], $retUnauth);
        self::assertSame($h['requireUserNone']['out']['status'], $rUnauth->statusCode);
        self::assertSame($h['requireUserNone']['out']['body'], json_decode((string) $rUnauth->toSymfonyResponse()->getContent(), true, flags: JSON_THROW_ON_ERROR));

        $rAuth = new ExpressResponse;
        $rAuth->locals['session'] = ['userId' => 'u-9'];
        self::assertSame($h['requireUserSome']['ret'], ExpressHandlers::requireUser($rAuth));

        $reqStr = Request::create('/');
        $reqStr->attributes->set('params', ['id' => 'abc']);
        $reqArr = Request::create('/');
        $reqArr->attributes->set('params', ['id' => ['first', 'second']]);
        self::assertSame($h['paramIdString'], ExpressHandlers::getParamId($reqStr));
        self::assertSame($h['paramIdArray'], ExpressHandlers::getParamId($reqArr));

        $rVal = new ExpressResponse;
        ExpressHandlers::validationError($rVal, [['path' => ['email'], 'message' => 'Invalid']]);
        self::assertSame($h['validationError']['status'], $rVal->statusCode);
        self::assertSame($h['validationError']['body'], json_decode((string) $rVal->toSymfonyResponse()->getContent(), true, flags: JSON_THROW_ON_ERROR));

        $rInt = new ExpressResponse;
        ExpressHandlers::internalError($rInt, new RuntimeException('db down'));
        self::assertSame($h['internalError']['status'], $rInt->statusCode);
        self::assertSame($h['internalError']['body'], json_decode((string) $rInt->toSymfonyResponse()->getContent(), true, flags: JSON_THROW_ON_ERROR));

        $mw = ExpressHandlers::requireAuth();
        $deniedRes = new ExpressResponse;
        $deniedNext = false;
        $mw(Request::create('/'), $deniedRes, static function () use (&$deniedNext): void {
            $deniedNext = true;
        });
        self::assertSame($h['requireAuth']['denied']['next'], $deniedNext);
        self::assertSame($h['requireAuth']['denied']['out']['status'], $deniedRes->statusCode);

        $allowedRes = new ExpressResponse;
        $allowedRes->locals['session'] = ['userId' => 'u-9'];
        $allowedNext = false;
        $mw(Request::create('/'), $allowedRes, static function () use (&$allowedNext): void {
            $allowedNext = true;
        });
        self::assertSame($h['requireAuth']['allowed']['next'], $allowedNext);

        // Ownership checks against fake DataStore
        $store = new class implements DataStore
        {
            /** @var array<int|string,array<string,mixed>> */
            private array $rows = [
                '1' => ['id' => '1', 'owner_id' => 'u-9', 'user_id' => 'u-9', 'title' => 'Mine'],
                '2' => ['id' => '2', 'owner_id' => 'u-other', 'user_id' => 'u-other', 'title' => 'Theirs'],
            ];

            public function findById(string $table, string|int $id): ?array
            {
                return $this->rows[(string) $id] ?? null;
            }

            public function findOne(string $table, array $where): ?array
            {
                return null;
            }

            public function findMany(string $table, array $options = []): array
            {
                return [];
            }

            public function count(string $table, array $where = []): int
            {
                return 0;
            }

            public function create(string $table, array $data): array
            {
                return ['data' => null, 'affected' => 0];
            }

            public function updateById(string $table, string|int $id, array $data): array
            {
                return ['data' => null, 'affected' => 0];
            }

            public function updateMany(string $table, array $where, array $data): array
            {
                return ['data' => null, 'affected' => 0];
            }

            public function deleteById(string $table, string|int $id): array
            {
                return ['data' => null, 'affected' => 0];
            }

            public function deleteMany(string $table, array $where): array
            {
                return ['data' => null, 'affected' => 0];
            }
        };
        self::assertSame($h['ownership'], [
            'ownerOk' => ExpressHandlers::requireOwnership($store, 'items', '1', 'u-9'),
            'nonOwner' => ExpressHandlers::requireOwnership($store, 'items', '2', 'u-9'),
            'missing' => ExpressHandlers::requireOwnership($store, 'items', '999', 'u-9'),
            'userOwnerOk' => ExpressHandlers::requireUserOwnership($store, 'notes', '1', 'u-9'),
            'userNonOwner' => ExpressHandlers::requireUserOwnership($store, 'notes', '2', 'u-9'),
        ]);

        // Param schemas
        $idOk = true;
        $idEmpty = false;
        $uuidOk = true;
        $uuidBad = false;
        ExpressHandlers::idParamSchema(['id' => 'abc']);
        try {
            ExpressHandlers::idParamSchema(['id' => '']);
            $idEmpty = true;
        } catch (InvalidFields) {
        }
        ExpressHandlers::uuidParamSchema(['id' => '123e4567-e89b-42d3-a456-426614174000']);
        try {
            ExpressHandlers::uuidParamSchema(['id' => 'not-a-uuid']);
            $uuidBad = true;
        } catch (InvalidFields) {
        }
        self::assertSame($h['schemas'], compact('idOk', 'idEmpty', 'uuidOk', 'uuidBad'));

        // Dev fallback + setup* wirings
        $bonds = self::silentBonds();
        $dummyMailgun = new class implements EmailTransport
        {
            public function sendMail(array $message): array
            {
                return ['accepted' => [], 'rejected' => [], 'messageId' => 'mg'];
            }
        };
        ExpressDefaultBonds::setupEmailsMailgun($bonds, $dummyMailgun, ['NODE_ENV' => 'test']);
        $mailRes = (new Emails($bonds))->sendMail(['from' => 'a@test.com', 'to' => 'b@test.com', 'subject' => 'hi', 'text' => 'body']);
        self::assertSame($ref['devEmailCaptured'], is_array($mailRes['accepted'] ?? null) && ($mailRes['accepted'][0] ?? null) === 'b@test.com');

        ExpressDefaultBonds::setupConfigEnv($bonds, ['APP_ORIGIN' => 'https://app.test']);
        ExpressDefaultBonds::setupJwtJsonwebtoken($bonds);
        ExpressDefaultBonds::setupPasswordBcrypt($bonds);
        ExpressDefaultBonds::setupSecretsEnv($bonds);
        ExpressDefaultBonds::setupTwoFactorOtplib($bonds);
        ExpressDefaultBonds::setupMiddlewareBodyParserExpress($bonds);
        ExpressDefaultBonds::setupMiddlewareCookieParserExpress($bonds);
        ExpressDefaultBonds::setupMiddlewareCorsExpress($bonds);
        ExpressDefaultBonds::setupApiAnalyticsDefault($bonds);
        ExpressDefaultBonds::setupRateLimitMemory($bonds);
        self::assertTrue((new BodyParser($bonds))->hasBodyParser());
        self::assertTrue((new CookieParser($bonds))->hasCookieParser());
        self::assertTrue((new Cors($bonds))->hasCors());
        self::assertSame('gpt-4o-mini', ExpressDefaultBonds::nonProdDefaultModel('OPENAI_TEXT_MODEL', 'gpt-4o-mini', ['NODE_ENV' => 'test']));
        self::assertNull(ExpressDefaultBonds::nonProdDefaultModel('OPENAI_TEXT_MODEL', 'gpt-4o-mini', ['NODE_ENV' => 'production']));

        // Billing router parity
        $tiers = [
            ['key' => 'free', 'name' => 'Free', 'prices' => []],
            [
                'key' => 'pro',
                'name' => 'Pro',
                'prices' => [
                    ['stripePriceId' => 'price_pro_mo', 'period' => 'month', 'price' => '$10'],
                    ['stripePriceId' => 'price_pro_yr', 'period' => 'year', 'price' => '$100'],
                ],
            ],
        ];
        $planKeys = ['free' => 'free', 'proMonthly' => 'pro_monthly', 'proYearly' => 'pro_yearly'];
        $billing = ExpressBillingRouter::createBillingRouter([
            'getPricingTiers' => static fn (): array => $tiers,
            'planKeys' => $planKeys,
        ], $bonds);
        $b = $ref['billing'];

        $callBilling = static function (string $method, string $path, ?array $body = null, ?string $userId = null) use ($billing, $bonds): array {
            $req = Request::create($path, $method, [], [], [], ['CONTENT_TYPE' => 'application/json'], $body !== null ? json_encode($body, JSON_THROW_ON_ERROR) : '');
            if ($body !== null) {
                $req->attributes->set('body', $body);
            }
            $res = new ExpressResponse;
            if ($userId !== null) {
                $res->locals['session'] = ['userId' => $userId];
            }
            $out = $billing->dispatch($req, $res, static fn (mixed $e, Request $rq, ExpressResponse $rs) => ExpressServer::errorMiddleware($e, $rq, $rs, $bonds));
            self::assertNotNull($out);

            return ['status' => $out->getStatusCode(), 'body' => json_decode((string) $out->getContent(), true, flags: JSON_THROW_ON_ERROR)];
        };

        self::assertSame($b['tiers'], $callBilling('GET', '/tiers'));
        self::assertSame($b['checkoutUnauth'], $callBilling('POST', '/checkout', ['priceId' => 'price_pro_mo']));
        self::assertSame($b['checkoutUnknown'], $callBilling('POST', '/checkout', ['priceId' => 'price_bogus'], 'u-9'));
        $bonds->unbond('payments', 'stripe');
        self::assertSame($b['checkoutNoProvider'], $callBilling('POST', '/checkout', ['priceId' => 'price_pro_mo'], 'u-9'));

        ExpressDefaultBonds::setupPaymentsStripe($bonds, new class
        {
            /** @param array<string,mixed> $args
             * @return array<string,mixed> */
            public function updateSubscription(array $args): array
            {
                return $args['newProductId'] === 'price_pro_mo'
                    ? ['checkoutUrl' => 'https://checkout.stripe.test/cs_123']
                    : ['updated' => true, 'subscription' => ['id' => 'sub_1']];
            }

            /** @param array<string,mixed> $args */
            public function cancelSubscription(array $args): bool
            {
                return $args['userId'] === 'u-9';
            }
        });
        self::assertSame($b['checkoutUrl'], $callBilling('POST', '/checkout', ['priceId' => 'price_pro_mo'], 'u-9'));
        self::assertSame($b['checkoutUpdated'], $callBilling('POST', '/checkout', ['priceId' => 'price_pro_yr'], 'u-9'));
        self::assertSame($b['cancelOk'], $callBilling('POST', '/cancel', null, 'u-9'));
        self::assertSame($b['cancelNone'], $callBilling('POST', '/cancel', null, 'u-none'));
    }

    public function test_bonds_default_hono(): void
    {
        $ref = self::publishedRef()['bondsHono'];
        $this->assertDefaultBondsSuite('hono', $ref);
    }

    public function test_bonds_default_fastify(): void
    {
        $ref = self::workspaceRef()['bondsFastify'];
        $this->assertDefaultBondsSuite('fastify', $ref);
    }

    public function test_bonds_default_nestjs(): void
    {
        $ref = self::workspaceRef()['bondsNestjs'];
        $this->assertDefaultBondsSuite('nestjs', $ref);
    }

    /**
     * @param  array{pool?:SQLiteConnection,store?:DataStore,env:array<string,string|null>}  $opts
     */
    private static function setupBondsFor(string $kind, Bonds $bonds, array $opts): void
    {
        match ($kind) {
            'hono' => HonoDefaultBonds::setupDefaultBonds($bonds, $opts),
            'fastify' => FastifyDefaultBonds::setupDefaultBonds($bonds, $opts),
            default => NestDefaultBonds::setupDefaultBonds($bonds, $opts),
        };
    }

    /** @param array<string,mixed> $ref */
    private function assertDefaultBondsSuite(string $kind, array $ref): void
    {
        $errors = [];
        try {
            self::setupBondsFor($kind, new Bonds, ['env' => []]);
        } catch (InvalidArgumentException $e) {
            $errors['missingJwt'] = $e->getMessage();
        }
        try {
            self::setupBondsFor($kind, new Bonds, ['env' => ['JWT_HMAC_SECRET' => 'short']]);
        } catch (InvalidArgumentException $e) {
            $errors['shortJwt'] = $e->getMessage();
        }
        $db = self::makeSqlite();
        try {
            self::setupBondsFor($kind, new Bonds, ['pool' => $db['pool'], 'env' => ['JWT_HMAC_SECRET' => str_repeat('a', 32)]]);
        } catch (InvalidArgumentException $e) {
            $errors['unpairedDb'] = $e->getMessage();
        }
        self::assertSame($ref['errors'], $errors);

        $bonds = self::silentBonds();
        $jwtSecret = str_repeat('a', 32);
        self::setupBondsFor($kind, $bonds, [
            'pool' => $db['pool'],
            'store' => $db['store'],
            'env' => [
                'JWT_HMAC_SECRET' => $jwtSecret,
                'SESSION_SECRET' => 'session-secret-0123456789abcdef01',
                'NODE_ENV' => 'test',
                'APP_ORIGIN' => 'https://app.example.test',
            ],
        ]);
        $jwt = new Jwt($bonds);
        $tok = $jwt->sign($ref['jwtRoundTrip']);
        $claims = $jwt->verify($tok);
        $bp = new BodyParser($bonds);
        $cp = new CookieParser($bonds);
        $cors = new Cors($bonds);

        self::assertSame($ref, [
            'errors' => $errors,
            'configVal' => (new Config($bonds))->get('APP_ORIGIN'),
            'hasBody' => $bp->hasBodyParser(),
            'hasJsonFactory' => $bp->getJsonParserFactory() !== null,
            'hasUploadFactory' => $bp->getUploadParserFactory() !== null,
            'hasCookie' => $cp->hasCookieParser(),
            'hasCookieFactory' => $cp->getCookieParserFactory() !== null,
            'hasCors' => $cors->hasCors(),
            'hasCorsFactory' => $cors->getCorsFactory() !== null,
            'hasDevice' => $bonds->isBonded('device'),
            'hasEmail' => (new Emails($bonds))->hasTransport(),
            'hasPassword' => (new Password($bonds))->hasProvider(),
            'jwtRoundTrip' => ['userId' => $claims['userId'], 'deviceId' => $claims['deviceId']],
        ]);

        self::assertInstanceOf(Scrypt::class, $bonds->get('password'));
        (new Password($bonds))->setProvider(new Bcrypt);

        // End-to-end auth + HttpOnly cookie session + profile + devices + password change + logout + deletion
        $server = match ($kind) {
            'hono' => HonoServer::createServer([
                'mount' => static function (HonoResourceRouter $r) use ($bonds): void {
                    HonoDefaultBonds::mountDefaultRoutes($r, $bonds);
                },
            ], $bonds),
            'fastify' => FastifyServer::createServer([
                'mount' => static function (FastifyResourceRouter $r) use ($bonds): void {
                    FastifyDefaultBonds::mountDefaultRoutes($r, $bonds);
                },
            ], $bonds)->listen(),
            default => NestServer::createServer([
                'mount' => static function (NestResourceRouter $r) use ($bonds): void {
                    NestDefaultBonds::mountDefaultRoutes($r, $bonds);
                },
            ], $bonds)->listen(),
        };

        $email = $kind.'-user@example.test';
        $password = 'A1!secret-pass-1';
        $newPassword = 'B2@secret-pass-2';

        $signup = $server->handle(SymfonyRequest::create('/api/users', 'POST', [], [], [], ['CONTENT_TYPE' => 'application/json'], json_encode([
            'email' => $email,
            'username' => $kind.'user',
            'password' => $password,
            'name' => 'Initial Name',
        ], JSON_THROW_ON_ERROR)));
        self::assertSame(201, $signup->getStatusCode());
        $signupData = json_decode((string) $signup->getContent(), true, flags: JSON_THROW_ON_ERROR);
        $userId = (string) $signupData['props']['id'];
        $tokenCookie = null;
        foreach ($signup->headers->all('set-cookie') as $hdr) {
            if (is_string($hdr) && str_starts_with($hdr, 'token=')) {
                $tokenCookie = $hdr;
                break;
            }
        }
        self::assertNotNull($tokenCookie);
        self::assertStringContainsStringIgnoringCase('HttpOnly', $tokenCookie);
        $cookiePair = explode(';', $tokenCookie)[0];

        $meReq = SymfonyRequest::create('/api/users/me', 'GET');
        $meReq->headers->set('cookie', $cookiePair);
        $me = $server->handle($meReq);
        self::assertSame(200, $me->getStatusCode());
        self::assertSame($userId, json_decode((string) $me->getContent(), true, flags: JSON_THROW_ON_ERROR)['props']['id']);

        $patchReq = SymfonyRequest::create('/api/users/'.$userId, 'PATCH', [], [], [], ['CONTENT_TYPE' => 'application/json'], json_encode(['name' => 'Updated Name'], JSON_THROW_ON_ERROR));
        $patchReq->headers->set('cookie', $cookiePair);
        $patched = $server->handle($patchReq);
        self::assertSame(200, $patched->getStatusCode());
        self::assertSame('Updated Name', json_decode((string) $patched->getContent(), true, flags: JSON_THROW_ON_ERROR)['props']['name']);

        $devReq = SymfonyRequest::create('/api/devices', 'GET');
        $devReq->headers->set('cookie', $cookiePair);
        $devs = $server->handle($devReq);
        self::assertSame(200, $devs->getStatusCode());
        self::assertCount(1, json_decode((string) $devs->getContent(), true, flags: JSON_THROW_ON_ERROR)['props']);

        $pwReq = SymfonyRequest::create('/api/users/'.$userId.'/password', 'PATCH', [], [], [], ['CONTENT_TYPE' => 'application/json'], json_encode(['currentPassword' => $password, 'newPassword' => $newPassword], JSON_THROW_ON_ERROR));
        $pwReq->headers->set('cookie', $cookiePair);
        self::assertSame(200, $server->handle($pwReq)->getStatusCode());

        $logoutReq = SymfonyRequest::create('/api/users/logout', 'POST');
        $logoutReq->headers->set('cookie', $cookiePair);
        self::assertSame(200, $server->handle($logoutReq)->getStatusCode());

        $revokedReq = SymfonyRequest::create('/api/users/me', 'GET');
        $revokedReq->headers->set('cookie', $cookiePair);
        self::assertSame(401, $server->handle($revokedReq)->getStatusCode());

        $oldLogin = $server->handle(SymfonyRequest::create('/api/users/log-in', 'POST', [], [], [], ['CONTENT_TYPE' => 'application/json'], json_encode(['email' => $email, 'password' => $password], JSON_THROW_ON_ERROR)));
        self::assertSame(403, $oldLogin->getStatusCode());

        $newLogin = $server->handle(SymfonyRequest::create('/api/users/log-in', 'POST', [], [], [], ['CONTENT_TYPE' => 'application/json'], json_encode(['email' => $email, 'password' => $newPassword], JSON_THROW_ON_ERROR)));
        self::assertSame(200, $newLogin->getStatusCode());
        $freshCookie = null;
        foreach ($newLogin->headers->all('set-cookie') as $hdr) {
            if (is_string($hdr) && str_starts_with($hdr, 'token=')) {
                $freshCookie = explode(';', $hdr)[0];
                break;
            }
        }
        self::assertNotNull($freshCookie);

        $delReq = SymfonyRequest::create('/api/users/'.$userId, 'DELETE');
        $delReq->headers->set('cookie', $freshCookie);
        self::assertSame(200, $server->handle($delReq)->getStatusCode());

        $afterDelReq = SymfonyRequest::create('/api/users/me', 'GET');
        $afterDelReq->headers->set('cookie', $freshCookie);
        self::assertSame(401, $server->handle($afterDelReq)->getStatusCode());
    }
}
