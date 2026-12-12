<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Illuminate\Http\Client\Factory;
use RuntimeException;

final readonly class ResendMail extends MailTransport
{
    public function __construct(Factory $http, #[\SensitiveParameter] ?string $apiKey = null, private ?string $from = null, private ?string $baseUrl = null)
    {
        parent::__construct($http, $apiKey);
    }

    /** @param string|array<string,string> $address */
    private function format(string|array $address): string
    {
        if (is_string($address)) {
            return $address;
        }
        $name = trim((string) preg_replace('/[\r\n]+/', ' ', $address['name'] ?? ''));
        if ($name === '') {
            return $address['address'];
        }
        if (! preg_match("/^[A-Za-z0-9 !#$%&'*+\\-\\/=?^_\x60{|}~.]*$/D", $name)) {
            $name = '"'.addcslashes($name, '\\"').'"';
        }

        return $name.' <'.$address['address'].'>';
    }

    public function sendMail(array $message): array
    {
        $key = $this->apiKey ?? env('RESEND_API_KEY');
        if (! $key) {
            throw new RuntimeException('RESEND_API_KEY is not set — email sending is disabled. Resend API key — Resend → API Keys → Create API Key (Sending access is enough). Get it at https://resend.com/api-keys and add it to api/.env.');
        }
        $from = $message['from'] ?? '';
        if (trim(is_array($from) ? $from['address'] : $from) === '') {
            $from = trim($this->from ?? env('RESEND_FROM', ''));
        }
        if ($from === '') {
            throw new RuntimeException('RESEND_FROM is not set — email sending is disabled. Resend default sender — Optional. A from address on a domain verified in Resend → Domains; used when a message has no from address. Get it at https://resend.com/domains and add it to api/.env.');
        }
        $payload = ['from' => $this->format($from), 'to' => [], 'subject' => $message['subject']];
        foreach (['text', 'html'] as $type) {
            if (isset($message[$type]) && $message[$type] !== '') {
                $payload[$type] = $message[$type];
            }
        }
        $accepted = [];
        foreach (['to', 'cc', 'bcc'] as $field) {
            if (! isset($message[$field])) {
                continue;
            }
            $values = $message[$field];
            if (! is_array($values) || ! array_is_list($values)) {
                $values = [$values];
            }
            foreach ($values as $address) {
                $payload[$field][] = $this->format($address);
                if ($field === 'to') {
                    $accepted[] = is_string($address) ? $address : $address['address'];
                }
            }
        }
        if (isset($message['replyTo'])) {
            $payload['reply_to'] = $this->format($message['replyTo']);
        }
        foreach ($message['attachments'] ?? [] as $attachment) {
            if (! is_string($attachment['content'] ?? null)) {
                throw new RuntimeException('Stream attachments are not supported by the Resend provider');
            }
            $bytes = match (strtolower($attachment['encoding'] ?? '')) {
                'hex' => hex2bin($attachment['content']) ?: '',
                'latin1','binary','ascii' => mb_convert_encoding($attachment['content'], 'ISO-8859-1', 'UTF-8'),
                'utf16le','ucs2' => mb_convert_encoding($attachment['content'], 'UTF-16LE', 'UTF-8'),
                default => $this->bytes($attachment)
            };
            $part = ['content' => base64_encode($bytes), 'filename' => $attachment['filename']];
            if (! empty($attachment['contentType'])) {
                $part['content_type'] = $attachment['contentType'];
            }
            if (! empty($attachment['cid'])) {
                $part['content_id'] = $attachment['cid'];
            }
            $payload['attachments'][] = $part;
        }
        foreach ([$payload['from'], ...$payload['to'], ...($payload['cc'] ?? []), ...($payload['bcc'] ?? []), $payload['reply_to'] ?? '', $payload['subject']] as $header) {
            if (preg_match('/[\r\n]/', $header)) {
                throw new RuntimeException('Email addresses and subjects must fit on one line');
            }
        }
        $url = rtrim($this->baseUrl ?? env('RESEND_BASE_URL', 'https://api.resend.com'), '/').'/emails';
        $this->validateEndpoint($url, 'RESEND_BASE_URL');
        $res = $this->http->withToken($key)->withoutRedirecting()->post($url, $payload);
        $status = $res->status();
        if (! $res->successful()) {
            $name = $res->json('name');
            $suffix = is_string($name) && $name !== '' ? " ($name)" : '';
            $detail = $res->json('message');
            if (! is_string($detail)) {
                $detail = trim($res->body()) ?: 'no response body';
            }
            throw new RuntimeException("Resend API error $status$suffix: $detail", $status);
        }
        $result = ['accepted' => $accepted, 'rejected' => []];
        if (is_string($res->json('id'))) {
            $result['messageId'] = $res->json('id');
        }
        $result['response'] = (string) $status;

        return $result;
    }
}
