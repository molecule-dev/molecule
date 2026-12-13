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

final readonly class DiscordChannel
{
    private const string DEFAULT_API_BASE = 'https://discord.com/api/v10';

    private const int DEFAULT_TIMEOUT_MS = 10000;

    private const int INTERACTION_APPLICATION_COMMAND = 2;

    private const int INTERACTION_MESSAGE_COMPONENT = 3;

    public string $name;

    private ?string $botToken;

    private ?string $publicKeyHex;

    private string $apiBaseUrl;

    private mixed $rest;

    private int $timeoutMs;

    /**
     * @param  array{botToken?:?string,publicKey?:?string,apiBaseUrl?:?string,rest?:object|callable|null,timeoutMs?:?int}  $config
     */
    public function __construct(
        #[\SensitiveParameter] array $config = [],
        private ClientInterface $client = new Client,
    ) {
        $this->name = 'discord';
        $this->botToken = is_string($config['botToken'] ?? null) ? $config['botToken'] : self::env('CHANNEL_DISCORD_BOT_TOKEN');
        $this->publicKeyHex = is_string($config['publicKey'] ?? null) ? $config['publicKey'] : self::env('CHANNEL_DISCORD_PUBLIC_KEY');
        $this->apiBaseUrl = is_string($config['apiBaseUrl'] ?? null) ? $config['apiBaseUrl'] : self::DEFAULT_API_BASE;
        $this->rest = $config['rest'] ?? null;
        $this->timeoutMs = is_int($config['timeoutMs'] ?? null) ? $config['timeoutMs'] : self::DEFAULT_TIMEOUT_MS;
    }

    /**
     * @param  array<string,mixed>  $message
     * @return array{messageId:string,deliveredAt:string}
     */
    public function sendMessage(string $to, array $message): array
    {
        if ($to === '') {
            throw new RuntimeException('Discord channel ID is required.');
        }
        if (($this->botToken === null || $this->botToken === '') && $this->rest === null) {
            throw new RuntimeException(
                'Discord bot token not configured. Set CHANNEL_DISCORD_BOT_TOKEN or provide a REST client.',
            );
        }

        $body = self::buildOutboundBody($message);
        $route = '/channels/'.self::encodeUriComponent($to).'/messages';

        if ($this->rest !== null) {
            $responseJson = $this->callRestClient($route, $body);
        } else {
            $responseJson = $this->fetchPost($route, $body);
        }

        $messageId = is_string($responseJson['id'] ?? null) ? $responseJson['id'] : '';
        $timestamp = is_string($responseJson['timestamp'] ?? null) && $responseJson['timestamp'] !== ''
            ? self::formatIsoString($responseJson['timestamp'])
            : self::formatNow();

        return ['messageId' => $messageId, 'deliveredAt' => $timestamp];
    }

    /**
     * @param  array<string,string>  $headers
     */
    public function verifyWebhookSignature(array $headers, string $body): bool
    {
        if ($this->publicKeyHex === null || $this->publicKeyHex === '') {
            return false;
        }

        $rawSig = self::pickHeader($headers, 'x-signature-ed25519');
        $signatureHex = $rawSig !== null ? trim($rawSig) : null;
        $timestamp = self::pickHeader($headers, 'x-signature-timestamp');

        if ($signatureHex === null || $signatureHex === '' || $timestamp === null || $timestamp === '') {
            return false;
        }
        if (preg_match('/^[0-9a-fA-F]{128}$/D', $signatureHex) !== 1) {
            return false;
        }
        if (preg_match('/^[0-9a-fA-F]{64}$/D', $this->publicKeyHex) !== 1) {
            return false;
        }

        $signatureBytes = hex2bin($signatureHex);
        $publicKeyBytes = hex2bin($this->publicKeyHex);
        if (
            $signatureBytes === false
            || $publicKeyBytes === false
            || strlen($signatureBytes) !== SODIUM_CRYPTO_SIGN_BYTES
            || strlen($publicKeyBytes) !== SODIUM_CRYPTO_SIGN_PUBLICKEYBYTES
        ) {
            return false;
        }

        try {
            return sodium_crypto_sign_verify_detached($signatureBytes, $timestamp.$body, $publicKeyBytes);
        } catch (Throwable) {
            return false;
        }
    }

    /**
     * @return array<string,mixed>
     */
    public function parseInbound(mixed $payload): array
    {
        if (! is_array($payload) && ! ($payload instanceof stdClass)) {
            throw new RuntimeException('Discord inbound payload must be an object.');
        }

        $interaction = self::toArray($payload);

        $channel = self::asArray($interaction['channel'] ?? null);
        $channelId = self::firstString([
            $channel['id'] ?? null,
            $interaction['channel_id'] ?? null,
        ]) ?? '';

        $member = self::asArray($interaction['member'] ?? null);
        $memberUser = self::asArray($member['user'] ?? null);
        $user = self::asArray($interaction['user'] ?? null);
        $author = self::asArray($interaction['author'] ?? null);
        $userId = self::firstString([
            $memberUser['id'] ?? null,
            $user['id'] ?? null,
            $author['id'] ?? null,
        ]) ?? '';

        $message = self::asArray($interaction['message'] ?? null);
        $attachments = self::normaliseAttachments($message['attachments'] ?? null);

        $data = self::asArray($interaction['data'] ?? null);
        $type = $interaction['type'] ?? null;
        $text = null;
        if ($type === self::INTERACTION_APPLICATION_COMMAND) {
            $cmdName = $data['name'] ?? null;
            if (is_string($cmdName) && $cmdName !== '') {
                $text = '/'.$cmdName;
            }
        } elseif ($type === self::INTERACTION_MESSAGE_COMPONENT) {
            $customId = $data['custom_id'] ?? null;
            if (is_string($customId)) {
                $text = $customId;
            }
        } elseif (is_string($interaction['content'] ?? null)) {
            $text = $interaction['content'];
        }

        $result = [
            'from' => $userId,
            'channel' => 'discord',
        ];
        if ($text !== null) {
            $result['text'] = $text;
        }
        if ($attachments !== []) {
            $result['attachments'] = $attachments;
        }
        if ($channelId !== '') {
            $result['thread_id'] = $channelId;
        }
        $result['payload'] = $payload;
        $result['receivedAt'] = self::formatNow();

        return $result;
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
     * @param  array<string,mixed>  $body
     * @return array<string,mixed>
     */
    private function callRestClient(string $route, array $body): array
    {
        $options = ['body' => $body];
        if (is_callable($this->rest)) {
            $raw = ($this->rest)($route, $options);
        } elseif (is_object($this->rest) && is_callable([$this->rest, 'post'])) {
            $raw = [$this->rest, 'post']($route, $options);
        } else {
            throw new RuntimeException('Discord REST client must be callable or implement post().');
        }

        return is_array($raw) || $raw instanceof stdClass ? self::toArray($raw) : [];
    }

    /**
     * @param  array<string,mixed>  $body
     * @return array<string,mixed>
     */
    private function fetchPost(string $route, array $body): array
    {
        $encodedBody = json_encode(
            $body === [] ? new stdClass : $body,
            JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE,
        );

        try {
            $response = $this->client->request('POST', $this->apiBaseUrl.$route, [
                'headers' => [
                    'Authorization' => 'Bot '.$this->botToken,
                    'Content-Type' => 'application/json',
                ],
                'body' => $encodedBody,
                'timeout' => $this->timeoutMs / 1000,
                'allow_redirects' => false,
                'http_errors' => false,
            ]);
        } catch (Throwable $error) {
            throw new RuntimeException(sprintf('Discord channel request failed (%s).', self::errorType($error)));
        }

        $status = $response->getStatusCode();
        if ($status < 200 || $status >= 300) {
            throw new RuntimeException(sprintf('Discord channel request returned HTTP %d.', $status));
        }

        $rawBody = (string) $response->getBody();
        try {
            $decoded = json_decode($rawBody, false, 512, JSON_THROW_ON_ERROR);
        } catch (JsonException) {
            throw new RuntimeException('Discord channel returned invalid JSON.');
        }

        if (! ($decoded instanceof stdClass)) {
            throw new TypeError('Discord channel returned an invalid response.');
        }

        return self::toArray($decoded);
    }

    /**
     * @param  array<string,mixed>  $message
     * @return array<string,mixed>
     */
    private static function buildOutboundBody(array $message): array
    {
        $body = [];

        if (is_string($message['text'] ?? null) && $message['text'] !== '') {
            $body['content'] = $message['text'];
        }

        if (is_array($message['buttons'] ?? null) && count($message['buttons']) > 0) {
            $components = [];
            foreach ($message['buttons'] as $button) {
                if (! is_array($button)) {
                    continue;
                }
                $components[] = [
                    'type' => 2,
                    'style' => 1,
                    'label' => $button['label'] ?? '',
                    'custom_id' => $button['value'] ?? '',
                ];
            }
            $body['components'] = [[
                'type' => 1,
                'components' => $components,
            ]];
        }

        if (is_array($message['attachments'] ?? null) && count($message['attachments']) > 0) {
            $embeds = [];
            foreach ($message['attachments'] as $attachment) {
                if (! is_array($attachment) || ! is_string($attachment['url'] ?? null) || $attachment['url'] === '') {
                    continue;
                }
                $embed = ['url' => $attachment['url']];
                if (is_string($attachment['caption'] ?? null) && $attachment['caption'] !== '') {
                    $embed['description'] = $attachment['caption'];
                }
                if (is_string($attachment['contentType'] ?? null) && str_starts_with($attachment['contentType'], 'image/')) {
                    $embed['image'] = ['url' => $attachment['url']];
                }
                $embeds[] = $embed;
            }
            if ($embeds !== []) {
                $body['embeds'] = $embeds;
            }
        }

        if (is_string($message['thread_id'] ?? null) && $message['thread_id'] !== '') {
            $body['thread_id'] = $message['thread_id'];
        }

        return $body;
    }

    /**
     * @return list<array<string,mixed>>
     */
    private static function normaliseAttachments(mixed $attachments): array
    {
        if (! is_array($attachments) || $attachments === []) {
            return [];
        }

        $out = [];
        foreach ($attachments as $attachment) {
            if (! is_array($attachment) && ! ($attachment instanceof stdClass)) {
                continue;
            }
            $row = self::toArray($attachment);
            $item = [];
            if (array_key_exists('filename', $row) && $row['filename'] !== null) {
                $item['filename'] = $row['filename'];
            }
            if (array_key_exists('content_type', $row) && $row['content_type'] !== null) {
                $item['contentType'] = $row['content_type'];
            }
            if (array_key_exists('url', $row) && $row['url'] !== null) {
                $item['url'] = $row['url'];
            }
            $out[] = $item;
        }

        return $out;
    }

    /**
     * @param  array<string,string>  $headers
     */
    private static function pickHeader(array $headers, string $name): ?string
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

    private static function formatIsoString(string $iso): string
    {
        try {
            return (new DateTimeImmutable($iso))->setTimezone(new DateTimeZone('UTC'))->format('Y-m-d\TH:i:s.v\Z');
        } catch (Throwable) {
            return self::formatNow();
        }
    }

    private static function errorType(Throwable $error): string
    {
        $class = $error::class;
        $pos = strrpos($class, '\\');

        return $pos === false ? $class : substr($class, $pos + 1);
    }

    /**
     * @param  list<mixed>  $candidates
     */
    private static function firstString(array $candidates): ?string
    {
        foreach ($candidates as $candidate) {
            if (is_string($candidate)) {
                return $candidate;
            }
        }

        return null;
    }

    /**
     * @return array<string,mixed>
     */
    private static function asArray(mixed $value): array
    {
        if (is_array($value) || $value instanceof stdClass) {
            return self::toArray($value);
        }

        return [];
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
            if ($item instanceof stdClass || is_array($item)) {
                $out[$k] = self::toArrayRecursive($item);
            } else {
                $out[$k] = $item;
            }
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
