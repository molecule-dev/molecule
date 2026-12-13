<?php

declare(strict_types=1);

namespace Molecule\Middleware;

use Closure;
use InvalidArgumentException;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\HttpFoundation\Response;

abstract class CorsAdapter
{
    abstract protected function requireExplicitOrigin(): bool;

    /** @param array<string,mixed> $options */
    public function corsFactory(array $options): Closure
    {
        $origin = $options['origin'] ?? '*';
        if ($this->requireExplicitOrigin() && ! empty($options['credentials']) && in_array($origin, ['*', true], true)) {
            throw new InvalidArgumentException('Credentialed CORS requires an explicit origin allowlist.');
        }

        return function (Request $request, Response $response, callable $next) use ($options, $origin) {
            if ($origin === false) {
                return $next();
            }
            $source = $request->headers->get('Origin');
            $vary = [];
            if (is_string($origin)) {
                $response->headers->set('Access-Control-Allow-Origin', $origin);
                if ($origin !== '*') {
                    $vary[] = 'Origin';
                }
            } else {
                $vary[] = 'Origin';
                $allowed = $origin === true;
                if (is_array($origin) && $source !== null) {
                    $allowed = in_array($source, $origin, true) || (in_array(Cors::LOCAL, $origin, true) && preg_match(Cors::LOCAL, $source));
                }
                if ($allowed && $source !== null) {
                    $response->headers->set('Access-Control-Allow-Origin', $source);
                }
            }
            if (! empty($options['credentials'])) {
                $response->headers->set('Access-Control-Allow-Credentials', 'true');
            }
            $preflight = $request->isMethod('OPTIONS');
            $fields = ['Expose-Headers' => $options['exposedHeaders'] ?? null];
            if ($preflight) {
                $fields['Allow-Methods'] = $options['methods'] ?? 'GET,HEAD,PUT,PATCH,POST,DELETE';
                $fields['Allow-Headers'] = $options['allowedHeaders'] ?? $options['headers'] ?? null;
                if (! $fields['Allow-Headers']) {
                    $vary[] = 'Access-Control-Request-Headers';
                    $fields['Allow-Headers'] = $request->headers->get('Access-Control-Request-Headers');
                }
                if (isset($options['maxAge'])) {
                    $fields['Max-Age'] = (string) $options['maxAge'];
                }
            }
            foreach ($fields as $name => $value) {
                if ($value !== null && $value !== '') {
                    $response->headers->set('Access-Control-'.$name, is_array($value) ? implode(',', $value) : $value);
                }
            }
            if ($vary) {
                $response->headers->set('Vary', implode(', ', array_unique([...$response->getVary(), ...$vary])));
            }
            if (! $preflight || ! empty($options['preflightContinue'])) {
                return $next();
            }
            $response->setStatusCode($options['optionsSuccessStatus'] ?? 204);
            $response->headers->set('Content-Length', '0');
            $response->setContent('');

            return $response;
        };
    }

    /** @return array<string,mixed> */
    protected function defaults(): array
    {
        return [];
    }

    public function __invoke(Request $request, Response $response, callable $next): mixed
    {
        return ($this->corsFactory(Cors::createDefaultCorsOptions($this->defaults())))($request, $response, $next);
    }
}
