<?php

declare(strict_types=1);

namespace Molecule\Core;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use GuzzleHttp\Exception\GuzzleException;
use Psr\Http\Message\ResponseInterface;

final readonly class HostedService
{
    private string $base;

    private string $key;

    private int $timeout;

    /** @param array<string,mixed> $config */
    public function __construct(array $config = [], private ClientInterface $client = new Client)
    {
        $base = rtrim($config['servicesUrl'] ?? (getenv('MOLECULE_SERVICES_URL') ?: 'https://api.molecule.dev/api/v1/services'), '/');
        $parts = parse_url($base);
        if (! $parts || empty($parts['host']) || empty($parts['scheme']) || preg_match('/[\x00-\x20\\\\]/', $base)) {
            throw new HostedServiceError('MOLECULE_SERVICES_URL must be an absolute HTTPS URL.', 400);
        }
        if (array_intersect_key($parts, array_flip(['user', 'pass', 'query', 'fragment']))) {
            throw new HostedServiceError('An HTTP(S) base URL without credentials or a query is required', 400);
        }
        $scheme = strtolower($parts['scheme']);
        $host = strtolower($parts['host']);
        $private = in_array($host, ['localhost', '[::1]'], true) || str_ends_with($host, '.docker.internal') || (filter_var($host, FILTER_VALIDATE_IP, FILTER_FLAG_IPV4) && preg_match('/^(?:127\.|10\.|172\.(?:1[6-9]|2[0-9]|3[01])\.|192\.168\.)/', $host));
        if ($scheme !== 'https' && ($scheme !== 'http' || ! $private)) {
            throw new HostedServiceError('MOLECULE_SERVICES_URL requires HTTPS or a private HTTP endpoint.', 400);
        }

        $this->base = $base;
        $this->key = $config['apiKey'] ?? (getenv('MOLECULE_API_KEY') ?: '');
        $this->timeout = $config['timeoutMs'] ?? 15000;
    }

    /** @param array<string,mixed>|\stdClass $body */
    public function request(string $path, array|\stdClass $body, ?string $missing = null, string $errorKey = 'hostedServices.error.tokenInvalid'): ResponseInterface
    {
        if (! preg_match('~^[a-z0-9-]+/[a-z0-9-]+$~D', $path)) {
            throw new \InvalidArgumentException('Invalid service path');
        }
        if ($this->key === '') {
            throw new HostedServiceError($missing ?? 'MOLECULE_API_KEY is not set. Create a project API key on molecule.dev (or with `mlcl apikey create`) and put it in the API .env.', 401, $errorKey);
        }
        try {
            return $this->client->request('POST', $this->base.'/'.$path, ['stream' => true, 'json' => $body, 'headers' => ['Authorization' => 'Bearer '.$this->key], 'allow_redirects' => false, 'http_errors' => false, 'timeout' => $this->timeout / 1000]);
        } catch (GuzzleException) {
            throw new HostedServiceError("molecule.dev $path request failed.", 502);
        }
    }

    /** @param array<string,mixed>|\stdClass $body
     * @param array<int,string> $hints
     * @return array<mixed> */
    public function post(string $path, array|\stdClass $body, array $hints): array
    {
        $response = $this->request($path, $body);
        $status = $response->getStatusCode();
        $text = (string) $response->getBody();
        try {
            $data = $text === '' ? [] : json_decode($text, true, flags: JSON_THROW_ON_ERROR);
        } catch (\JsonException) {
            throw new HostedServiceError("molecule.dev returned $status with a non-JSON body.", $status);
        }
        if ($status < 200 || $status >= 300) {
            $hint = isset($hints[$status]) ? ' '.$hints[$status] : '';
            $message = is_string($data['error'] ?? null) ? str_replace($this->key, 'REDACTED', $data['error']) : 'error';
            throw new HostedServiceError("molecule.dev $path failed ($status): $message$hint", $status, $data['errorKey'] ?? null);
        }
        if (! is_array($data)) {
            throw new HostedServiceError("molecule.dev $path returned an invalid response.", 502);
        }

        return $data;
    }
}
