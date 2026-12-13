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

final readonly class TelegramChannel
{
    private const string DEFAULT_API_BASE_URL = 'https://api.telegram.org';

    private const int DEFAULT_TIMEOUT_MS = 10000;

    private const string SECRET_TOKEN_HEADER = 'x-telegram-bot-api-secret-token';

    private const int MAX_SAFE_INTEGER = 9007199254740991;

    public string $name;

    private ?string $botToken;

    private ?string $webhookSecret;

    private string $defaultParseMode;

    private string $apiBaseUrl;

    private int $timeoutMs;

    /**
     * @param  array{botToken?:?string,webhookSecret?:?string,defaultParseMode?:?string,apiBaseUrl?:?string,timeoutMs?:?int}  $config
     */
    public function __construct(
        #[\SensitiveParameter] array $config = [],
        private ClientInterface $client = new Client,
    ) {
        $this->name = 'telegram';
        $this->botToken = is_string($config['botToken'] ?? null)
            ? $config['botToken']
            : self::env('CHANNEL_TELEGRAM_BOT_TOKEN');
        $this->webhookSecret = is_string($config['webhookSecret'] ?? null)
            ? $config['webhookSecret']
            : self::env('CHANNEL_TELEGRAM_WEBHOOK_SECRET');
        $this->defaultParseMode = is_string($config['defaultParseMode'] ?? null)
            ? $config['defaultParseMode']
            : 'HTML';
        $base = is_string($config['apiBaseUrl'] ?? null) ? $config['apiBaseUrl'] : self::DEFAULT_API_BASE_URL;
        $this->apiBaseUrl = rtrim($base, '/');
        $this->timeoutMs = is_int($config['timeoutMs'] ?? null) ? $config['timeoutMs'] : self::DEFAULT_TIMEOUT_MS;
    }

    /**
     * @param  array<string,mixed>  $message
     * @return array{messageId:string,deliveredAt:string}
     */
    public function sendMessage(string $to, array $message): array
    {
        if ($this->botToken === null || $this->botToken === '') {
            throw new RuntimeException('Telegram bot token is not configured.');
        }

        $method = self::pickBotMethod($message);
        $body = self::buildRequestBody($to, $message, $this->defaultParseMode, $method);

        $result = $this->callBotApi($method, $body);
        $date = $result['date'] ?? null;
        $deliveredAt = (is_int($date) || is_float($date)) && $date != 0
            ? self::formatTimestampMs((int) ($date * 1000))
            : self::formatNow();

        $rawMessageId = $result['message_id'] ?? null;
        $messageId = is_int($rawMessageId) || is_float($rawMessageId) || is_string($rawMessageId)
            ? (string) $rawMessageId
            : 'undefined';

        return [
            'messageId' => $messageId,
            'deliveredAt' => $deliveredAt,
        ];
    }

    /**
     * @param  array<string,string>  $headers
     */
    public function verifyWebhookSignature(array $headers, string $body): bool
    {
        if ($this->webhookSecret === null || $this->webhookSecret === '') {
            return false;
        }

        $provided = self::lookupHeader($headers, self::SECRET_TOKEN_HEADER);
        if ($provided === null || $provided === '') {
            return false;
        }

        return hash_equals($this->webhookSecret, $provided);
    }

    /**
     * @return array<string,mixed>
     */
    public function parseInbound(mixed $payload): array
    {
        if (! self::isPlainObject($payload)) {
            throw new RuntimeException('Telegram inbound payload is not an object.');
        }

        $update = self::toArray($payload);

        $msg = $update['message']
            ?? $update['edited_message']
            ?? $update['channel_post']
            ?? $update['edited_channel_post']
            ?? null;

        if (self::isObjectLike($msg)) {
            return self::inboundFromMessage(self::toArray($msg), $payload);
        }

        if (self::isObjectLike($update['callback_query'] ?? null)) {
            $cb = self::toArray($update['callback_query']);
            $result = [
                'from' => self::senderId($cb['from'] ?? null),
                'channel' => 'telegram',
            ];
            if (is_string($cb['data'] ?? null)) {
                $result['text'] = $cb['data'];
            }
            $result['payload'] = $payload;
            $result['receivedAt'] = self::formatNow();

            if (self::isObjectLike($cb['message'] ?? null)) {
                $inner = self::toArray($cb['message']);
                $threadId = $inner['message_thread_id'] ?? null;
                if (is_int($threadId) || is_float($threadId)) {
                    $result['thread_id'] = (string) $threadId;
                }
            }

            return $result;
        }

        if (self::isObjectLike($update['inline_query'] ?? null)) {
            $iq = self::toArray($update['inline_query']);
            if (is_string($iq['query'] ?? null)) {
                return [
                    'from' => self::senderId($iq['from'] ?? null),
                    'channel' => 'telegram',
                    'text' => $iq['query'],
                    'payload' => $payload,
                    'receivedAt' => self::formatNow(),
                ];
            }
        }

        throw new RuntimeException('Telegram inbound payload did not match a supported update variant.');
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
            'threads' => true,
            'signedWebhooks' => false,
        ];
    }

    /**
     * @param  array<string,mixed>  $body
     * @return array<string,mixed>
     */
    private function callBotApi(string $method, array $body): array
    {
        $url = sprintf('%s/bot%s/%s', $this->apiBaseUrl, $this->botToken, $method);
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
            throw new RuntimeException(sprintf('Telegram channel request failed (%s).', self::errorType($error)));
        }

        $status = $response->getStatusCode();
        if ($status < 200 || $status >= 300) {
            throw new RuntimeException(sprintf('Telegram channel request returned HTTP %d.', $status));
        }

        $rawBody = (string) $response->getBody();
        try {
            $decoded = json_decode($rawBody, false, 512, JSON_THROW_ON_ERROR);
        } catch (JsonException) {
            throw new RuntimeException('Telegram channel returned invalid JSON.');
        }

        if (! ($decoded instanceof stdClass)) {
            throw new TypeError('Telegram channel returned an invalid response.');
        }

        if (! property_exists($decoded, 'ok') || $decoded->ok !== true || ! property_exists($decoded, 'result')) {
            throw new RuntimeException(sprintf('Telegram rejected %s.', $method));
        }

        $result = $decoded->result;

        return $result instanceof stdClass || is_array($result) ? self::toArray($result) : [];
    }

    /**
     * @param  array<string,mixed>  $message
     */
    private static function pickBotMethod(array $message): string
    {
        if (
            ($message['kind'] ?? null) === 'media'
            && is_array($message['attachments'] ?? null)
            && count($message['attachments']) > 0
        ) {
            $first = $message['attachments'][0] ?? null;
            if (is_array($first) && self::isImageAttachment($first)) {
                return 'sendPhoto';
            }

            return 'sendDocument';
        }

        return 'sendMessage';
    }

    /**
     * @param  array<string,mixed>  $message
     * @return array<string,mixed>
     */
    private static function buildRequestBody(
        string $to,
        array $message,
        string $defaultParseMode,
        string $method,
    ): array {
        $body = ['chat_id' => $to];

        if (is_string($message['thread_id'] ?? null) && $message['thread_id'] !== '') {
            $threadId = $message['thread_id'];
            $trimmed = trim($threadId);
            if ($trimmed === '') {
                $body['message_thread_id'] = 0;
            } elseif (is_numeric($trimmed)) {
                $floatVal = (float) $trimmed;
                if (is_finite($floatVal)) {
                    $body['message_thread_id'] = (fmod($floatVal, 1.0) === 0.0 && abs($floatVal) <= self::MAX_SAFE_INTEGER)
                        ? (int) $floatVal
                        : $floatVal;
                } else {
                    $body['message_thread_id'] = $threadId;
                }
            } else {
                $body['message_thread_id'] = $threadId;
            }
        }

        if (is_string($message['text'] ?? null) && $message['text'] !== '') {
            $body['parse_mode'] = $defaultParseMode;
        }

        if ($method === 'sendMessage') {
            if (array_key_exists('text', $message) && $message['text'] !== null) {
                $body['text'] = $message['text'];
            }
        } else {
            $attachments = is_array($message['attachments'] ?? null) ? $message['attachments'] : [];
            $attachment = is_array($attachments[0] ?? null) ? $attachments[0] : null;
            if ($attachment !== null) {
                if (is_string($attachment['url'] ?? null) && $attachment['url'] !== '') {
                    $body[$method === 'sendPhoto' ? 'photo' : 'document'] = $attachment['url'];
                }
                $caption = array_key_exists('text', $message) && $message['text'] !== null
                    ? $message['text']
                    : ($attachment['caption'] ?? null);
                if ($caption !== null) {
                    $body['caption'] = $caption;
                }
            }
        }

        if (is_array($message['buttons'] ?? null) && count($message['buttons']) > 0) {
            $row = [];
            foreach ($message['buttons'] as $button) {
                if (! is_array($button)) {
                    continue;
                }
                $row[] = [
                    'text' => $button['label'] ?? '',
                    'callback_data' => $button['value'] ?? '',
                ];
            }
            $body['reply_markup'] = [
                'inline_keyboard' => [$row],
            ];
        }

        return $body;
    }

    /**
     * @param  array<string,mixed>  $attachment
     */
    private static function isImageAttachment(array $attachment): bool
    {
        if (is_string($attachment['contentType'] ?? null) && str_starts_with($attachment['contentType'], 'image/')) {
            return true;
        }
        if (
            is_string($attachment['filename'] ?? null)
            && preg_match('/\.(?:png|jpg|jpeg|gif|webp)$/iD', $attachment['filename']) === 1
        ) {
            return true;
        }

        return false;
    }

    /**
     * @param  array<string,mixed>  $msg
     * @return array<string,mixed>
     */
    private static function inboundFromMessage(array $msg, mixed $fullUpdate): array
    {
        $date = $msg['date'] ?? null;
        $receivedAt = (is_int($date) || is_float($date)) && $date != 0
            ? self::formatTimestampMs((int) ($date * 1000))
            : self::formatNow();

        $result = [
            'from' => self::senderId($msg['from'] ?? $msg['chat'] ?? null),
            'channel' => 'telegram',
            'payload' => $fullUpdate,
            'receivedAt' => $receivedAt,
        ];

        $caption = is_string($msg['caption'] ?? null) ? $msg['caption'] : null;
        $text = is_string($msg['text'] ?? null) ? $msg['text'] : $caption;
        if ($text !== null) {
            $result['text'] = $text;
        }

        $attachments = [];
        if (is_array($msg['photo'] ?? null) && array_is_list($msg['photo']) && count($msg['photo']) > 0) {
            $largest = $msg['photo'][count($msg['photo']) - 1];
            if (self::isObjectLike($largest)) {
                $largestArr = self::toArray($largest);
                if (is_string($largestArr['file_id'] ?? null)) {
                    $att = [
                        'filename' => is_string($largestArr['file_unique_id'] ?? null)
                            ? $largestArr['file_unique_id']
                            : $largestArr['file_id'],
                        'contentType' => 'image/jpeg',
                    ];
                    if ($caption !== null && $caption !== '') {
                        $att['caption'] = $caption;
                    }
                    $attachments[] = $att;
                }
            }
        }

        if (self::isObjectLike($msg['document'] ?? null)) {
            $doc = self::toArray($msg['document']);
            $att = [];
            if (is_string($doc['file_name'] ?? null) && $doc['file_name'] !== '') {
                $att['filename'] = $doc['file_name'];
            }
            if (is_string($doc['mime_type'] ?? null) && $doc['mime_type'] !== '') {
                $att['contentType'] = $doc['mime_type'];
            }
            if ($caption !== null && $caption !== '') {
                $att['caption'] = $caption;
            }
            $attachments[] = $att;
        }

        if ($attachments !== []) {
            $result['attachments'] = $attachments;
        }

        $threadId = $msg['message_thread_id'] ?? null;
        if (is_int($threadId) || is_float($threadId)) {
            $result['thread_id'] = (string) $threadId;
        }

        return $result;
    }

    private static function senderId(mixed $value): string
    {
        if (! self::isObjectLike($value)) {
            throw new TypeError('Telegram inbound payload has no valid sender id.');
        }
        $row = self::toArray($value);
        $id = $row['id'] ?? null;
        if (! is_int($id) || abs($id) > self::MAX_SAFE_INTEGER) {
            throw new TypeError('Telegram inbound payload has no valid sender id.');
        }

        return (string) $id;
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
