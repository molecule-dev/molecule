<?php

declare(strict_types=1);

namespace Molecule\Core;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use GuzzleHttp\Exception\ConnectTimeoutException;
use GuzzleHttp\Exception\NetworkTimeoutException;
use GuzzleHttp\Exception\ResponseTimeoutException;
use GuzzleHttp\Exception\TransferException;

class HttpClient implements ClientContract
{
    public function __construct(protected readonly ClientInterface $transport = new Client) {}

    protected function fetchMode(): bool
    {
        return false;
    }

    protected function axiosMode(): bool
    {
        return false;
    }

    /** @param array<string,mixed> $params */
    private function query(array $params): string
    {
        $parts = [];
        $encode = fn (string $s) => ($this->fetchMode() || $this->axiosMode()) ? strtr(urlencode($s), ['%2A' => '*']) : strtr(rawurlencode($s), ['%21' => '!', '%2A' => '*', '%27' => "'", '%28' => '(', '%29' => ')']);
        foreach ($params as $key => $value) {
            $text = match (true) {
                $value === null => 'null',is_bool($value) => $value ? 'true' : 'false',is_array($value) => implode(',', $value),default => (string) $value
            };
            $parts[] = $encode($key).'='.$encode($text);
        }

        return implode('&', $parts);
    }

    /** @param array<string,mixed> $request
     * @return array<string,mixed> */
    protected function sanitize(array $request): array
    {
        return $request;
    }

    /** @param array<string,mixed> $options
     * @return array<string,mixed> */
    public function request(string $url, array $options = []): array
    {
        $method = $options['method'] ?? 'GET';
        $base = $options['baseURL'] ?? '';
        $full = $this->axiosMode() && $base !== '' && ! preg_match('~^https?://~i', $url) ? rtrim($base, '/').'/'.ltrim($url, '/') : ($this->axiosMode() ? $url : $base.$url);
        $query = $this->query($options['params'] ?? []);
        if ($query !== '') {
            $full .= (str_contains($full, '?') ? '&' : '?').$query;
        }
        $request = ['url' => $this->axiosMode() ? $url : $full];
        if ($this->fetchMode() || $this->axiosMode()) {
            $request += $options;
        }
        $safe = $this->sanitize($request);
        $headers = $options['headers'] ?? [];
        $body = $options['body'] ?? null;
        $json = is_array($body) || is_object($body);
        if (($this->fetchMode() || $json) && ! isset(array_change_key_case($headers)['content-type'])) {
            $headers['Content-Type'] = 'application/json';
        }
        $redirect = $options['redirect'] ?? 'follow';
        $args = ['allow_redirects' => $redirect === 'follow', 'http_errors' => false, 'headers' => $headers];
        if (is_string($body)) {
            $args['body'] = $body;
        } elseif ($json || ($this->fetchMode() && array_key_exists('body', $options))) {
            $args['body'] = json_encode($body, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR);
        }
        $timeout = $options['timeout'] ?? 0;
        if ($timeout > 0) {
            $args['timeout'] = $timeout / 1000;
        }
        try {
            $result = $this->transport->request($method, $full, $args);
        } catch (TransferException $error) {
            $timed = $error instanceof ConnectTimeoutException || $error instanceof NetworkTimeoutException || $error instanceof ResponseTimeoutException;
            throw new HttpError($timed ? "Request timed out after {$timeout}ms" : 'HTTP transport failed', $safe, null, $timed ? 'ECONNABORTED' : null, $timed);
        }
        $status = $result->getStatusCode();
        $statusText = $result->getReasonPhrase();
        $headers = [];
        foreach ($result->getHeaders() as $key => $values) {
            $headers[strtolower($key)] = implode(', ', $values);
        }
        $raw = (string) $result->getBody();
        $type = $options['responseType'] ?? 'json';
        if ($type === 'text' || (($this->fetchMode() || $this->axiosMode()) && $type !== 'json')) {
            $data = $raw;
        } elseif ($status === 204 || $raw === '' || ($headers['content-length'] ?? null) === '0') {
            $data = null;
        } else {
            $data = json_decode($raw, true, flags: $this->fetchMode() ? JSON_THROW_ON_ERROR : 0);
            if ($this->axiosMode() && json_last_error() !== JSON_ERROR_NONE) {
                $data = $raw;
            }
        }
        $response = compact('status', 'statusText', 'headers', 'data', 'request');
        if ($status < 200 || $status >= 300) {
            $response['request'] = $safe;
            $code = $this->axiosMode() ? ($status >= 500 ? 'ERR_BAD_RESPONSE' : 'ERR_BAD_REQUEST') : null;
            throw new HttpError($this->axiosMode() ? "Request failed with status code $status" : "HTTP $status: $statusText", $safe, $response, $code);
        }

        return $response;
    }

    /** @param array<string,mixed> $options
     * @return array<string,mixed> */
    public function get(string $url, array $options = []): array
    {
        $options['method'] = 'GET';

        return $this->request($url, $options);
    }

    /** @param array<string,mixed> $options
     * @return array<string,mixed> */
    public function post(string $url, mixed $body = null, array $options = []): array
    {
        $options['method'] = 'POST';
        if (func_num_args() >= 2) {
            $options['body'] = $body;
        }

        return $this->request($url, $options);
    }

    /** @param array<string,mixed> $options
     * @return array<string,mixed> */
    public function patch(string $url, mixed $body = null, array $options = []): array
    {
        $options['method'] = 'PATCH';
        if (func_num_args() >= 2) {
            $options['body'] = $body;
        }

        return $this->request($url, $options);
    }

    /** @param array<string,mixed> $options
     * @return array<string,mixed> */
    public function put(string $url, mixed $body = null, array $options = []): array
    {
        $options['method'] = 'PUT';
        if (func_num_args() >= 2) {
            $options['body'] = $body;
        }

        return $this->request($url, $options);
    }

    /** @param array<string,mixed> $options
     * @return array<string,mixed> */
    public function delete(string $url, array $options = []): array
    {
        $options['method'] = 'DELETE';

        return $this->request($url, $options);
    }
}
