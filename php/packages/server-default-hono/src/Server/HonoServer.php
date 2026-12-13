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

final class HonoServer
{
    public function __construct(
        private readonly HonoResourceRouter $root,
        private readonly Bonds $bonds,
    ) {}

    /** @param array{clientAddress?:callable(Request):?string} $options */
    public static function createResourceRouter(array $options = []): HonoResourceRouter
    {
        return new HonoResourceRouter($options['clientAddress'] ?? null);
    }

    /**
     * @param  array{
     *   setup?:callable():void,
     *   mount:callable(HonoResourceRouter):(HonoResourceRouter|void),
     *   production?:bool,
     *   clientAddress?:callable(Request):?string,
     *   beforeBodyParser?:callable(HonoResourceRouter):void
     * }  $options
     */
    public static function createServer(array $options, ?Bonds $bonds = null): self
    {
        $bonds ??= new Bonds;
        if (isset($options['setup'])) {
            ($options['setup'])();
        }
        $bodyParser = new BodyParser($bonds);
        $cookieParser = new CookieParser($bonds);
        $cors = new Cors($bonds);
        if (! $bodyParser->hasBodyParser() || ! $cookieParser->hasCookieParser() || ! $cors->hasCors()) {
            throw new RuntimeException('Wire the Hono body parser, cookie parser, and CORS bonds before creating the server.');
        }

        $root = self::createResourceRouter($options);
        $api = self::createResourceRouter($options);
        $production = ! empty($options['production']);

        $root->use(static function (Request $req, HonoResourceResponse $res, callable $next) use ($production) {
            $res->set([
                'X-Content-Type-Options' => 'nosniff',
                'X-Frame-Options' => 'DENY',
                'X-XSS-Protection' => '0',
                'Referrer-Policy' => 'strict-origin-when-cross-origin',
                'Content-Security-Policy' => "frame-ancestors 'none'",
            ]);
            if ($production) {
                $res->setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload');
            }

            return $next();
        });

        $corsMw = self::bridgeCors($cors);
        $cookieMw = static fn (Request $req, HonoResourceResponse $res, callable $next) => $cookieParser->cookieParser($req, $res, $next);
        $bodyMw = static fn (Request $req, HonoResourceResponse $res, callable $next) => $bodyParser->bodyParser($req, $res, $next);

        if (isset($options['beforeBodyParser'])) {
            $root->use($corsMw, $cookieMw);
            ($options['beforeBodyParser'])($root);
            $root->use($bodyMw);
        } else {
            $root->use($bodyMw, $cookieMw, $corsMw);
        }

        $mounted = ($options['mount'])($api);
        $root->route('/api', $mounted instanceof HonoResourceRouter ? $mounted : $api);
        $root->get('/health', static function (Request $req, HonoResourceResponse $res): void {
            $res->json(['status' => 'ok', 'timestamp' => gmdate('Y-m-d\TH:i:s.v\Z')]);
        });

        return new self($root, $bonds);
    }

    public function handle(Request $request): Response
    {
        return $this->root->handle($request, $this->bonds);
    }

    public function router(): HonoResourceRouter
    {
        return $this->root;
    }

    private static function bridgeCors(Cors $cors): Closure
    {
        return static function (Request $req, HonoResourceResponse $res, callable $next) use ($cors) {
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
