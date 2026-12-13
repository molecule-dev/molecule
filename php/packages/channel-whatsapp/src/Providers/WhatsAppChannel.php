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

final readonly class WhatsAppChannel
{
    private const string DEFAULT_API_BASE_URL = 'https://graph.facebook.com';

    private const string DEFAULT_API_VERSION = 'v22.0';

    private const int DEFAULT_TIMEOUT_MS = 10000;

    private const string SIGNATURE_HEADER = 'x-hub-signature-256';

    private const string SIGNATURE_PREFIX = 'sha256=';

    public string $name;

    private ?string $accessToken;

    private ?string $phoneNumberId;

    private ?string $appSecret;

    private string $apiBaseUrl;

    private string $apiVersion;

    private int $timeoutMs;

    /**
     * @param  array{accessToken?:?string,phoneNumberId?:?string,appSecret?:?string,apiBaseUrl?:?string,apiVersion?:?string,timeoutMs?:?int}  $config
     */
    public function __construct(
        #[\SensitiveParameter] array $config = [],
        private ClientInterface $client = new Client,
    ) {
        $this->name = 'whatsapp';
        $this->accessToken = is_string($config['accessToken'] ?? null)
            ? $config['accessToken']
            : self::env('CHANNEL_WHATSAPP_ACCESS_TOKEN');
        $this->phoneNumberId = is_string($config['phoneNumberId'] ?? null)
            ? $config['phoneNumberId']
            : self::env('CHANNEL_WHATSAPP_PHONE_NUMBER_ID');
        $this->appSecret = is_string($config['appSecret'] ?? null)
            ? $config['appSecret']
            : self::env('CHANNEL_WHATSAPP_APP_SECRET');
        $base = is_string($config['apiBaseUrl'] ?? null) ? $config['apiBaseUrl'] : self::DEFAULT_API_BASE_URL;
        $this->apiBaseUrl = rtrim($base, '/');
        $this->apiVersion = is_string($config['apiVersion'] ?? null) ? $config['apiVersion'] : self::DEFAULT_API_VERSION;
        $this->timeoutMs = is_int($config['timeoutMs'] ?? null) ? $config['timeoutMs'] : self::DEFAULT_TIMEOUT_MS;
    }

    /**
     * @param  array<string,mixed>  $message
     * @return array{messageId:string,deliveredAt:string}
     */
    public function sendMessage(string $to, array $message): array
    {
        if ($this->accessToken === null || $this->accessToken === '') {
            throw new RuntimeException('WhatsApp access token is not configured.');
        }
        if ($this->phoneNumberId === null || $this->phoneNumberId === '') {
            throw new RuntimeException('WhatsApp phone-number id is not configured.');
        }

        $extensions = is_array($message['payload'] ?? null) ? $message['payload'] : null;
        $body = self::pickRequestBody($to, $message, $extensions);

        $result = $this->callCloudApi($body);
        $messages = is_array($result['messages'] ?? null) ? $result['messages'] : [];
        $first = is_array($messages[0] ?? null) ? $messages[0] : null;
        $id = $first !== null && is_string($first['id'] ?? null) && $first['id'] !== '' ? $first['id'] : null;

        if ($id === null) {
            throw new RuntimeException('WhatsApp Cloud API response did not include a message id.');
        }

        return [
            'messageId' => $id,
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

        $lower = self::normaliseHeaders($headers);
        $raw = $lower[self::SIGNATURE_HEADER] ?? null;
        $provided = $raw !== null ? trim($raw) : null;
        if ($provided === null || $provided === '' || ! str_starts_with($provided, self::SIGNATURE_PREFIX)) {
            return false;
        }

        $givenHex = strtolower(trim(substr($provided, strlen(self::SIGNATURE_PREFIX))));
        $expectedHex = hash_hmac('sha256', $body, $this->appSecret);

        return hash_equals($expectedHex, $givenHex);
    }

    /**
     * @return array<string,mixed>
     */
    public function parseInbound(mixed $payload): array
    {
        if (! self::isPlainObject($payload)) {
            throw new RuntimeException('WhatsApp inbound payload is not an object.');
        }

        $wrapper = self::toArray($payload);
        $entries = $wrapper['entry'] ?? null;
        $entry = is_array($entries) && array_key_exists(0, $entries) ? $entries[0] : null;
        $changes = is_array($entry) ? ($entry['changes'] ?? null) : null;
        $change = is_array($changes) && array_key_exists(0, $changes) ? $changes[0] : null;
        $value = is_array($change) ? ($change['value'] ?? null) : null;

        if (! self::isObjectLike($value)) {
            throw new RuntimeException('WhatsApp inbound payload did not match a supported webhook variant.');
        }

        $valueArr = self::toArray($value);
        $messages = $valueArr['messages'] ?? null;
        $message = is_array($messages) && array_key_exists(0, $messages) ? $messages[0] : null;
        if (self::isObjectLike($message)) {
            return self::inboundFromMessage(self::toArray($message), $payload);
        }

        $metadata = is_array($valueArr['metadata'] ?? null) ? $valueArr['metadata'] : [];

        return [
            'from' => is_string($metadata['display_phone_number'] ?? null) ? $metadata['display_phone_number'] : '',
            'channel' => 'whatsapp',
            'payload' => $payload,
            'receivedAt' => self::formatNow(),
        ];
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
    private function callCloudApi(array $body): array
    {
        $url = sprintf('%s/%s/%s/messages', $this->apiBaseUrl, $this->apiVersion, $this->phoneNumberId);
        $encodedBody = json_encode($body, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);

        try {
            $response = $this->client->request('POST', $url, [
                'headers' => [
                    'Content-Type' => 'application/json',
                    'Authorization' => 'Bearer '.$this->accessToken,
                ],
                'body' => $encodedBody,
                'timeout' => $this->timeoutMs / 1000,
                'allow_redirects' => false,
                'http_errors' => false,
            ]);
        } catch (Throwable $error) {
            throw new RuntimeException(sprintf('WhatsApp channel request failed (%s).', self::errorType($error)));
        }

        $status = $response->getStatusCode();
        if ($status < 200 || $status >= 300) {
            throw new RuntimeException(sprintf('WhatsApp channel request returned HTTP %d.', $status));
        }

        $rawBody = (string) $response->getBody();
        try {
            $decoded = json_decode($rawBody, false, 512, JSON_THROW_ON_ERROR);
        } catch (JsonException) {
            throw new RuntimeException('WhatsApp channel returned invalid JSON.');
        }

        if (! ($decoded instanceof stdClass)) {
            throw new TypeError('WhatsApp channel returned an invalid response.');
        }

        return self::toArray($decoded);
    }

    /**
     * @param  array<string,mixed>  $message
     * @param  array<string,mixed>|null  $extensions
     * @return array<string,mixed>
     */
    private static function pickRequestBody(string $to, array $message, ?array $extensions): array
    {
        if ($extensions !== null && is_array($extensions['template'] ?? null)) {
            return self::buildTemplateBody($to, $extensions['template']);
        }

        if (
            ($message['kind'] ?? null) === 'rich'
            && is_array($message['buttons'] ?? null)
            && count($message['buttons']) > 0
        ) {
            return self::buildInteractiveBody(
                $to,
                is_string($message['text'] ?? null) ? $message['text'] : null,
                array_values($message['buttons']),
            );
        }

        if (
            ($message['kind'] ?? null) === 'media'
            && is_array($message['attachments'] ?? null)
            && count($message['attachments']) > 0
        ) {
            $first = $message['attachments'][0] ?? null;
            if (is_array($first)) {
                $merged = $first;
                if (
                    array_key_exists('text', $message)
                    && $message['text'] !== null
                    && (! array_key_exists('caption', $merged) || $merged['caption'] === null)
                ) {
                    $merged['caption'] = $message['text'];
                }
                $media = self::buildMediaBody($to, $merged);
                if ($media !== null) {
                    return $media;
                }
            }
        }

        return self::buildTextBody($to, is_string($message['text'] ?? null) ? $message['text'] : '');
    }

    /**
     * @return array<string,mixed>
     */
    private static function buildTextBody(string $to, string $text): array
    {
        return [
            'messaging_product' => 'whatsapp',
            'recipient_type' => 'individual',
            'to' => $to,
            'type' => 'text',
            'text' => ['body' => $text],
        ];
    }

    /**
     * @param  list<mixed>  $buttons
     * @return array<string,mixed>
     */
    private static function buildInteractiveBody(string $to, ?string $text, array $buttons): array
    {
        $trimmed = array_slice($buttons, 0, 3);
        $interactive = ['type' => 'button'];
        if ($text !== null && $text !== '') {
            $interactive['body'] = ['text' => $text];
        }

        $actionButtons = [];
        foreach ($trimmed as $button) {
            if (! is_array($button)) {
                continue;
            }
            $actionButtons[] = [
                'type' => 'reply',
                'reply' => [
                    'id' => $button['value'] ?? '',
                    'title' => $button['label'] ?? '',
                ],
            ];
        }
        $interactive['action'] = ['buttons' => $actionButtons];

        return [
            'messaging_product' => 'whatsapp',
            'recipient_type' => 'individual',
            'to' => $to,
            'type' => 'interactive',
            'interactive' => $interactive,
        ];
    }

    /**
     * @param  array<string,mixed>  $template
     * @return array<string,mixed>
     */
    private static function buildTemplateBody(string $to, array $template): array
    {
        $payload = [
            'name' => $template['name'] ?? '',
            'language' => ['code' => $template['language'] ?? ''],
        ];

        if (is_array($template['bodyParameters'] ?? null) && count($template['bodyParameters']) > 0) {
            $params = [];
            foreach ($template['bodyParameters'] as $value) {
                $params[] = ['type' => 'text', 'text' => is_string($value) ? $value : ''];
            }
            $payload['components'] = [[
                'type' => 'body',
                'parameters' => $params,
            ]];
        }

        return [
            'messaging_product' => 'whatsapp',
            'recipient_type' => 'individual',
            'to' => $to,
            'type' => 'template',
            'template' => $payload,
        ];
    }

    /**
     * @param  array<string,mixed>  $attachment
     * @return array<string,mixed>|null
     */
    private static function buildMediaBody(string $to, array $attachment): ?array
    {
        $url = $attachment['url'] ?? null;
        if (! is_string($url) || $url === '') {
            return null;
        }

        $type = self::pickMediaType($attachment);
        $inner = ['link' => $url];
        if (
            array_key_exists('caption', $attachment)
            && $attachment['caption'] !== null
            && $type !== 'audio'
            && $type !== 'sticker'
        ) {
            $inner['caption'] = $attachment['caption'];
        }
        if ($type === 'document' && is_string($attachment['filename'] ?? null) && $attachment['filename'] !== '') {
            $inner['filename'] = $attachment['filename'];
        }

        return [
            'messaging_product' => 'whatsapp',
            'recipient_type' => 'individual',
            'to' => $to,
            'type' => $type,
            $type => $inner,
        ];
    }

    /**
     * @param  array<string,mixed>  $attachment
     */
    private static function pickMediaType(array $attachment): string
    {
        $ct = is_string($attachment['contentType'] ?? null) ? $attachment['contentType'] : '';
        if (str_starts_with($ct, 'image/')) {
            return $ct === 'image/webp' ? 'sticker' : 'image';
        }
        if (str_starts_with($ct, 'audio/')) {
            return 'audio';
        }
        if (str_starts_with($ct, 'video/')) {
            return 'video';
        }

        $filename = is_string($attachment['filename'] ?? null) ? $attachment['filename'] : '';
        if ($filename !== '') {
            if (preg_match('/\.(?:png|jpe?g|gif)$/iD', $filename) === 1) {
                return 'image';
            }
            if (preg_match('/\.webp$/iD', $filename) === 1) {
                return 'sticker';
            }
            if (preg_match('/\.(?:mp3|ogg|amr|aac|m4a)$/iD', $filename) === 1) {
                return 'audio';
            }
            if (preg_match('/\.(?:mp4|3gp|mov)$/iD', $filename) === 1) {
                return 'video';
            }
        }

        return 'document';
    }

    /**
     * @param  array<string,mixed>  $msg
     * @return array<string,mixed>
     */
    private static function inboundFromMessage(array $msg, mixed $fullPayload): array
    {
        $receivedAt = self::formatNow();
        if (
            is_string($msg['timestamp'] ?? null)
            && $msg['timestamp'] !== ''
            && preg_match('/^\s*([+-]?\d+)/', $msg['timestamp'], $matches) === 1
        ) {
            $receivedAt = self::formatTimestampMs(((int) $matches[1]) * 1000);
        }

        $result = [
            'from' => is_string($msg['from'] ?? null) ? $msg['from'] : '',
            'channel' => 'whatsapp',
            'payload' => $fullPayload,
            'receivedAt' => $receivedAt,
        ];

        $type = is_string($msg['type'] ?? null) ? $msg['type'] : '';
        switch ($type) {
            case 'text':
                $textObj = is_array($msg['text'] ?? null) ? $msg['text'] : null;
                if ($textObj !== null && array_key_exists('body', $textObj) && $textObj['body'] !== null) {
                    $result['text'] = $textObj['body'];
                }
                break;

            case 'button':
                $btn = is_array($msg['button'] ?? null) ? $msg['button'] : [];
                $text = $btn['payload'] ?? $btn['text'] ?? null;
                if ($text !== null) {
                    $result['text'] = $text;
                }
                break;

            case 'interactive':
                $reply = is_array($msg['interactive'] ?? null) ? $msg['interactive'] : [];
                $buttonReply = is_array($reply['button_reply'] ?? null) ? $reply['button_reply'] : [];
                $listReply = is_array($reply['list_reply'] ?? null) ? $reply['list_reply'] : [];
                $id = $buttonReply['id']
                    ?? $listReply['id']
                    ?? $buttonReply['title']
                    ?? $listReply['title']
                    ?? null;
                if ($id !== null) {
                    $result['text'] = $id;
                }
                break;

            case 'location':
                if (is_array($msg['location'] ?? null)) {
                    $loc = $msg['location'];
                    $lat = $loc['latitude'] ?? '';
                    $lng = $loc['longitude'] ?? '';
                    $parts = [
                        (is_int($lat) || is_float($lat) || is_string($lat) ? (string) $lat : '')
                        .','
                        .(is_int($lng) || is_float($lng) || is_string($lng) ? (string) $lng : ''),
                    ];
                    if (is_string($loc['name'] ?? null) && $loc['name'] !== '') {
                        $parts[] = $loc['name'];
                    }
                    if (is_string($loc['address'] ?? null) && $loc['address'] !== '') {
                        $parts[] = $loc['address'];
                    }
                    $result['text'] = implode(' ', $parts);
                }
                break;

            case 'image':
            case 'audio':
            case 'video':
            case 'document':
            case 'sticker':
                $media = $msg[$type] ?? null;
                if (self::isObjectLike($media)) {
                    $mediaArr = self::toArray($media);
                    $att = [];
                    if (is_string($mediaArr['filename'] ?? null) && $mediaArr['filename'] !== '') {
                        $att['filename'] = $mediaArr['filename'];
                    }
                    if (is_string($mediaArr['mime_type'] ?? null) && $mediaArr['mime_type'] !== '') {
                        $att['contentType'] = $mediaArr['mime_type'];
                    }
                    if (is_string($mediaArr['caption'] ?? null) && $mediaArr['caption'] !== '') {
                        $att['caption'] = $mediaArr['caption'];
                    }
                    $result['attachments'] = [$att];
                    if (array_key_exists('caption', $mediaArr) && $mediaArr['caption'] !== null) {
                        $result['text'] = $mediaArr['caption'];
                    }
                }
                break;

            default:
                break;
        }

        return $result;
    }

    /**
     * @param  array<string,string>  $headers
     * @return array<string,string>
     */
    private static function normaliseHeaders(array $headers): array
    {
        $out = [];
        foreach ($headers as $key => $value) {
            $out[strtolower($key)] = $value;
        }

        return $out;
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

    private static function env(string $name): ?string
    {
        if (array_key_exists($name, $_ENV) && is_string($_ENV[$name])) {
            return $_ENV[$name];
        }
        $value = getenv($name);

        return is_string($value) ? $value : null;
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
