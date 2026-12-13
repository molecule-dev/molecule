<?php

declare(strict_types=1);

namespace Molecule\Server;

use DateTimeImmutable;
use InvalidArgumentException;
use Molecule\Middleware\FastifyCookies;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\HttpFoundation\Response;

final class FastifyResourceResponse
{
    /** @var array<string,mixed> */
    public array $locals = [];

    public int $statusCode = 200;

    public bool $sent = false;

    /** @var array<string,string|list<string>> */
    private array $headers = [];

    /** @var list<string> */
    private array $cookies = [];

    private ?string $body = null;

    private bool $streaming = false;

    private bool $finished = false;

    private bool $finishEmitted = false;

    /** @var list<callable> */
    private array $finishListeners = [];

    public function __construct(private readonly Request $request) {}

    public function headersSent(): bool
    {
        return $this->sent;
    }

    public function once(string $event, callable $listener): void
    {
        if ($event === 'finish' || $event === 'close') {
            if ($this->finishEmitted) {
                $listener();
            } else {
                $this->finishListeners[] = $listener;
            }
        }
    }

    public function emitFinish(): void
    {
        if ($this->finishEmitted) {
            return;
        }
        $this->finishEmitted = true;
        $listeners = $this->finishListeners;
        $this->finishListeners = [];
        foreach ($listeners as $listener) {
            $listener();
        }
    }

    public function clearCookies(): void
    {
        $this->cookies = [];
    }

    public function status(int $code): self
    {
        if ($code < 200 || $code > 599) {
            throw new InvalidArgumentException('Resource response status must be an integer from 200 to 599.');
        }
        $this->statusCode = $code;

        return $this;
    }

    public function json(mixed $body): void
    {
        $this->setHeader('content-type', 'application/json; charset=utf-8');
        $this->send(json_encode($body, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE));
    }

    public function send(mixed $body = null): void
    {
        if ($this->finished) {
            return;
        }
        if ($body === null) {
            $this->body = null;
        } elseif (is_string($body)) {
            if (! isset($this->headers['content-type'])) {
                $this->setHeader('content-type', 'text/html; charset=utf-8');
            }
            $this->body = $body;
        } else {
            $this->json($body);

            return;
        }
        $this->end();
    }

    public function sendBinary(string $bytes): void
    {
        if ($this->finished) {
            return;
        }
        if (! isset($this->headers['content-type'])) {
            $this->setHeader('content-type', 'application/octet-stream');
        }
        $this->body = $bytes;
        $this->end();
    }

    public function end(?string $chunk = null): void
    {
        if ($this->finished) {
            return;
        }
        if ($chunk !== null) {
            if ($this->streaming) {
                $this->write($chunk);
            } else {
                $this->body = $chunk;
            }
        }
        $this->finished = true;
        $this->sent = true;
    }

    /** @param array<string,string> $headers */
    public function set(array $headers): void
    {
        foreach ($headers as $name => $value) {
            $this->setHeader($name, $value);
        }
    }

    /** @param string|list<string> $value */
    public function setHeader(string $name, string|array $value): void
    {
        $this->headers[strtolower($name)] = $value;
    }

    public function getHeader(string $name): ?string
    {
        $value = $this->headers[strtolower($name)] ?? null;
        if ($value === null) {
            return null;
        }

        return is_array($value) ? implode(', ', $value) : $value;
    }

    public function removeHeader(string $name): void
    {
        unset($this->headers[strtolower($name)]);
    }

    /** @param array<string,mixed> $options */
    public function cookie(string $name, string $value, array $options = [], ?int $nowMs = null): void
    {
        $secret = $this->request->attributes->get('secret');
        $serializer = new FastifyCookies;
        $this->cookies[] = $serializer->serializeCookie($name, $value, $options, is_string($secret) ? $secret : null, $nowMs);
    }

    /** @param array<string,mixed> $options */
    public function clearCookie(string $name, array $options = []): void
    {
        unset($options['maxAge']);
        $options['expires'] = DateTimeImmutable::createFromTimestamp(0);
        $this->cookie($name, '', $options);
    }

    public function flushHeaders(): void
    {
        if ($this->sent) {
            return;
        }
        $this->streaming = true;
        $this->body ??= '';
        $this->sent = true;
    }

    public function write(string $chunk): bool
    {
        if ($this->finished) {
            return false;
        }
        $this->flushHeaders();
        $this->body = ($this->body ?? '').$chunk;

        return true;
    }

    /** @return array<string,string|list<string>> */
    public function allHeaders(): array
    {
        return $this->headers;
    }

    public function mergeFromSymfonyResponse(Response $source): void
    {
        foreach ($source->headers->all() as $name => $values) {
            $lower = strtolower($name);
            if ($lower === 'date' || $lower === 'cache-control') {
                continue;
            }
            $filtered = array_values(array_filter($values, 'is_string'));
            if ($filtered === []) {
                continue;
            }
            if ($lower === 'set-cookie') {
                foreach ($filtered as $cookie) {
                    $this->cookies[] = $cookie;
                }
            } elseif ($lower === 'vary') {
                $existing = $this->getHeader('vary');
                $parts = $existing !== null ? array_map('trim', explode(',', $existing)) : [];
                foreach ($filtered as $v) {
                    foreach (explode(',', $v) as $item) {
                        $trimmed = trim($item);
                        if ($trimmed !== '' && ! in_array($trimmed, $parts, true)) {
                            $parts[] = $trimmed;
                        }
                    }
                }
                if ($parts !== []) {
                    $this->headers['vary'] = implode(', ', $parts);
                }
            } else {
                $this->headers[$lower] = count($filtered) === 1 ? $filtered[0] : $filtered;
            }
        }
    }

    public function toResponse(bool $head = false): Response
    {
        $headers = $this->headers;
        $noBody = in_array($this->statusCode, [204, 205, 304], true);
        if ($noBody) {
            unset($headers['content-type']);
            if ($this->statusCode !== 204 || ($headers['content-length'] ?? null) !== '0') {
                unset($headers['content-length']);
            }
            $response = new Response('', $this->statusCode);
        } else {
            $content = $this->body ?? '';
            if (! $this->streaming && $this->body !== null && ! isset($headers['content-length'])) {
                $headers['content-length'] = (string) strlen($content);
            }
            $response = new Response($head ? '' : $content, $this->statusCode);
        }
        foreach ($headers as $name => $value) {
            $response->headers->set($name, $value);
        }
        foreach ($this->cookies as $cookie) {
            $response->headers->set('set-cookie', $cookie, false);
        }
        $this->emitFinish();

        return $response;
    }
}
