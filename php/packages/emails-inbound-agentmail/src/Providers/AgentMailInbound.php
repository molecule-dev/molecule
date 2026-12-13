<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use DateTimeImmutable;
use DateTimeZone;
use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use JsonException;
use Molecule\Core\ConfigurationError;
use Psr\Http\Message\ResponseInterface;
use RuntimeException;
use stdClass;

/**
 * AgentMail inbound-email provider implementation.
 */
final class AgentMailInbound
{
    private const string INBOUND_EVENT_PREFIX = 'message.received';

    private const int INBOX_MEMO_LIMIT = 1000;

    /** @var array<string,mixed> */
    private readonly array $config;

    private readonly ClientInterface $http;

    /** @var (Closure():int)|null */
    private readonly ?Closure $clock;

    /** @var array<string,string> */
    private array $inboxByEmailId = [];

    /**
     * @param  array{
     *   apiKey?:?string,
     *   webhookSecret?:?string,
     *   inboxId?:?string,
     *   baseUrl?:?string,
     *   replayWindowSeconds?:int|string|null,
     *   now?:Closure():int
     * }  $config
     */
    public function __construct(array $config = [], ?ClientInterface $http = null)
    {
        $this->config = $config;
        $this->http = $http ?? new Client;
        $this->clock = $config['now'] ?? null;
    }

    /**
     * @return list<array{key:string,description:string,helpUrl?:string,required:bool,example?:string,default?:string}>
     */
    public static function secretDefinitions(): array
    {
        return [
            [
                'key' => 'AGENTMAIL_API_KEY',
                'description' => "AgentMail API key \u{2014} AgentMail console \u{2192} create an account and generate an API key from the dashboard.",
                'helpUrl' => 'https://console.agentmail.to',
                'required' => true,
                'example' => 'am_...',
            ],
            [
                'key' => 'AGENTMAIL_WEBHOOK_SECRET',
                'description' => "AgentMail webhook signing secret \u{2014} The `secret` returned when the webhook is created (also readable from the console); verifies inbound webhook signatures.",
                'helpUrl' => 'https://docs.agentmail.to/webhook-verification',
                'required' => true,
                'example' => 'whsec_...',
            ],
            [
                'key' => 'AGENTMAIL_INBOX_ID',
                'description' => "AgentMail inbox ID \u{2014} The `inbox_id` of the inbox that receives mail; when set, webhooks for other inboxes are rejected and replies are sent from this inbox.",
                'helpUrl' => 'https://docs.agentmail.to/api-reference/inboxes/create',
                'required' => false,
            ],
            [
                'key' => 'AGENTMAIL_BASE_URL',
                'description' => "AgentMail API base URL \u{2014} Only set for a regional endpoint (EU: https://api.agentmail.eu); the default is fine.",
                'required' => false,
                'example' => 'https://api.agentmail.to',
                'default' => 'https://api.agentmail.to',
            ],
            [
                'key' => 'AGENTMAIL_INBOUND_REPLAY_WINDOW_SECONDS',
                'description' => "AgentMail inbound replay window \u{2014} Max age (seconds) of accepted inbound webhook signatures \u{2014} replay protection; the default is fine.",
                'required' => false,
                'example' => '300',
            ],
        ];
    }

    public function resetInboxMemo(): void
    {
        $this->inboxByEmailId = [];
    }

    public static function messagePath(string $inboxId, string $messageId): string
    {
        return '/v0/inboxes/'.AgentMailInboundUtilities::encodeUriComponent($inboxId)
            .'/messages/'.AgentMailInboundUtilities::encodeUriComponent($messageId);
    }

    /**
     * @param  array<string,string|list<string>|null>  $headers
     */
    public function verifySignature(array $headers, string $body): bool
    {
        $secret = $this->getWebhookSecret();

        $id = AgentMailInboundUtilities::getHeader($headers, 'svix-id')
            ?? AgentMailInboundUtilities::getHeader($headers, 'webhook-id');
        $timestamp = AgentMailInboundUtilities::getHeader($headers, 'svix-timestamp')
            ?? AgentMailInboundUtilities::getHeader($headers, 'webhook-timestamp');
        $signatureHeader = AgentMailInboundUtilities::getHeader($headers, 'svix-signature')
            ?? AgentMailInboundUtilities::getHeader($headers, 'webhook-signature');

        if ($id === null || $id === '' || $timestamp === null || $timestamp === '' || $signatureHeader === null || $signatureHeader === '') {
            return false;
        }

        if (preg_match('/^\d+$/u', $timestamp) !== 1) {
            return false;
        }

        $ts = (int) $timestamp;
        $nowSeconds = intdiv($this->nowMs(), 1000);
        if (abs($nowSeconds - $ts) > $this->getReplayWindowSeconds()) {
            return false;
        }

        $key = AgentMailInboundUtilities::decodeWebhookSecret($secret);
        if ($key === '') {
            return false;
        }

        $signedContent = AgentMailInboundUtilities::buildSignedContent($id, $timestamp, $body);
        $expected = base64_encode(hash_hmac('sha256', $signedContent, $key, true));

        foreach (AgentMailInboundUtilities::parseSignatureHeader($signatureHeader) as $candidate) {
            if (AgentMailInboundUtilities::safeEqualBase64($expected, $candidate)) {
                return true;
            }
        }

        return false;
    }

    /**
     * @param  array<string,string|list<string>|null>  $headers
     * @param  string|array<mixed>  $body
     * @return array<string,mixed>
     */
    public function parseWebhookPayload(array $headers, string|array $body): array
    {
        if (is_string($body)) {
            try {
                $rawDecoded = json_decode($body, false, 512, JSON_THROW_ON_ERROR);
            } catch (JsonException $error) {
                throw new RuntimeException('AgentMail webhook body is not valid JSON.', 0, $error);
            }
            if (! $rawDecoded instanceof stdClass) {
                throw new RuntimeException('AgentMail webhook payload is not a JSON object.');
            }
            /** @var array<string,mixed> $parsed */
            $parsed = json_decode($body, true, 512, JSON_THROW_ON_ERROR);
        } else {
            if ($body !== [] && array_is_list($body)) {
                throw new RuntimeException('AgentMail webhook payload is not a JSON object.');
            }
            $parsed = $body;
        }

        $event = $this->asInboundEvent($parsed);
        /** @var array<string,mixed> $message */
        $message = $event['message'];

        /** @var string $inboxId */
        $inboxId = $message['inbox_id'];
        /** @var string $rawMessageId */
        $rawMessageId = $message['message_id'];

        $configuredInboxId = $this->getConfiguredInboxId();
        if ($configuredInboxId !== null && $inboxId !== $configuredInboxId) {
            throw new RuntimeException(
                "AgentMail webhook is for inbox \"{$inboxId}\", not the configured AGENTMAIL_INBOX_ID \u{2014} "
                .'scope the webhook to this inbox (inbox_ids on the webhook) or unset AGENTMAIL_INBOX_ID.',
            );
        }

        if (! is_string($message['text'] ?? null) && ! is_string($message['html'] ?? null)) {
            $full = $this->getMessage($inboxId, $rawMessageId);
            $message = array_merge($message, $full, [
                'inbox_id' => $inboxId,
                'message_id' => $rawMessageId,
            ]);
        }

        $fromList = AgentMailInboundUtilities::normalizeAddressList($message['from'] ?? $message['from_'] ?? null);
        $from = $fromList[0] ?? '';
        $subject = is_string($message['subject'] ?? null) ? $message['subject'] : '';
        $messageId = AgentMailInboundUtilities::unwrapMessageId($rawMessageId);

        $email = [
            'id' => $rawMessageId,
            'from' => $from,
            'to' => AgentMailInboundUtilities::normalizeAddressList($message['to'] ?? null),
            'subject' => $subject,
            'headers' => AgentMailInboundUtilities::lowercaseHeaderMap($message['headers'] ?? null),
            'receivedAt' => AgentMailInboundUtilities::parseTimestamp($message['timestamp'] ?? null)
                ?? AgentMailInboundUtilities::parseTimestamp($message['created_at'] ?? null)
                ?? $this->nowDateTime(),
        ];

        $cc = AgentMailInboundUtilities::normalizeAddressList($message['cc'] ?? null);
        if ($cc !== []) {
            $email['cc'] = $cc;
        }

        if (is_string($message['text'] ?? null)) {
            $email['textBody'] = $message['text'];
        }
        if (is_string($message['html'] ?? null)) {
            $email['htmlBody'] = $message['html'];
        }

        $attachments = $this->fetchAttachments($message, $inboxId, $rawMessageId);
        if ($attachments !== []) {
            $email['attachments'] = $attachments;
        }

        if ($messageId !== null && $messageId !== '') {
            $email['messageId'] = $messageId;
        }

        $inReplyTo = AgentMailInboundUtilities::unwrapMessageId($message['in_reply_to'] ?? null);
        if ($inReplyTo !== null && $inReplyTo !== '') {
            $email['inReplyTo'] = $inReplyTo;
        }

        $references = [];
        foreach (AgentMailInboundUtilities::normalizeAddressList($message['references'] ?? null) as $ref) {
            $unwrapped = AgentMailInboundUtilities::unwrapMessageId($ref);
            if ($unwrapped !== null && $unwrapped !== '') {
                $references[] = $unwrapped;
            }
        }
        if ($references !== []) {
            $email['references'] = $references;
        }

        $this->rememberInbox($rawMessageId, $inboxId);

        return $email;
    }

    /**
     * @param  array<string,mixed>  $email
     * @param  array<string,mixed>  $reply
     * @return array{id:string}
     */
    public function replyTo(array $email, array $reply): array
    {
        $emailId = is_string($email['id'] ?? null) ? $email['id'] : '';
        $inboxId = $this->resolveInboxId($emailId);

        $request = [];
        if (is_string($email['from'] ?? null) && $email['from'] !== '') {
            $request['to'] = $email['from'];
        }
        if (array_key_exists('textBody', $reply) && $reply['textBody'] !== null) {
            $request['text'] = (string) $reply['textBody'];
        }
        if (array_key_exists('htmlBody', $reply) && $reply['htmlBody'] !== null) {
            $request['html'] = (string) $reply['htmlBody'];
        }
        if (is_array($reply['headers'] ?? null) && $reply['headers'] !== []) {
            $request['headers'] = $reply['headers'];
        }
        if (is_array($reply['attachments'] ?? null) && $reply['attachments'] !== []) {
            $attachments = [];
            foreach ($reply['attachments'] as $a) {
                if (! is_array($a)) {
                    continue;
                }
                $entry = [
                    'filename' => (string) ($a['name'] ?? ''),
                    'content_type' => (string) ($a['contentType'] ?? 'application/octet-stream'),
                    'content' => (string) ($a['contentBase64'] ?? ''),
                ];
                if (isset($a['contentId']) && is_string($a['contentId'])) {
                    $entry['content_id'] = $a['contentId'];
                    $entry['content_disposition'] = 'inline';
                }
                $attachments[] = $entry;
            }
            if ($attachments !== []) {
                $request['attachments'] = $attachments;
            }
        }

        $result = $this->replyToMessage($inboxId, $emailId, $request);

        return ['id' => is_string($result['message_id'] ?? null) ? $result['message_id'] : ''];
    }

    public function supportsReply(): bool
    {
        return true;
    }

    /**
     * @return array<string,mixed>
     */
    public function getMessage(string $inboxId, string $messageId): array
    {
        return $this->agentMailRequest('GET', self::messagePath($inboxId, $messageId));
    }

    /**
     * @return array<string,mixed>
     */
    public function getAttachmentDownload(string $inboxId, string $messageId, string $attachmentId): array
    {
        return $this->agentMailRequest(
            'GET',
            self::messagePath($inboxId, $messageId).'/attachments/'.AgentMailInboundUtilities::encodeUriComponent($attachmentId),
        );
    }

    /**
     * @return array{meta:array<string,mixed>,content:string}
     */
    public function downloadAttachment(string $inboxId, string $messageId, string $attachmentId): array
    {
        $meta = $this->getAttachmentDownload($inboxId, $messageId, $attachmentId);
        if (! is_string($meta['download_url'] ?? null) || $meta['download_url'] === '') {
            throw new RuntimeException(
                "AgentMail returned no download_url for attachment {$attachmentId} of message {$messageId}.",
            );
        }

        $response = $this->http->request('GET', $meta['download_url'], [
            'http_errors' => false,
            'timeout' => AgentMailInboundUtilities::ATTACHMENT_DOWNLOAD_TIMEOUT_MS / 1000,
        ]);

        $status = $response->getStatusCode();
        if ($status < 200 || $status >= 300) {
            throw new AgentMailInboundApiError(
                "AgentMail attachment download for {$attachmentId} failed with HTTP {$status}.",
                [
                    'statusCode' => $status,
                    'retryAfterSeconds' => AgentMailInboundUtilities::parseRetryAfterSeconds(
                        $response->getHeaderLine('retry-after') ?: null,
                        $this->nowMs(),
                    ),
                ],
            );
        }

        return [
            'meta' => $meta,
            'content' => (string) $response->getBody(),
        ];
    }

    /**
     * @param  array<string,mixed>  $body
     * @return array<string,mixed>
     */
    public function replyToMessage(string $inboxId, string $messageId, array $body): array
    {
        return $this->agentMailRequest('POST', self::messagePath($inboxId, $messageId).'/reply', $body);
    }

    /**
     * @param  array<string,mixed>|null  $body
     * @return array<string,mixed>
     */
    private function agentMailRequest(string $method, string $path, ?array $body = null): array
    {
        $apiKey = $this->getApiKey();
        $headers = [
            'Authorization' => 'Bearer '.$apiKey,
            'Accept' => 'application/json',
        ];
        $options = [
            'http_errors' => false,
            'headers' => $headers,
            'timeout' => AgentMailInboundUtilities::API_REQUEST_TIMEOUT_MS / 1000,
        ];
        if ($body !== null) {
            $options['headers']['Content-Type'] = 'application/json';
            $options['body'] = json_encode($body === [] ? new stdClass : $body, JSON_THROW_ON_ERROR);
        }

        $response = $this->http->request($method, $this->getBaseUrl().$path, $options);
        $status = $response->getStatusCode();
        if ($status < 200 || $status >= 300) {
            throw $this->toApiError($response, $method, $path);
        }

        $decoded = json_decode((string) $response->getBody(), true, 512, JSON_THROW_ON_ERROR);

        return is_array($decoded) ? $decoded : [];
    }

    private function toApiError(ResponseInterface $response, string $method, string $path): AgentMailInboundApiError
    {
        $text = (string) $response->getBody();
        $envelope = [];
        try {
            $parsed = json_decode($text, false, 512, JSON_THROW_ON_ERROR);
            if ($parsed instanceof stdClass) {
                $envelope = (array) $parsed;
            }
        } catch (JsonException) {
            // Bare text error body (e.g. HTTP 413) — fall through to snippet below.
        }

        $code = is_string($envelope['code'] ?? null) ? $envelope['code'] : null;
        $errorName = is_string($envelope['name'] ?? null) ? $envelope['name'] : null;
        $fix = is_string($envelope['fix'] ?? null) ? $envelope['fix'] : null;

        if (is_string($envelope['message'] ?? null) && $envelope['message'] !== '') {
            $detail = $envelope['message'];
        } else {
            $snippet = substr(trim($text), 0, 200);
            $detail = $snippet !== '' ? $snippet : ($response->getReasonPhrase() !== '' ? $response->getReasonPhrase() : 'no response body');
        }

        $status = $response->getStatusCode();
        $message = "AgentMail {$method} {$path} failed with HTTP {$status}"
            .($code !== null && $code !== '' ? " ({$code})" : '')
            .": {$detail}"
            .($fix !== null && $fix !== '' ? " {$fix}" : '');

        return new AgentMailInboundApiError($message, [
            'statusCode' => $status,
            'code' => $code,
            'errorName' => $errorName,
            'fix' => $fix,
            'retryAfterSeconds' => AgentMailInboundUtilities::parseRetryAfterSeconds(
                $response->getHeaderLine('retry-after') ?: null,
                $this->nowMs(),
            ),
        ]);
    }

    /**
     * @param  array<mixed>  $parsed
     * @return array{event_type:string,message:array<string,mixed>,event_id?:string,type?:string}
     */
    private function asInboundEvent(array $parsed): array
    {
        $eventType = $parsed['event_type'] ?? null;
        if (! is_string($eventType) || $eventType === '') {
            throw new RuntimeException('AgentMail webhook payload has no `event_type`.');
        }
        if (! str_starts_with($eventType, self::INBOUND_EVENT_PREFIX)) {
            throw new RuntimeException(
                "AgentMail event \"{$eventType}\" is not an inbound message \u{2014} register this webhook URL for "
                .'`message.received` (and, if wanted, its .spam/.blocked/.unauthenticated variants) only.',
            );
        }

        $message = $parsed['message'] ?? null;
        if (
            ! is_array($message)
            || ($message !== [] && array_is_list($message))
            || ! is_string($message['inbox_id'] ?? null)
            || $message['inbox_id'] === ''
            || ! is_string($message['message_id'] ?? null)
            || $message['message_id'] === ''
        ) {
            throw new RuntimeException(
                'AgentMail webhook payload has no `message` with string `inbox_id` and `message_id`.',
            );
        }

        /** @var array<string,mixed> $typedMessage */
        $typedMessage = $message;
        $event = ['event_type' => $eventType, 'message' => $typedMessage];
        if (is_string($parsed['event_id'] ?? null)) {
            $event['event_id'] = $parsed['event_id'];
        }
        if (is_string($parsed['type'] ?? null)) {
            $event['type'] = $parsed['type'];
        }

        return $event;
    }

    /**
     * @param  array<string,mixed>  $message
     * @return list<array<string,mixed>>
     */
    private function fetchAttachments(array $message, string $inboxId, string $messageId): array
    {
        $out = [];
        $metas = is_array($message['attachments'] ?? null) && array_is_list($message['attachments'])
            ? $message['attachments']
            : [];

        foreach ($metas as $meta) {
            if (
                ! is_array($meta)
                || ($meta !== [] && array_is_list($meta))
                || ! is_string($meta['attachment_id'] ?? null)
                || $meta['attachment_id'] === ''
            ) {
                continue;
            }
            /** @var array<string,mixed> $typedMeta */
            $typedMeta = $meta;
            $attachmentId = (string) $typedMeta['attachment_id'];
            $downloaded = $this->downloadAttachment($inboxId, $messageId, $attachmentId);
            $out[] = self::toInboundAttachment($typedMeta, base64_encode($downloaded['content']));
        }

        return $out;
    }

    /**
     * @param  array<string,mixed>  $meta
     * @return array<string,mixed>
     */
    private static function toInboundAttachment(array $meta, string $contentBase64): array
    {
        $attachment = [
            'name' => is_string($meta['filename'] ?? null) && $meta['filename'] !== ''
                ? $meta['filename']
                : (string) $meta['attachment_id'],
            'contentType' => is_string($meta['content_type'] ?? null) && $meta['content_type'] !== ''
                ? $meta['content_type']
                : 'application/octet-stream',
            'contentBase64' => $contentBase64,
        ];
        if ((is_int($meta['size'] ?? null) || is_float($meta['size'] ?? null)) && is_finite((float) $meta['size'])) {
            $attachment['sizeBytes'] = $meta['size'];
        }
        if (is_string($meta['content_id'] ?? null) && $meta['content_id'] !== '') {
            $attachment['contentId'] = $meta['content_id'];
        }

        return $attachment;
    }

    private function rememberInbox(string $emailId, string $inboxId): void
    {
        if (! array_key_exists($emailId, $this->inboxByEmailId) && count($this->inboxByEmailId) >= self::INBOX_MEMO_LIMIT) {
            unset($this->inboxByEmailId[array_key_first($this->inboxByEmailId)]);
        }
        $this->inboxByEmailId[$emailId] = $inboxId;
    }

    private function resolveInboxId(string $emailId): string
    {
        $inboxId = $this->getConfiguredInboxId() ?? ($this->inboxByEmailId[$emailId] ?? null);
        if ($inboxId === null || $inboxId === '') {
            throw new RuntimeException(
                "Cannot reply to AgentMail message {$emailId}: its inbox is unknown in this process. "
                .'Set AGENTMAIL_INBOX_ID to the inbox_id that receives mail (required for replies sent from a later request or after a restart).',
            );
        }

        return $inboxId;
    }

    private function getApiKey(): string
    {
        $apiKey = $this->resolveSetting('apiKey', 'AGENTMAIL_API_KEY');
        if ($apiKey === null || $apiKey === '') {
            throw self::configNotConfiguredError('AGENTMAIL_API_KEY', 'inbound email');
        }

        return $apiKey;
    }

    private function getWebhookSecret(): string
    {
        $secret = $this->resolveSetting('webhookSecret', 'AGENTMAIL_WEBHOOK_SECRET');
        if ($secret === null || $secret === '') {
            throw self::configNotConfiguredError('AGENTMAIL_WEBHOOK_SECRET', 'inbound email');
        }

        return $secret;
    }

    private function getBaseUrl(): string
    {
        $raw = $this->resolveSetting('baseUrl', 'AGENTMAIL_BASE_URL');
        $trimmed = $raw !== null ? trim($raw) : '';
        $base = $trimmed !== '' ? $trimmed : AgentMailInboundUtilities::DEFAULT_BASE_URL;

        return rtrim($base, '/');
    }

    private function getConfiguredInboxId(): ?string
    {
        $raw = $this->resolveSetting('inboxId', 'AGENTMAIL_INBOX_ID');
        if ($raw === null) {
            return null;
        }
        $trimmed = trim($raw);

        return $trimmed !== '' ? $trimmed : null;
    }

    private function getReplayWindowSeconds(): int
    {
        $raw = $this->resolveSetting('replayWindowSeconds', 'AGENTMAIL_INBOUND_REPLAY_WINDOW_SECONDS');
        if ($raw === null || $raw === '') {
            return AgentMailInboundUtilities::DEFAULT_REPLAY_WINDOW_SECONDS;
        }
        if (preg_match('/^\s*([+-]?\d+)/', $raw, $match) !== 1) {
            return AgentMailInboundUtilities::DEFAULT_REPLAY_WINDOW_SECONDS;
        }
        $parsed = (int) $match[1];

        return $parsed > 0 ? $parsed : AgentMailInboundUtilities::DEFAULT_REPLAY_WINDOW_SECONDS;
    }

    private function resolveSetting(string $configKey, string $envKey): ?string
    {
        if (array_key_exists($configKey, $this->config) && $this->config[$configKey] !== null) {
            $value = $this->config[$configKey];

            return is_scalar($value) ? (string) $value : null;
        }

        $envVal = $_ENV[$envKey] ?? getenv($envKey);

        return is_string($envVal) ? $envVal : null;
    }

    private static function configNotConfiguredError(string $key, string $capability): ConfigurationError
    {
        $def = null;
        foreach (self::secretDefinitions() as $definition) {
            if ($definition['key'] === $key) {
                $def = $definition;
                break;
            }
        }

        $parts = array_filter([
            $key." is not set \u{2014} {$capability} is disabled.",
            $def['description'] ?? null,
            empty($def['helpUrl']) ? null : 'Get it at '.$def['helpUrl'].' and add it to api/.env.',
        ]);

        return new ConfigurationError(implode(' ', $parts));
    }

    private function nowMs(): int
    {
        return $this->clock !== null ? ($this->clock)() : (int) floor(microtime(true) * 1000);
    }

    private function nowDateTime(): DateTimeImmutable
    {
        $ms = $this->nowMs();
        $seconds = intdiv($ms, 1000);
        $micros = ($ms % 1000) * 1000;
        if ($micros < 0) {
            $seconds -= 1;
            $micros += 1_000_000;
        }

        $dt = DateTimeImmutable::createFromFormat('U u', sprintf('%d %06d', $seconds, $micros), new DateTimeZone('UTC'));

        return $dt !== false ? $dt : new DateTimeImmutable('now', new DateTimeZone('UTC'));
    }
}
