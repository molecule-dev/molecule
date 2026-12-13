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

final readonly class SlackChannel
{
    private const string DEFAULT_API_BASE_URL = 'https://slack.com/api';

    private const int DEFAULT_TOLERANCE_SECONDS = 300;

    private const int DEFAULT_TIMEOUT_MS = 10000;

    public string $name;

    private ?string $botToken;

    private ?string $signingSecret;

    private int $signatureToleranceSeconds;

    private string $apiBaseUrl;

    private int $timeoutMs;

    private mixed $webClient;

    /** @var (callable():int)|null */
    private mixed $clock;

    /**
     * @param  array{botToken?:?string,signingSecret?:?string,signatureToleranceSeconds?:?int,apiBaseUrl?:?string,timeoutMs?:?int,webClient?:object|callable|null,clock?:(callable():int)|null}  $config
     */
    public function __construct(
        #[\SensitiveParameter] array $config = [],
        private ClientInterface $client = new Client,
    ) {
        $this->name = 'slack';
        $this->botToken = is_string($config['botToken'] ?? null) ? $config['botToken'] : self::env('SLACK_BOT_TOKEN');
        $this->signingSecret = is_string($config['signingSecret'] ?? null) ? $config['signingSecret'] : self::env('SLACK_SIGNING_SECRET');
        $this->signatureToleranceSeconds = is_int($config['signatureToleranceSeconds'] ?? null)
            ? $config['signatureToleranceSeconds']
            : self::DEFAULT_TOLERANCE_SECONDS;
        $base = is_string($config['apiBaseUrl'] ?? null) ? $config['apiBaseUrl'] : self::DEFAULT_API_BASE_URL;
        $this->apiBaseUrl = rtrim($base, '/');
        $this->timeoutMs = is_int($config['timeoutMs'] ?? null) ? $config['timeoutMs'] : self::DEFAULT_TIMEOUT_MS;
        $this->webClient = $config['webClient'] ?? null;
        $this->clock = is_callable($config['clock'] ?? null) ? $config['clock'] : null;
    }

    /**
     * @param  array<string,mixed>  $message
     * @return array{messageId:string,deliveredAt:string}
     */
    public function sendMessage(string $to, array $message): array
    {
        if ($this->webClient === null && ($this->botToken === null || $this->botToken === '')) {
            throw new RuntimeException(
                'Slack channel provider requires a bot token. Set config.botToken or SLACK_BOT_TOKEN.',
            );
        }

        $args = self::buildPostMessageArgs($to, $message);

        if ($this->webClient !== null) {
            $response = $this->callWebClient($args);
        } else {
            $response = $this->postChatMessage($args);
        }

        if (($response['ok'] ?? false) !== true) {
            throw new RuntimeException('Slack rejected chat.postMessage.');
        }

        $ts = $response['ts'] ?? null;
        if (! is_string($ts) || $ts === '') {
            throw new RuntimeException('Slack chat.postMessage response missing ts');
        }

        $seconds = self::parseJsFloat($ts);
        $deliveredAt = $seconds !== null ? self::formatTimestampMs((int) ($seconds * 1000)) : self::formatNow();

        return [
            'messageId' => $ts,
            'deliveredAt' => $deliveredAt,
        ];
    }

    /**
     * @param  array<string,string>  $headers
     */
    public function verifyWebhookSignature(array $headers, string $body): bool
    {
        if ($this->signingSecret === null || $this->signingSecret === '') {
            return false;
        }

        $lower = self::normaliseHeaders($headers);
        $signature = $lower['x-slack-signature'] ?? null;
        $timestamp = $lower['x-slack-request-timestamp'] ?? null;
        if (
            $signature === null
            || $signature === ''
            || $timestamp === null
            || $timestamp === ''
            || preg_match('/^\d{1,20}$/D', $timestamp) !== 1
        ) {
            return false;
        }

        $ts = (float) $timestamp;
        if (! is_finite($ts)) {
            return false;
        }
        $nowSeconds = $this->clock !== null ? ($this->clock)() : time();
        if (abs($nowSeconds - $ts) > $this->signatureToleranceSeconds) {
            return false;
        }

        $computed = 'v0='.hash_hmac('sha256', 'v0:'.$timestamp.':'.$body, $this->signingSecret);

        return hash_equals($computed, $signature);
    }

    /**
     * @return array<string,mixed>
     */
    public function parseInbound(mixed $payload): array
    {
        if (is_string($payload)) {
            return self::parseSlashCommand(self::parseUrlEncoded($payload), $payload);
        }

        if (! is_array($payload) && ! ($payload instanceof stdClass)) {
            throw new RuntimeException('Slack parseInbound: payload is not an object');
        }

        $obj = self::toArray($payload);

        if (is_string($obj['command'] ?? null) && is_string($obj['user_id'] ?? null)) {
            return self::parseSlashCommand($obj, $payload);
        }

        if (($obj['type'] ?? null) === 'event_callback' && self::isObjectLike($obj['event'] ?? null)) {
            $event = self::toArray($obj['event']);
            $text = is_string($event['text'] ?? null) ? $event['text'] : null;
            $user = is_string($event['user'] ?? null) ? $event['user'] : 'unknown';
            $threadTs = is_string($event['thread_ts'] ?? null) && $event['thread_ts'] !== '' ? $event['thread_ts'] : null;
            $tsRaw = is_string($event['ts'] ?? null) && $event['ts'] !== '' ? $event['ts'] : null;
            $tsSeconds = $tsRaw !== null ? self::parseJsFloat($tsRaw) : null;

            $inbound = [
                'from' => $user,
                'channel' => 'slack',
                'payload' => $payload,
                'receivedAt' => $tsSeconds !== null ? self::formatTimestampMs((int) ($tsSeconds * 1000)) : self::formatNow(),
            ];
            if ($text !== null) {
                $inbound['text'] = $text;
            }
            if ($threadTs !== null) {
                $inbound['thread_id'] = $threadTs;
            }

            return $inbound;
        }

        throw new RuntimeException('Slack parseInbound: unrecognised payload shape');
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
            'signedWebhooks' => true,
        ];
    }

    /**
     * @param  array<string,mixed>  $args
     * @return array<string,mixed>
     */
    private function callWebClient(array $args): array
    {
        try {
            if (is_callable($this->webClient)) {
                $raw = ($this->webClient)($args);
            } elseif (is_object($this->webClient) && is_callable([$this->webClient, 'postMessage'])) {
                $raw = [$this->webClient, 'postMessage']($args);
            } elseif (is_object($this->webClient) && property_exists($this->webClient, 'chat')) {
                $chat = $this->webClient->chat;
                if (is_object($chat) && is_callable([$chat, 'postMessage'])) {
                    $raw = [$chat, 'postMessage']($args);
                } else {
                    throw new RuntimeException('Slack webClient.chat does not implement postMessage().');
                }
            } else {
                throw new RuntimeException('Slack webClient must be callable or implement postMessage().');
            }
        } catch (Throwable $error) {
            throw self::sanitiseWebClientError($error);
        }

        return is_array($raw) || $raw instanceof stdClass ? self::toArray($raw) : [];
    }

    private static function sanitiseWebClientError(Throwable $error): RuntimeException
    {
        $slackCode = property_exists($error, 'slackCode') ? $error->slackCode : (property_exists($error, 'code') ? $error->code : null);
        if ($slackCode === 'slack_webapi_platform_error') {
            return new RuntimeException('Slack rejected chat.postMessage.');
        }

        $status = $slackCode === 'slack_webapi_rate_limited_error'
            ? 429
            : (property_exists($error, 'statusCode') ? $error->statusCode : null);

        if (is_int($status) && $status >= 400 && $status < 600) {
            return new RuntimeException(sprintf('Slack channel request returned HTTP %d.', $status));
        }

        return new RuntimeException(sprintf('Slack channel request failed (%s).', self::errorType($error)));
    }

    /**
     * @param  array<string,mixed>  $args
     * @return array<string,mixed>
     */
    private function postChatMessage(array $args): array
    {
        $encodedBody = json_encode($args, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);

        try {
            $response = $this->client->request('POST', $this->apiBaseUrl.'/chat.postMessage', [
                'headers' => [
                    'Authorization' => 'Bearer '.$this->botToken,
                    'Content-Type' => 'application/json; charset=utf-8',
                ],
                'body' => $encodedBody,
                'timeout' => $this->timeoutMs / 1000,
                'allow_redirects' => false,
                'http_errors' => false,
            ]);
        } catch (Throwable $error) {
            throw new RuntimeException(sprintf('Slack channel request failed (%s).', self::errorType($error)));
        }

        $status = $response->getStatusCode();
        if ($status < 200 || $status >= 300) {
            throw new RuntimeException(sprintf('Slack channel request returned HTTP %d.', $status));
        }

        $rawBody = (string) $response->getBody();
        try {
            $decoded = json_decode($rawBody, false, 512, JSON_THROW_ON_ERROR);
        } catch (JsonException) {
            throw new RuntimeException('Slack channel returned invalid JSON.');
        }

        if (! ($decoded instanceof stdClass)) {
            throw new TypeError('Slack channel returned an invalid response.');
        }

        return self::toArray($decoded);
    }

    /**
     * @param  array<string,mixed>  $message
     * @return array<string,mixed>
     */
    private static function buildPostMessageArgs(string $to, array $message): array
    {
        $args = ['channel' => $to];

        if (array_key_exists('text', $message) && $message['text'] !== null) {
            $args['text'] = $message['text'];
        }

        if (is_string($message['thread_id'] ?? null) && $message['thread_id'] !== '') {
            $args['thread_ts'] = $message['thread_id'];
        }

        if (
            ($message['kind'] ?? null) === 'rich'
            && is_array($message['buttons'] ?? null)
            && count($message['buttons']) > 0
        ) {
            $blocks = [];
            if (is_string($message['text'] ?? null) && $message['text'] !== '') {
                $blocks[] = [
                    'type' => 'section',
                    'text' => ['type' => 'mrkdwn', 'text' => $message['text']],
                ];
            }

            $elements = [];
            foreach (array_values($message['buttons']) as $index => $button) {
                if (! is_array($button)) {
                    continue;
                }
                $elements[] = [
                    'type' => 'button',
                    'text' => ['type' => 'plain_text', 'text' => $button['label'] ?? ''],
                    'value' => $button['value'] ?? '',
                    'action_id' => 'mol_action_'.$index,
                ];
            }
            $blocks[] = [
                'type' => 'actions',
                'elements' => $elements,
            ];
            $args['blocks'] = $blocks;
        }

        if (is_array($message['attachments'] ?? null) && count($message['attachments']) > 0) {
            $attachments = [];
            foreach ($message['attachments'] as $attachment) {
                if (! is_array($attachment)) {
                    continue;
                }
                $attachments[] = self::toSlackAttachment($attachment);
            }
            $args['attachments'] = $attachments;
        }

        return $args;
    }

    /**
     * @param  array<string,mixed>  $attachment
     * @return array<string,string>|stdClass
     */
    private static function toSlackAttachment(array $attachment): array|stdClass
    {
        $slack = [];
        if (is_string($attachment['filename'] ?? null) && $attachment['filename'] !== '') {
            $slack['title'] = $attachment['filename'];
        }
        if (is_string($attachment['caption'] ?? null) && $attachment['caption'] !== '') {
            $slack['text'] = $attachment['caption'];
        }
        if (is_string($attachment['url'] ?? null) && $attachment['url'] !== '') {
            if (is_string($attachment['contentType'] ?? null) && str_starts_with($attachment['contentType'], 'image/')) {
                $slack['image_url'] = $attachment['url'];
            } else {
                $slack['title_link'] = $attachment['url'];
            }
        }
        if (is_string($attachment['caption'] ?? null) && $attachment['caption'] !== '') {
            $slack['fallback'] = $attachment['caption'];
        }

        return $slack === [] ? new stdClass : $slack;
    }

    /**
     * @param  array<string,mixed>  $fields
     * @return array<string,mixed>
     */
    private static function parseSlashCommand(array $fields, mixed $payload): array
    {
        $command = is_string($fields['command'] ?? null) ? $fields['command'] : '/unknown';
        $userId = is_string($fields['user_id'] ?? null) ? $fields['user_id'] : 'unknown';
        $text = is_string($fields['text'] ?? null) ? $fields['text'] : '';

        return [
            'from' => $userId,
            'channel' => 'slack',
            'text' => trim($command.' '.$text),
            'payload' => $payload,
            'receivedAt' => self::formatNow(),
        ];
    }

    /**
     * @return array<string,string>
     */
    private static function parseUrlEncoded(string $body): array
    {
        $out = [];
        foreach (explode('&', $body) as $pair) {
            if ($pair === '') {
                continue;
            }
            $eq = strpos($pair, '=');
            $key = $eq === false ? $pair : substr($pair, 0, $eq);
            $value = $eq === false ? '' : substr($pair, $eq + 1);
            $out[rawurldecode(str_replace('+', ' ', $key))] = rawurldecode(str_replace('+', ' ', $value));
        }

        return $out;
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

    private static function parseJsFloat(string $value): ?float
    {
        if (preg_match('/^\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/', $value, $matches) !== 1) {
            return null;
        }
        $num = (float) $matches[1];

        return is_finite($num) ? $num : null;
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
