<?php

declare(strict_types=1);

namespace Molecule\Providers;

use DateTimeImmutable;
use DateTimeZone;
use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use JsonException;
use RuntimeException;
use stdClass;
use Throwable;
use TypeError;

final readonly class MessengerChannel
{
    private const string DEFAULT_API_BASE_URL = 'https://graph.facebook.com';

    private const string DEFAULT_API_VERSION = 'v22.0';

    private const int DEFAULT_TIMEOUT_MS = 10000;

    private const int MAX_TEMPLATE_BUTTONS = 3;

    private const string SIGNATURE_HEADER = 'x-hub-signature-256';

    public string $name;

    private ?string $pageAccessToken;

    private ?string $appSecret;

    private string $apiBaseUrl;

    private string $apiVersion;

    private int $timeoutMs;

    private string $defaultMessagingType;

    /**
     * @param  array{pageAccessToken?:?string,appSecret?:?string,apiBaseUrl?:?string,apiVersion?:?string,timeoutMs?:?int,defaultMessagingType?:?string}  $config
     */
    public function __construct(
        #[\SensitiveParameter] array $config = [],
        private ClientInterface $client = new Client,
    ) {
        $this->name = 'messenger';
        $this->pageAccessToken = is_string($config['pageAccessToken'] ?? null)
            ? $config['pageAccessToken']
            : self::env('CHANNEL_MESSENGER_PAGE_ACCESS_TOKEN');
        $this->appSecret = is_string($config['appSecret'] ?? null)
            ? $config['appSecret']
            : self::env('CHANNEL_MESSENGER_APP_SECRET');
        $base = is_string($config['apiBaseUrl'] ?? null) ? $config['apiBaseUrl'] : self::DEFAULT_API_BASE_URL;
        $this->apiBaseUrl = rtrim($base, '/');
        $this->apiVersion = is_string($config['apiVersion'] ?? null) ? $config['apiVersion'] : self::DEFAULT_API_VERSION;
        $this->timeoutMs = is_int($config['timeoutMs'] ?? null) ? $config['timeoutMs'] : self::DEFAULT_TIMEOUT_MS;
        $this->defaultMessagingType = is_string($config['defaultMessagingType'] ?? null)
            ? $config['defaultMessagingType']
            : 'RESPONSE';
    }

    /**
     * @param  array<string,mixed>  $message
     * @return array{messageId:string,deliveredAt:string}
     */
    public function sendMessage(string $to, array $message): array
    {
        if ($to === '') {
            throw new RuntimeException('Messenger recipient (PSID) is required.');
        }
        if ($this->pageAccessToken === null || $this->pageAccessToken === '') {
            throw new RuntimeException('Messenger page access token is not configured.');
        }

        $body = self::buildRequestBody($to, $message, $this->defaultMessagingType);
        $result = $this->callSendApi($body);

        return [
            'messageId' => is_string($result['message_id'] ?? null) ? $result['message_id'] : '',
            'deliveredAt' => self::formatNow(),
        ];
    }

    /**
     * @param  array<string,string>  $headers
     */
    public function verifyWebhookSignature(array $headers, string $body): bool
    {
        if ($this->appSecret === null || $this->appSecret === '') {
            return false;
        }

        $provided = self::lookupHeader($headers, self::SIGNATURE_HEADER);
        if ($provided === null || $provided === '') {
            return false;
        }

        if (preg_match('/^sha256=([0-9a-fA-F]+)$/D', trim($provided), $matches) !== 1) {
            return false;
        }

        $providedDigest = strtolower($matches[1]);
        $computed = hash_hmac('sha256', $body, $this->appSecret);

        return hash_equals($computed, $providedDigest);
    }

    /**
     * @return array<string,mixed>
     */
    public function parseInbound(mixed $payload): array
    {
        if (! self::isPlainObject($payload)) {
            throw new RuntimeException('Messenger inbound payload is not an object.');
        }

        $envelope = self::toArray($payload);
        $entries = $envelope['entry'] ?? null;
        $entry = is_array($entries) && array_key_exists(0, $entries) ? $entries[0] : null;
        $messagingList = is_array($entry) ? ($entry['messaging'] ?? null) : null;
        $messaging = is_array($messagingList) && array_key_exists(0, $messagingList) ? $messagingList[0] : null;

        if (! self::isObjectLike($messaging)) {
            throw new RuntimeException('Messenger inbound payload has no messaging entries.');
        }

        return self::inboundFromMessaging(self::toArray($messaging), $payload);
    }

    /**
     * @return array{text:bool,buttons:bool,attachments:bool,threads:bool,signedWebhooks:bool}
     */
    public function listSupportedFeatures(): array
    {
        return [
            'text' => true,
            'buttons' => true,
            'attachments' => true,
            'threads' => false,
            'signedWebhooks' => true,
        ];
    }

    /**
     * @param  array<string,mixed>  $body
     * @return array<string,mixed>
     */
    private function callSendApi(array $body): array
    {
        $url = sprintf(
            '%s/%s/me/messages?access_token=%s',
            $this->apiBaseUrl,
            $this->apiVersion,
            self::encodeUriComponent((string) $this->pageAccessToken),
        );
        $encodedBody = json_encode($body, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);

        try {
            $response = $this->client->request('POST', $url, [
                'headers' => ['Content-Type' => 'application/json'],
                'body' => $encodedBody,
                'timeout' => $this->timeoutMs / 1000,
                'allow_redirects' => false,
                'http_errors' => false,
            ]);
        } catch (Throwable $error) {
            throw new RuntimeException(sprintf('Messenger channel request failed (%s).', self::errorType($error)));
        }

        $status = $response->getStatusCode();
        if ($status < 200 || $status >= 300) {
            throw new RuntimeException(sprintf('Messenger channel request returned HTTP %d.', $status));
        }

        $rawBody = (string) $response->getBody();
        try {
            $decoded = json_decode($rawBody, false, 512, JSON_THROW_ON_ERROR);
        } catch (JsonException) {
            throw new RuntimeException('Messenger channel returned invalid JSON.');
        }

        if (! ($decoded instanceof stdClass)) {
            throw new TypeError('Messenger channel returned an invalid response.');
        }

        if (property_exists($decoded, 'error') && self::isJsTruthy($decoded->error)) {
            throw new RuntimeException('Messenger rejected the message.');
        }

        return self::toArray($decoded);
    }

    /**
     * @param  array<string,mixed>  $message
     * @return array<string,mixed>
     */
    private static function buildRequestBody(string $to, array $message, string $defaultMessagingType): array
    {
        return [
            'recipient' => ['id' => $to],
            'messaging_type' => $defaultMessagingType,
            'message' => self::buildMessagePart($message),
        ];
    }

    /**
     * @param  array<string,mixed>  $message
     * @return array<string,mixed>|stdClass
     */
    private static function buildMessagePart(array $message): array|stdClass
    {
        $buttons = is_array($message['buttons'] ?? null) ? array_values($message['buttons']) : [];
        $attachments = is_array($message['attachments'] ?? null) ? array_values($message['attachments']) : [];

        if (($message['kind'] ?? null) === 'media' && count($attachments) > 0 && is_array($attachments[0])) {
            $first = $attachments[0];
            $hasUrl = is_string($first['url'] ?? null) && $first['url'] !== '';

            return [
                'attachment' => [
                    'type' => self::pickAttachmentType($first),
                    'payload' => $hasUrl ? ['url' => $first['url'], 'is_reusable' => false] : new stdClass,
                ],
            ];
        }

        if (($message['kind'] ?? null) === 'rich' && count($buttons) > 0) {
            if (count($buttons) <= self::MAX_TEMPLATE_BUTTONS) {
                $templateButtons = [];
                foreach ($buttons as $btn) {
                    if (! is_array($btn)) {
                        continue;
                    }
                    $templateButtons[] = [
                        'type' => 'postback',
                        'title' => $btn['label'] ?? '',
                        'payload' => $btn['value'] ?? '',
                    ];
                }

                return [
                    'attachment' => [
                        'type' => 'template',
                        'payload' => [
                            'template_type' => 'button',
                            'text' => is_string($message['text'] ?? null) ? $message['text'] : '',
                            'buttons' => $templateButtons,
                        ],
                    ],
                ];
            }

            $quickReplies = [];
            foreach ($buttons as $btn) {
                if (! is_array($btn)) {
                    continue;
                }
                $quickReplies[] = [
                    'content_type' => 'text',
                    'title' => $btn['label'] ?? '',
                    'payload' => $btn['value'] ?? '',
                ];
            }

            $part = ['quick_replies' => $quickReplies];
            if (array_key_exists('text', $message) && $message['text'] !== null) {
                $part['text'] = $message['text'];
            }

            return $part;
        }

        if (array_key_exists('text', $message) && $message['text'] !== null) {
            return ['text' => $message['text']];
        }

        return new stdClass;
    }

    /**
     * @param  array<string,mixed>  $attachment
     */
    private static function pickAttachmentType(array $attachment): string
    {
        $ct = is_string($attachment['contentType'] ?? null) ? strtolower($attachment['contentType']) : '';
        if (str_starts_with($ct, 'image/')) {
            return 'image';
        }
        if (str_starts_with($ct, 'video/')) {
            return 'video';
        }
        if (str_starts_with($ct, 'audio/')) {
            return 'audio';
        }

        $filename = is_string($attachment['filename'] ?? null) ? strtolower($attachment['filename']) : '';
        if (preg_match('/\.(?:png|jpg|jpeg|gif|webp|bmp)$/D', $filename) === 1) {
            return 'image';
        }
        if (preg_match('/\.(?:mp4|mov|webm|avi|mkv)$/D', $filename) === 1) {
            return 'video';
        }
        if (preg_match('/\.(?:mp3|wav|ogg|m4a|aac|flac)$/D', $filename) === 1) {
            return 'audio';
        }

        return 'file';
    }

    /**
     * @param  array<string,mixed>  $messaging
     * @return array<string,mixed>
     */
    private static function inboundFromMessaging(array $messaging, mixed $fullPayload): array
    {
        $sender = is_array($messaging['sender'] ?? null) ? $messaging['sender'] : [];
        $from = is_string($sender['id'] ?? null) ? $sender['id'] : '';

        $ts = $messaging['timestamp'] ?? null;
        $receivedAt = (is_int($ts) || is_float($ts)) && $ts != 0
            ? self::formatTimestampMs((int) $ts)
            : self::formatNow();

        $result = [
            'from' => $from,
            'channel' => 'messenger',
            'payload' => $fullPayload,
            'receivedAt' => $receivedAt,
        ];

        if (self::isObjectLike($messaging['message'] ?? null)) {
            $msg = self::toArray($messaging['message']);
            $quickReply = is_array($msg['quick_reply'] ?? null) ? $msg['quick_reply'] : null;
            if ($quickReply !== null && array_key_exists('payload', $quickReply) && $quickReply['payload'] !== null) {
                $result['text'] = $quickReply['payload'];
            } elseif (array_key_exists('text', $msg) && $msg['text'] !== null) {
                $result['text'] = $msg['text'];
            }

            $attachments = self::normalizeInboundAttachments($msg['attachments'] ?? null);
            if ($attachments !== []) {
                $result['attachments'] = $attachments;
            }

            return $result;
        }

        if (self::isObjectLike($messaging['postback'] ?? null)) {
            $postback = self::toArray($messaging['postback']);
            if (array_key_exists('payload', $postback) && $postback['payload'] !== null) {
                $result['text'] = $postback['payload'];
            } elseif (array_key_exists('title', $postback) && $postback['title'] !== null) {
                $result['text'] = $postback['title'];
            }

            return $result;
        }

        if (self::isObjectLike($messaging['delivery'] ?? null) || self::isObjectLike($messaging['read'] ?? null)) {
            return $result;
        }

        throw new RuntimeException('Messenger inbound payload did not match a supported messaging variant.');
    }

    /**
     * @return list<array<string,mixed>>
     */
    private static function normalizeInboundAttachments(mixed $attachments): array
    {
        if (! is_array($attachments) || $attachments === []) {
            return [];
        }

        $out = [];
        foreach ($attachments as $att) {
            if (! is_array($att) && ! ($att instanceof stdClass)) {
                continue;
            }
            $row = self::toArray($att);
            $payload = is_array($row['payload'] ?? null) ? $row['payload'] : [];
            $norm = [];
            if (is_string($payload['url'] ?? null) && $payload['url'] !== '') {
                $norm['url'] = $payload['url'];
            }
            $ct = self::inferContentTypeFromAttachmentType(is_string($row['type'] ?? null) ? $row['type'] : null);
            if ($ct !== null) {
                $norm['contentType'] = $ct;
            }
            $out[] = $norm;
        }

        return $out;
    }

    private static function inferContentTypeFromAttachmentType(?string $type): ?string
    {
        return match ($type) {
            'image' => 'image/*',
            'video' => 'video/*',
            'audio' => 'audio/*',
            'file' => 'application/octet-stream',
            default => null,
        };
    }

    /**
     * @param  array<string,string>  $headers
     */
    private static function lookupHeader(array $headers, string $name): ?string
    {
        if (array_key_exists($name, $headers)) {
            return $headers[$name];
        }
        foreach ($headers as $key => $value) {
            if (strtolower($key) === $name) {
                return $value;
            }
        }

        return null;
    }

    /** @phpstan-assert-if-true array<mixed>|stdClass $value */
    private static function isPlainObject(mixed $value): bool
    {
        return $value instanceof stdClass || (is_array($value) && ! array_is_list($value));
    }

    /** @phpstan-assert-if-true array<mixed>|stdClass $value */
    private static function isObjectLike(mixed $value): bool
    {
        return $value instanceof stdClass || (is_array($value) && ($value === [] || ! array_is_list($value)));
    }

    private static function isJsTruthy(mixed $value): bool
    {
        if ($value instanceof stdClass || is_array($value)) {
            return true;
        }
        if ($value === null || $value === false || $value === '' || $value === 0 || $value === 0.0) {
            return false;
        }
        if (is_float($value) && is_nan($value)) {
            return false;
        }

        return true;
    }

    private static function env(string $name): ?string
    {
        if (array_key_exists($name, $_ENV) && is_string($_ENV[$name])) {
            return $_ENV[$name];
        }
        $value = getenv($name);

        return is_string($value) ? $value : null;
    }

    private static function encodeUriComponent(string $value): string
    {
        return str_replace(['%21', '%2A', '%27', '%28', '%29'], ['!', '*', "'", '(', ')'], rawurlencode($value));
    }

    private static function formatNow(): string
    {
        return (new DateTimeImmutable('now', new DateTimeZone('UTC')))->format('Y-m-d\TH:i:s.v\Z');
    }

    private static function formatTimestampMs(int $ms): string
    {
        $sec = intdiv($ms, 1000);
        $rem = $ms - ($sec * 1000);
        if ($rem < 0) {
            $sec--;
            $rem += 1000;
        }
        $dt = DateTimeImmutable::createFromTimestamp($sec)->setTimezone(new DateTimeZone('UTC'));

        return $dt->format('Y-m-d\TH:i:s').sprintf('.%03dZ', $rem);
    }

    private static function errorType(Throwable $error): string
    {
        $class = $error::class;
        $pos = strrpos($class, '\\');

        return $pos === false ? $class : substr($class, $pos + 1);
    }

    /**
     * @param  array<mixed>|stdClass  $value
     * @return array<string,mixed>
     */
    private static function toArray(array|stdClass $value): array
    {
        $raw = $value instanceof stdClass ? get_object_vars($value) : $value;
        $out = [];
        foreach ($raw as $key => $item) {
            $k = (string) $key;
            $out[$k] = ($item instanceof stdClass || is_array($item)) ? self::toArrayRecursive($item) : $item;
        }

        return $out;
    }

    /**
     * @param  array<mixed>|stdClass  $value
     * @return array<mixed>
     */
    private static function toArrayRecursive(array|stdClass $value): array
    {
        $raw = $value instanceof stdClass ? get_object_vars($value) : $value;
        $out = [];
        foreach ($raw as $key => $item) {
            $out[$key] = ($item instanceof stdClass || is_array($item)) ? self::toArrayRecursive($item) : $item;
        }

        return $out;
    }
}
