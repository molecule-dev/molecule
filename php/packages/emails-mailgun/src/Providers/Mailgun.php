<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Illuminate\Http\Client\Factory;
use RuntimeException;
use Symfony\Component\Mime\Address;

final readonly class Mailgun extends MailTransport
{
    public function __construct(Factory $http, #[\SensitiveParameter] ?string $apiKey = null, private ?string $domain = null, private ?bool $testMode = null, private ?string $endpoint = null)
    {
        parent::__construct($http, $apiKey);
    }

    /** @param array{email:string,name?:string} $address */
    private function format(array $address): string
    {
        if (isset($address['name']) && preg_match('/^[a-zA-Z0-9 ]+$/D', $address['name'])) {
            return $address['name'].' <'.(new Address($address['email']))->getAddress().'>';
        }

        return isset($address['name']) ? (new Address($address['email'], $address['name']))->toString() : $address['email'];
    }

    public function sendMail(array $message): array
    {
        $key = $this->key('MAILGUN_API_KEY');
        $domain = $this->domain ?? env('MAILGUN_DOMAIN');
        if (! $domain) {
            throw new RuntimeException('Set MAILGUN_DOMAIN for email sending.');
        }
        $host = $this->endpoint ?? env('MAILGUN_API_HOST', 'https://api.mailgun.net');
        if (! str_contains($host, '://')) {
            $host = 'https://'.$host;
        }
        $this->validateEndpoint($host, 'MAILGUN_API_HOST');
        $payload = ['from' => $this->format($this->address($message['from']))] + array_intersect_key($message, array_flip(['subject', 'text', 'html']));
        $accepted = [];
        foreach ($this->recipients($message) as $field => $list) {
            $payload[$field] = implode(',', array_map($this->format(...), $list));
            array_push($accepted, ...array_column($list, 'email'));
        }
        if (isset($message['replyTo'])) {
            $payload['h:Reply-To'] = $this->format($this->address($message['replyTo']));
        }
        if (($this->testMode ?? (env('MAILGUN_TEST_MODE') === true)) || preg_match('/^sandbox.*\.mailgun\.org$/i', $domain)) {
            $payload['o:testmode'] = 'yes';
        }
        $timeout = (int) env('MAILGUN_TIMEOUT_MS', 10000);
        $request = $this->http->withoutRedirecting()->timeout($timeout > 0 ? $timeout / 1000 : 10)->withBasicAuth('api', $key)->asMultipart();
        foreach ($message['attachments'] ?? [] as $attachment) {
            $request->attach(isset($attachment['cid']) ? 'inline' : 'attachment', $this->bytes($attachment), $attachment['cid'] ?? $attachment['filename'], ['Content-Type' => $attachment['contentType'] ?? 'application/octet-stream']);
        }
        $response = $request->post(rtrim($host, '/').'/v3/'.rawurlencode($domain).'/messages', $payload)->throw();

        return ['accepted' => $accepted, 'rejected' => [], 'messageId' => $response->json('id'), 'response' => $response->json('message')];
    }
}
