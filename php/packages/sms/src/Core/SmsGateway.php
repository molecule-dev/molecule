<?php

declare(strict_types=1);

namespace Molecule\Core;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use RuntimeException;
use Throwable;

abstract readonly class SmsGateway
{
    /** @param array<string,string|null> $config */
    public function __construct(#[\SensitiveParameter] protected array $config = [], protected ClientInterface $client = new Client) {}

    /** @param array<string,mixed>|null $options
     * @return array{id:string,status:string,to:string} */
    abstract public function send(string $to, string $message, ?array $options = null): array;

    /** @param list<array{to:string,message:string,options?:array<string,mixed>}> $messages
     * @return array<string,mixed> */
    public function sendBulk(array $messages): array
    {
        $results = [];
        $failed = 0;
        foreach ($messages as $msg) {
            try {
                $row = $this->send($msg['to'], $msg['message'], $msg['options'] ?? null);
            } catch (Throwable) {
                $row = ['id' => '', 'status' => 'failed', 'to' => $msg['to']];
            }
            if ($row['status'] === 'failed') {
                $failed++;
            }
            $results[] = $row;
        }

        return compact('results') + ['total' => count($messages), 'successful' => count($messages) - $failed, 'failed' => $failed];
    }

    protected function option(string $key, string $env): string
    {
        return $this->config[$key] ?? (getenv($env) ?: '');
    }

    /** @param array<string,mixed> $args
     * @return array<string,mixed> */
    protected function request(string $url, string $id, #[\SensitiveParameter] string $token, array $args = []): array
    {
        $response = $this->client->request($args ? 'POST' : 'GET', $url, ['headers' => ['Authorization' => 'Basic '.base64_encode($id.':'.$token)], 'timeout' => 30, 'allow_redirects' => false, 'http_errors' => false] + $args);
        $status = $response->getStatusCode();
        if ($status < 200 || $status >= 300) {
            throw new RuntimeException("SMS request failed (HTTP $status).", $status);
        }
        $data = json_decode((string) $response->getBody(), true, flags: JSON_THROW_ON_ERROR);
        if (! is_array($data)) {
            throw new RuntimeException('Invalid SMS response.');
        }

        return $data;
    }
}
