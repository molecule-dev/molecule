<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Illuminate\Http\Client\Factory;
use InvalidArgumentException;
use Molecule\Contracts\EmailTransport;
use RuntimeException;

abstract readonly class MailTransport implements EmailTransport
{
    public function __construct(protected Factory $http, #[\SensitiveParameter] protected ?string $apiKey = null) {}

    protected function validateEndpoint(string $url, string $name): void
    {
        $endpoint = parse_url($url);
        if (! isset($endpoint['host']) || ! in_array($endpoint['scheme'] ?? '', ['http', 'https'], true) || isset($endpoint['user']) || isset($endpoint['pass']) || isset($endpoint['query']) || isset($endpoint['fragment'])) {
            throw new InvalidArgumentException($name.' must be an HTTP or HTTPS endpoint');
        }
    }

    protected function key(string $name): string
    {
        $key = $this->apiKey ?? env($name);
        if (! $key) {
            throw new RuntimeException("Set $name for email sending.");
        }

        return $key;
    }

    /** @param string|array<string,string> $address
     * @return array{email:string,name?:string}
     */
    protected function address(string|array $address): array
    {
        if (is_string($address)) {
            $address = ['address' => $address];
        }
        if (! isset($address['address'])) {
            throw new InvalidArgumentException('Missing email address');
        }
        if (preg_match('/[\r\n]/', $address['address'].($address['name'] ?? ''))) {
            throw new InvalidArgumentException('Email addresses must fit on one line');
        }

        return isset($address['name']) ? ['email' => $address['address'], 'name' => $address['name']] : ['email' => $address['address']];
    }

    /** @param array<string,mixed> $message
     * @return array<string,list<array{email:string,name?:string}>>
     */
    protected function recipients(array $message): array
    {
        if (preg_match('/[\r\n]/', $message['subject'])) {
            throw new InvalidArgumentException('Email subjects must fit on one line');
        }
        $recipients = [];
        foreach (['to', 'cc', 'bcc'] as $field) {
            if (isset($message[$field])) {
                $values = $message[$field];
                $recipients[$field] = array_map($this->address(...), is_array($values) && array_is_list($values) ? $values : [$values]);
            }
        }

        return $recipients;
    }

    /** @param array<string,mixed> $attachment */
    protected function bytes(array $attachment): string
    {
        $data = $attachment['content'];
        if (! is_string($data)) {
            throw new InvalidArgumentException('Stream attachments are not supported by this provider');
        }
        if (($attachment['encoding'] ?? null) === 'base64') {
            $data = base64_decode($data, true);
            if ($data === false) {
                throw new InvalidArgumentException('Invalid base64 attachment.');
            }
        }

        return $data;
    }
}
