<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use Molecule\Core\HttpClient;
use Molecule\Core\HttpError;

final class AxiosClient extends HttpClient
{
    /** @var array<string,array<int,callable>> */
    private array $hooks = ['request' => [], 'response' => [], 'error' => []];

    /** @param array<string,mixed> $defaults */
    public function __construct(ClientInterface $transport = new Client, private readonly array $defaults = [])
    {
        parent::__construct($transport);
    }

    protected function axiosMode(): bool
    {
        return true;
    }

    private function add(string $kind, callable $fn): Closure
    {
        $this->hooks[$kind][] = $fn;
        $index = array_key_last($this->hooks[$kind]);

        return function () use ($kind, $index): void {
            unset($this->hooks[$kind][$index]);
        };
    }

    public function addRequestInterceptor(callable $fn): Closure
    {
        return $this->add('request', $fn);
    }

    public function addResponseInterceptor(callable $fn): Closure
    {
        return $this->add('response', $fn);
    }

    public function addErrorInterceptor(callable $fn): Closure
    {
        return $this->add('error', $fn);
    }

    /** @param array<string,mixed> $defaults */
    public function create(array $defaults): self
    {
        return new self($this->transport, $defaults + $this->defaults);
    }

    protected function sanitize(array $request): array
    {
        if (array_key_exists('body', $request)) {
            $request['body'] = '[REDACTED]';
        }
        foreach (array_keys($request['headers'] ?? []) as $name) {
            if (is_string($name) && strtolower($name) === 'authorization') {
                $request['headers'][$name] = '[REDACTED]';
            }
        }

        return $request;
    }

    public function request(string $url, array $options = []): array
    {
        $request = ['url' => $url] + $options;
        foreach ($this->hooks['request'] as $hook) {
            $request = $hook($request);
        }
        $args = $request + $this->defaults;
        unset($args['url']);
        if (isset($this->defaults['headers'])) {
            $args['headers'] = ($request['headers'] ?? []) + $this->defaults['headers'];
        }
        try {
            $response = parent::request($request['url'], $args);
            $response['request'] = $request;
            foreach ($this->hooks['response'] as $hook) {
                $response = $hook($response);
            }

            return $response;
        } catch (HttpError $error) {
            foreach ($this->hooks['error'] as $hook) {
                $error = $hook($error);
            }
            throw $error;
        }
    }
}
