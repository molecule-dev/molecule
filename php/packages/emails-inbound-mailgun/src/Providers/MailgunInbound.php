<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use DateTimeImmutable;
use DateTimeZone;
use JsonException;
use Molecule\Bonds;
use Molecule\Core\ConfigurationError;
use Molecule\Emails;
use RuntimeException;
use stdClass;

/**
 * Mailgun Routes inbound-email provider implementation.
 */
final readonly class MailgunInbound
{
    private Bonds $bonds;

    /** @var array<string,mixed> */
    private array $config;

    /** @var (Closure():int)|null */
    private ?Closure $clock;

    /**
     * @param  array{
     *   apiKey?:?string,
     *   webhookSigningKey?:?string,
     *   domain?:?string,
     *   replayWindowSeconds?:int|string|null,
     *   now?:Closure():int
     * }  $config
     */
    public function __construct(?Bonds $bonds = null, array $config = [])
    {
        $this->bonds = $bonds ?? new Bonds;
        $this->config = $config;
        $this->clock = $config['now'] ?? null;
    }

    /**
     * @return list<array{key:string,description:string,helpUrl?:string,required:bool,example?:string}>
     */
    public static function secretDefinitions(): array
    {
        return [
            [
                'key' => 'MAILGUN_API_KEY',
                'description' => "Mailgun API key \u{2014} Mailgun dashboard \u{2192} Settings \u{2192} API Security \u{2192} create/copy a sending API key.",
                'helpUrl' => 'https://app.mailgun.com/settings/api_security',
                'required' => true,
            ],
            [
                'key' => 'MAILGUN_DOMAIN',
                'description' => "Mailgun sending domain \u{2014} Add and verify a sending domain in Mailgun (sandbox domains work for testing to authorized recipients).",
                'helpUrl' => 'https://app.mailgun.com/mg/sending/domains',
                'required' => true,
                'example' => 'mg.example.com',
            ],
            [
                'key' => 'MAILGUN_WEBHOOK_SIGNING_KEY',
                'description' => "Mailgun HTTP webhook signing key \u{2014} Mailgun dashboard \u{2192} Settings \u{2192} API Security \u{2192} HTTP webhook signing key (optional; falls back to MAILGUN_API_KEY when unset).",
                'helpUrl' => 'https://app.mailgun.com/settings/api_security',
                'required' => false,
            ],
            [
                'key' => 'MAILGUN_INBOUND_REPLAY_WINDOW_SECONDS',
                'description' => "Mailgun inbound replay window \u{2014} Max age (seconds) of accepted inbound webhook signatures \u{2014} replay protection; the default is fine.",
                'required' => false,
                'example' => '300',
            ],
        ];
    }

    /**
     * @param  array<string,string|list<string>|null>  $headers
     */
    public function verifySignature(array $headers, string $body): bool
    {
        $signingKey = $this->getSigningKey();

        $fields = MailgunInboundUtilities::parseFormBody($body);
        $timestamp = $fields['timestamp'] ?? '';
        $token = $fields['token'] ?? '';
        $signature = $fields['signature'] ?? '';

        if ($timestamp === '' || $token === '' || $signature === '') {
            return false;
        }

        $ts = self::parseInt($timestamp);
        if ($ts === null) {
            return false;
        }

        $nowSeconds = intdiv($this->nowMs(), 1000);
        if (abs($nowSeconds - $ts) > $this->getReplayWindowSeconds()) {
            return false;
        }

        $expected = hash_hmac('sha256', $timestamp.$token, $signingKey);

        return self::safeEqualHex($expected, strtolower($signature));
    }

    /**
     * @param  array<string,string|list<string>|null>  $headers
     * @param  string|array<mixed>  $body
     * @return array<string,mixed>
     */
    public function parseWebhookPayload(array $headers, string|array $body): array
    {
        $fields = MailgunInboundUtilities::parseFormBody($body);
        $messageHeaders = MailgunInboundUtilities::parseMailgunMessageHeaders($fields['message-headers'] ?? null);

        $messageId = MailgunInboundUtilities::unwrapMessageId($fields['Message-Id'] ?? $fields['message-id'] ?? null);
        $inReplyTo = MailgunInboundUtilities::unwrapMessageId($fields['In-Reply-To'] ?? $fields['in-reply-to'] ?? null);
        $references = array_map(
            static fn (string $ref): string => MailgunInboundUtilities::unwrapMessageId($ref) ?? $ref,
            MailgunInboundUtilities::splitReferences($fields['References'] ?? $fields['references'] ?? null),
        );

        $timestampSeconds = self::parseInt($fields['timestamp'] ?? '');
        $receivedAt = $timestampSeconds !== null
            ? DateTimeImmutable::createFromTimestamp($timestampSeconds)->setTimezone(new DateTimeZone('UTC'))
            : $this->nowDateTime();

        $from = $fields['From'] ?? $fields['from'] ?? $fields['sender'] ?? '';
        $subject = $fields['Subject'] ?? $fields['subject'] ?? '';
        $dateHeaderRaw = $messageHeaders['date'] ?? null;
        $dateHeader = is_array($dateHeaderRaw) ? ($dateHeaderRaw[0] ?? null) : $dateHeaderRaw;

        $email = [
            'id' => $messageId ?? self::deriveStableFallbackId($from, $dateHeader, $subject),
            'from' => $from,
            'to' => MailgunInboundUtilities::splitAddressList($fields['To'] ?? $fields['to'] ?? $fields['recipient'] ?? null),
            'subject' => $subject,
            'headers' => $messageHeaders,
            'receivedAt' => $receivedAt,
        ];

        $cc = MailgunInboundUtilities::splitAddressList($fields['Cc'] ?? $fields['cc'] ?? null);
        if ($cc !== []) {
            $email['cc'] = $cc;
        }

        if (array_key_exists('body-plain', $fields)) {
            $email['textBody'] = $fields['body-plain'];
        }
        if (array_key_exists('body-html', $fields)) {
            $email['htmlBody'] = $fields['body-html'];
        }

        $attachments = self::parseFormAttachments($fields);
        if ($attachments !== []) {
            $email['attachments'] = $attachments;
        }

        if ($messageId !== null && $messageId !== '') {
            $email['messageId'] = $messageId;
        }
        if ($inReplyTo !== null && $inReplyTo !== '') {
            $email['inReplyTo'] = $inReplyTo;
        }
        if ($references !== []) {
            $email['references'] = $references;
        }

        return $email;
    }

    /**
     * @param  array<string,mixed>  $email
     * @param  array<string,mixed>  $reply
     * @return array{id:string}
     */
    public function replyTo(array $email, array $reply): array
    {
        $toList = is_array($email['to'] ?? null) ? array_values($email['to']) : [];
        $fallbackFrom = isset($toList[0]) && is_string($toList[0]) ? $toList[0] : null;
        $fromAddress = isset($reply['from']) && is_string($reply['from']) ? $reply['from'] : $fallbackFrom;

        if ($fromAddress === null || $fromAddress === '') {
            throw new RuntimeException(
                'Cannot dispatch inbound reply: no `from` address was supplied and the original email has no recipient to fall back to.',
            );
        }

        $origSubject = is_string($email['subject'] ?? null) ? $email['subject'] : '';
        $subject = isset($reply['subject']) && is_string($reply['subject']) ? $reply['subject'] : 'Re: '.$origSubject;

        $threadingHeaders = [];
        if (is_string($email['messageId'] ?? null) && $email['messageId'] !== '') {
            $origMsgId = $email['messageId'];
            $threadingHeaders['In-Reply-To'] = '<'.$origMsgId.'>';
            $refs = [];
            if (is_array($email['references'] ?? null)) {
                foreach ($email['references'] as $ref) {
                    if (is_string($ref)) {
                        $refs[] = $ref;
                    }
                }
            }
            $refs[] = $origMsgId;
            $threadingHeaders['References'] = implode(' ', array_map(static fn (string $id): string => '<'.$id.'>', $refs));
        }

        $replyHeaders = is_array($reply['headers'] ?? null) ? $reply['headers'] : [];
        $headers = array_merge($threadingHeaders, $replyHeaders);

        $message = [
            'from' => $fromAddress,
            'to' => is_string($email['from'] ?? null) ? $email['from'] : '',
            'subject' => $subject,
        ];
        if (array_key_exists('textBody', $reply) && $reply['textBody'] !== null) {
            $message['text'] = (string) $reply['textBody'];
        }
        if (array_key_exists('htmlBody', $reply) && $reply['htmlBody'] !== null) {
            $message['html'] = (string) $reply['htmlBody'];
        }
        if (is_array($reply['attachments'] ?? null) && $reply['attachments'] !== []) {
            $attachments = [];
            foreach ($reply['attachments'] as $a) {
                if (! is_array($a)) {
                    continue;
                }
                $entry = [
                    'filename' => (string) ($a['name'] ?? ''),
                    'content' => base64_decode((string) ($a['contentBase64'] ?? ''), false),
                    'contentType' => (string) ($a['contentType'] ?? 'application/octet-stream'),
                ];
                if (isset($a['contentId']) && is_string($a['contentId'])) {
                    $entry['cid'] = $a['contentId'];
                }
                $attachments[] = $entry;
            }
            if ($attachments !== []) {
                $message['attachments'] = $attachments;
            }
        }
        if ($headers !== []) {
            $message['headers'] = $headers;
        }

        $result = (new Emails($this->bonds))->sendMail($message);

        return [
            'id' => is_string($result['messageId'] ?? null) ? $result['messageId'] : '',
        ];
    }

    public function supportsReply(): bool
    {
        return true;
    }

    /**
     * @param  array<string,string>  $fields
     * @return list<array<string,mixed>>
     */
    private static function parseFormAttachments(array $fields): array
    {
        $out = [];
        $count = self::parseInt($fields['attachment-count'] ?? '0');
        if ($count === null || $count <= 0) {
            return $out;
        }

        for ($i = 1; $i <= $count; $i += 1) {
            $raw = $fields['attachment-'.$i] ?? '';
            if ($raw === '') {
                continue;
            }

            try {
                $candidate = json_decode($raw, false, 512, JSON_THROW_ON_ERROR);
            } catch (JsonException) {
                continue;
            }

            if (! $candidate instanceof stdClass) {
                continue;
            }

            $parsed = (array) $candidate;
            $attachment = [
                'name' => is_string($parsed['name'] ?? null) ? $parsed['name'] : 'attachment-'.$i,
                'contentType' => is_string($parsed['content-type'] ?? null)
                    ? $parsed['content-type']
                    : 'application/octet-stream',
                'contentBase64' => is_string($parsed['content'] ?? null) ? $parsed['content'] : '',
            ];
            if (is_int($parsed['size'] ?? null) || is_float($parsed['size'] ?? null)) {
                $attachment['sizeBytes'] = $parsed['size'];
            }
            if (is_string($parsed['content-id'] ?? null)) {
                $attachment['contentId'] = $parsed['content-id'];
            }

            $out[] = $attachment;
        }

        return $out;
    }

    private static function deriveStableFallbackId(string $from, ?string $dateHeader, string $subject): string
    {
        $digest = hash('sha256', $from."\0".($dateHeader ?? '')."\0".$subject);

        return 'mailgun-'.substr($digest, 0, 32);
    }

    private static function safeEqualHex(string $a, string $b): bool
    {
        if (strlen($a) !== strlen($b) || strlen($a) % 2 !== 0) {
            return false;
        }
        if (! ctype_xdigit($a) || ! ctype_xdigit($b)) {
            return false;
        }

        $left = hex2bin($a);
        $right = hex2bin($b);
        if ($left === false || $right === false || strlen($left) !== strlen($right)) {
            return false;
        }

        return hash_equals($left, $right);
    }

    private static function parseInt(string $value): ?int
    {
        if (preg_match('/^\s*([+-]?\d+)/', $value, $match) !== 1) {
            return null;
        }

        return (int) $match[1];
    }

    private function getSigningKey(): string
    {
        $webhookKey = $this->resolveSetting('webhookSigningKey', 'MAILGUN_WEBHOOK_SIGNING_KEY');
        if ($webhookKey !== null && $webhookKey !== '') {
            return $webhookKey;
        }

        $apiKey = $this->resolveSetting('apiKey', 'MAILGUN_API_KEY');
        if ($apiKey !== null && $apiKey !== '') {
            return $apiKey;
        }

        throw self::configNotConfiguredError('MAILGUN_API_KEY', 'inbound email');
    }

    private function getReplayWindowSeconds(): int
    {
        $raw = $this->resolveSetting('replayWindowSeconds', 'MAILGUN_INBOUND_REPLAY_WINDOW_SECONDS');
        if ($raw === null || $raw === '') {
            return MailgunInboundUtilities::DEFAULT_REPLAY_WINDOW_SECONDS;
        }
        $parsed = self::parseInt($raw);

        return $parsed !== null && $parsed > 0 ? $parsed : MailgunInboundUtilities::DEFAULT_REPLAY_WINDOW_SECONDS;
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
