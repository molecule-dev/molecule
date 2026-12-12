<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use RuntimeException;
use Throwable;

final class HelloSignEsign
{
    private const API_BASE = 'https://api.hellosign.com/v3';

    private string $apiBase;

    /** @param array{apiKey?:string|null,apiBase?:string|null} $config */
    public function __construct(
        private readonly array $config = [],
        private readonly ClientInterface $http = new Client,
    ) {
        $base = $config['apiBase'] ?? null;
        $this->apiBase = rtrim(is_string($base) && $base !== '' ? $base : self::API_BASE, '/');
    }

    /**
     * @param  array<string,mixed>  $input
     * @return array<string,mixed>
     */
    public function createSignatureRequest(array $input): array
    {
        try {
            $doc = $input['document'] ?? null;
            if (is_string($doc)) {
                $raw = $this->postMultipart('/signature_request/send', $this->buildSendMultipart($input, $doc, 'document.pdf'));
            } elseif (is_array($doc) && array_key_exists('templateId', $doc)) {
                $prefill = is_array($doc['prefill'] ?? null) ? $doc['prefill'] : null;
                $raw = $this->postJson('/signature_request/send_with_template', $this->buildSendTemplateJson($input, (string) $doc['templateId'], $prefill));
            } elseif (is_array($doc) && array_key_exists('url', $doc)) {
                $raw = $this->postJson('/signature_request/send', $this->buildSendUrlJson($input, (string) $doc['url']));
            } else {
                throw new RuntimeException('HelloSign document must be raw bytes, a URL object, or a template object.');
            }
            $sigReq = is_array($raw['signature_request'] ?? null) ? $raw['signature_request'] : [];

            return self::normalizeSignatureRequest($sigReq);
        } catch (Throwable $err) {
            throw $this->sanitizeError($err, 'HelloSign createSignatureRequest failed.');
        }
    }

    /** @return array<string,mixed> */
    public function getSignatureRequest(string $id): array
    {
        try {
            $res = $this->http->request('GET', $this->apiBase.'/signature_request/'.rawurlencode($id), [
                'http_errors' => false,
                'headers' => ['Authorization' => $this->authHeader()],
            ]);
            $status = $res->getStatusCode();
            $bodyText = (string) $res->getBody();
            if ($status < 200 || $status >= 300) {
                throw new RuntimeException("HelloSign get signature_request failed: {$status} {$bodyText}");
            }
            $json = json_decode($bodyText, true, 512, JSON_THROW_ON_ERROR);
            $sigReq = is_array($json) && is_array($json['signature_request'] ?? null) ? $json['signature_request'] : [];

            return self::normalizeSignatureRequest($sigReq);
        } catch (Throwable $err) {
            throw $this->sanitizeError($err, 'HelloSign getSignatureRequest failed.');
        }
    }

    public function cancelSignatureRequest(string $id): void
    {
        try {
            $res = $this->http->request('POST', $this->apiBase.'/signature_request/cancel/'.rawurlencode($id), [
                'http_errors' => false,
                'headers' => ['Authorization' => $this->authHeader()],
            ]);
            $status = $res->getStatusCode();
            if ($status < 200 || $status >= 300) {
                $bodyText = (string) $res->getBody();
                throw new RuntimeException("HelloSign cancel failed: {$status} {$bodyText}");
            }
        } catch (Throwable $err) {
            throw $this->sanitizeError($err, 'HelloSign cancelSignatureRequest failed.');
        }
    }

    public function getSignedDocument(string $id): string
    {
        try {
            $res = $this->http->request('GET', $this->apiBase.'/signature_request/files/'.rawurlencode($id).'?file_type=pdf', [
                'http_errors' => false,
                'headers' => ['Authorization' => $this->authHeader()],
            ]);
            $status = $res->getStatusCode();
            $bodyText = (string) $res->getBody();
            if ($status < 200 || $status >= 300) {
                throw new RuntimeException("HelloSign download failed: {$status} {$bodyText}");
            }

            return $bodyText;
        } catch (Throwable $err) {
            throw $this->sanitizeError($err, 'HelloSign getSignedDocument failed.');
        }
    }

    /**
     * @param  array<string,string|list<string>|null>  $headers
     * @return array<string,mixed>
     */
    public function processWebhook(array $headers, mixed $body): array
    {
        try {
            $apiKey = $this->requireApiKey();

            if (is_array($body) && isset($body['json']) && is_string($body['json'])) {
                $decoded = json_decode($body['json'], true, 512, JSON_THROW_ON_ERROR);
                if (! is_array($decoded) || array_is_list($decoded)) {
                    throw new RuntimeException('HelloSign webhook body is not an object.');
                }
                $payload = $decoded;
            } elseif (is_array($body) && ! array_is_list($body)) {
                $payload = $body;
            } else {
                throw new RuntimeException('HelloSign webhook body is not an object.');
            }

            $event = is_array($payload['event'] ?? null) ? $payload['event'] : [];
            $eventTime = is_scalar($event['event_time'] ?? null) ? (string) $event['event_time'] : '';
            $eventType = is_scalar($event['event_type'] ?? null) ? (string) $event['event_type'] : '';
            $eventHash = is_scalar($event['event_hash'] ?? null) ? (string) $event['event_hash'] : '';

            if ($eventTime === '' || $eventType === '' || $eventHash === '') {
                throw new RuntimeException('HelloSign webhook missing event_time/event_type/event_hash.');
            }
            if (! self::verifyEventHash($apiKey, $eventTime, $eventType, $eventHash)) {
                throw new RuntimeException('HelloSign webhook signature verification failed.');
            }

            $sigReq = is_array($payload['signature_request'] ?? null) ? $payload['signature_request'] : [];
            $normalized = [
                'type' => self::mapEventType($eventType),
                'signatureRequestId' => is_scalar($sigReq['signature_request_id'] ?? null) ? (string) $sigReq['signature_request_id'] : '',
                'raw' => $payload,
            ];

            $meta = is_array($event['event_metadata'] ?? null) ? $event['event_metadata'] : [];
            $signatures = is_array($sigReq['signatures'] ?? null) ? $sigReq['signatures'] : [];
            $signerEmail = null;
            if (! empty($meta['related_signature_id'])) {
                foreach ($signatures as $sig) {
                    if (is_array($sig) && in_array($sig['status_code'] ?? null, ['signed', 'declined'], true) && is_string($sig['signer_email_address'] ?? null)) {
                        $signerEmail = $sig['signer_email_address'];
                        break;
                    }
                }
            } elseif (is_array($signatures[0] ?? null) && is_string($signatures[0]['signer_email_address'] ?? null)) {
                $signerEmail = $signatures[0]['signer_email_address'];
            }
            if ($signerEmail !== null && $signerEmail !== '') {
                $normalized['signerEmail'] = $signerEmail;
            }

            return $normalized;
        } catch (Throwable $err) {
            throw $this->sanitizeError($err, 'HelloSign processWebhook failed.');
        }
    }

    private function requireApiKey(): string
    {
        $key = $this->config['apiKey'] ?? ($_ENV['HELLOSIGN_API_KEY'] ?? getenv('HELLOSIGN_API_KEY'));
        if (! is_string($key) || $key === '') {
            throw new RuntimeException('HELLOSIGN_API_KEY is not configured for e-signature.');
        }

        return $key;
    }

    private function authHeader(): string
    {
        return 'Basic '.base64_encode($this->requireApiKey().':');
    }

    private function sanitizeError(Throwable $err, string $fallback): RuntimeException
    {
        $apiKey = $this->config['apiKey'] ?? ($_ENV['HELLOSIGN_API_KEY'] ?? getenv('HELLOSIGN_API_KEY'));
        $message = $err->getMessage();
        if (is_string($apiKey) && $apiKey !== '' && str_contains($message, $apiKey)) {
            $message = $fallback;
        }

        return new RuntimeException($message !== '' ? $message : $fallback);
    }

    /**
     * @param  array<string,mixed>  $body
     * @return array<string,mixed>
     */
    private function postJson(string $path, array $body): array
    {
        $res = $this->http->request('POST', $this->apiBase.$path, [
            'http_errors' => false,
            'headers' => [
                'Authorization' => $this->authHeader(),
                'Content-Type' => 'application/json',
            ],
            'body' => json_encode($body, JSON_THROW_ON_ERROR),
        ]);
        $status = $res->getStatusCode();
        $text = (string) $res->getBody();
        if ($status < 200 || $status >= 300) {
            throw new RuntimeException("HelloSign {$path} failed: {$status} {$text}");
        }
        $decoded = json_decode($text, true, 512, JSON_THROW_ON_ERROR);

        return is_array($decoded) ? $decoded : [];
    }

    /**
     * @param  list<array{name:string,contents:string,filename?:string,headers?:array<string,string>}>  $multipart
     * @return array<string,mixed>
     */
    private function postMultipart(string $path, array $multipart): array
    {
        $res = $this->http->request('POST', $this->apiBase.$path, [
            'http_errors' => false,
            'headers' => ['Authorization' => $this->authHeader()],
            'multipart' => $multipart,
        ]);
        $status = $res->getStatusCode();
        $text = (string) $res->getBody();
        if ($status < 200 || $status >= 300) {
            throw new RuntimeException("HelloSign {$path} failed: {$status} {$text}");
        }
        $decoded = json_decode($text, true, 512, JSON_THROW_ON_ERROR);

        return is_array($decoded) ? $decoded : [];
    }

    /**
     * @param  array<string,mixed>  $input
     * @return list<array{name:string,contents:string,filename?:string,headers?:array<string,string>}>
     */
    private function buildSendMultipart(array $input, string $document, string $filename): array
    {
        $title = is_string($input['title'] ?? null) ? $input['title'] : '';
        $parts = [
            ['name' => 'title', 'contents' => $title],
            ['name' => 'subject', 'contents' => $title],
        ];
        if (is_string($input['message'] ?? null) && $input['message'] !== '') {
            $parts[] = ['name' => 'message', 'contents' => $input['message']];
        }
        $signers = is_array($input['signers'] ?? null) ? array_values($input['signers']) : [];
        foreach ($signers as $idx => $signer) {
            if (! is_array($signer)) {
                continue;
            }
            $parts[] = ['name' => "signers[{$idx}][name]", 'contents' => is_string($signer['name'] ?? null) ? $signer['name'] : ''];
            $parts[] = ['name' => "signers[{$idx}][email_address]", 'contents' => is_string($signer['email'] ?? null) ? $signer['email'] : ''];
            if (is_string($signer['role'] ?? null) && $signer['role'] !== '') {
                $parts[] = ['name' => "signers[{$idx}][role]", 'contents' => $signer['role']];
            }
        }
        $ccs = is_array($input['ccs'] ?? null) ? array_values($input['ccs']) : [];
        foreach ($ccs as $idx => $cc) {
            if (is_string($cc)) {
                $parts[] = ['name' => "cc_email_addresses[{$idx}]", 'contents' => $cc];
            }
        }
        $parts[] = [
            'name' => 'file[0]',
            'contents' => $document,
            'filename' => $filename,
            'headers' => ['Content-Type' => 'application/octet-stream'],
        ];

        return $parts;
    }

    /**
     * @param  array<string,mixed>  $input
     * @return array<string,mixed>
     */
    private function buildSendUrlJson(array $input, string $url): array
    {
        $signers = [];
        foreach (is_array($input['signers'] ?? null) ? $input['signers'] : [] as $s) {
            if (! is_array($s)) {
                continue;
            }
            $entry = [
                'name' => is_string($s['name'] ?? null) ? $s['name'] : '',
                'email_address' => is_string($s['email'] ?? null) ? $s['email'] : '',
            ];
            if (is_string($s['role'] ?? null) && $s['role'] !== '') {
                $entry['role'] = $s['role'];
            }
            $signers[] = $entry;
        }
        $body = [
            'title' => is_string($input['title'] ?? null) ? $input['title'] : '',
            'subject' => is_string($input['title'] ?? null) ? $input['title'] : '',
            'signers' => $signers,
            'file_url' => [$url],
        ];
        if (array_key_exists('message', $input) && $input['message'] !== null) {
            $body['message'] = $input['message'];
        }
        if (array_key_exists('ccs', $input) && $input['ccs'] !== null) {
            $body['cc_email_addresses'] = $input['ccs'];
        }

        return $body;
    }

    /**
     * @param  array<string,mixed>  $input
     * @param  array<string,mixed>|null  $prefill
     * @return array<string,mixed>
     */
    private function buildSendTemplateJson(array $input, string $templateId, ?array $prefill): array
    {
        $signers = [];
        $idx = 0;
        foreach (is_array($input['signers'] ?? null) ? $input['signers'] : [] as $s) {
            if (! is_array($s)) {
                continue;
            }
            $role = is_string($s['role'] ?? null) && $s['role'] !== '' ? $s['role'] : 'Signer '.($idx + 1);
            $signers[] = [
                'name' => is_string($s['name'] ?? null) ? $s['name'] : '',
                'email_address' => is_string($s['email'] ?? null) ? $s['email'] : '',
                'role' => $role,
            ];
            $idx++;
        }
        $body = [
            'template_ids' => [$templateId],
            'title' => is_string($input['title'] ?? null) ? $input['title'] : '',
            'subject' => is_string($input['title'] ?? null) ? $input['title'] : '',
            'signers' => $signers,
        ];
        if (array_key_exists('message', $input) && $input['message'] !== null) {
            $body['message'] = $input['message'];
        }
        if (array_key_exists('ccs', $input) && $input['ccs'] !== null) {
            $body['cc_email_addresses'] = $input['ccs'];
        }
        if ($prefill !== null) {
            $fields = [];
            foreach ($prefill as $name => $value) {
                $fields[] = ['name' => (string) $name, 'value' => $value];
            }
            $body['custom_fields'] = $fields;
        }

        return $body;
    }

    private static function mapSignerStatus(?string $code): string
    {
        return match ($code) {
            'signed' => 'signed',
            'declined', 'on_hold' => 'declined',
            'expired' => 'expired',
            default => 'pending',
        };
    }

    /** @param array<string,mixed> $raw */
    private static function mapAggregateStatus(array $raw): string
    {
        if (! empty($raw['is_declined'])) {
            return 'declined';
        }
        if (! empty($raw['is_complete'])) {
            return 'signed';
        }
        if (! empty($raw['has_error'])) {
            return 'cancelled';
        }

        return 'awaiting_signatures';
    }

    /**
     * @param  array<string,mixed>  $raw
     * @return array<string,mixed>
     */
    private static function normalizeSignatureRequest(array $raw): array
    {
        $signers = [];
        $signedAts = [];
        foreach (is_array($raw['signatures'] ?? null) ? $raw['signatures'] : [] as $s) {
            if (! is_array($s)) {
                continue;
            }
            $entry = [
                'name' => is_string($s['signer_name'] ?? null) ? $s['signer_name'] : '',
                'email' => is_string($s['signer_email_address'] ?? null) ? $s['signer_email_address'] : '',
                'status' => self::mapSignerStatus(is_string($s['status_code'] ?? null) ? $s['status_code'] : null),
            ];
            if (is_string($s['signer_role'] ?? null) && $s['signer_role'] !== '') {
                $entry['role'] = $s['signer_role'];
            }
            if ((is_int($s['signed_at'] ?? null) || is_float($s['signed_at'] ?? null)) && abs(((float) $s['signed_at']) * 1000.0) <= 8.64e15) {
                $iso = gmdate('Y-m-d\TH:i:s.000\Z', (int) $s['signed_at']);
                $entry['signedAt'] = $iso;
                $signedAts[] = $iso;
            }
            $signers[] = $entry;
        }
        sort($signedAts);
        $status = self::mapAggregateStatus($raw);
        $result = [
            'id' => is_string($raw['signature_request_id'] ?? null) ? $raw['signature_request_id'] : '',
            'status' => $status,
            'signers' => $signers,
        ];
        if ($status === 'signed' && $signedAts !== []) {
            $result['signedAt'] = $signedAts[count($signedAts) - 1];
        }

        return $result;
    }

    private static function mapEventType(string $eventType): string
    {
        return match ($eventType) {
            'signature_request_signed' => 'signature_request_signed',
            'signature_request_all_signed' => 'signature_request_all_signed',
            'signature_request_declined' => 'signature_request_declined',
            'signature_request_canceled', 'signature_request_cancelled' => 'signature_request_cancelled',
            'signature_request_expired' => 'signature_request_expired',
            default => 'unknown',
        };
    }

    private static function verifyEventHash(string $apiKey, string $eventTime, string $eventType, string $providedHash): bool
    {
        $expected = hash_hmac('sha256', $eventTime.$eventType, $apiKey);
        if (strlen($expected) !== strlen($providedHash)) {
            return false;
        }
        $expectedBin = hex2bin($expected);
        $providedBin = @hex2bin($providedHash);
        if ($expectedBin === false || $providedBin === false || strlen($expectedBin) !== strlen($providedBin)) {
            return false;
        }

        return hash_equals($expectedBin, $providedBin);
    }
}
