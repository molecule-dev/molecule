<?php

declare(strict_types=1);

namespace Molecule\Providers;

use DateTimeImmutable;
use DateTimeZone;
use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use JsonException;
use Molecule\Bonds;
use Molecule\Core\ConfigurationError;
use Molecule\Emails;
use RuntimeException;
use stdClass;
use Throwable;

/**
 * AWS SES inbound-email provider implementation (SNS notification path).
 */
final class SesInbound
{
    public const int CERT_FETCH_TIMEOUT_MS = 5000;

    private readonly Bonds $bonds;

    /** @var array<string,mixed> */
    private readonly array $config;

    private readonly ClientInterface $http;

    /** @var array<string,string> */
    private array $certCache = [];

    /**
     * @param  array{
     *   topicArn?:?string,
     *   accountId?:?string
     * }  $config
     */
    public function __construct(?Bonds $bonds = null, array $config = [], ?ClientInterface $http = null)
    {
        $this->bonds = $bonds ?? new Bonds;
        $this->config = $config;
        $this->http = $http ?? new Client;
    }

    /**
     * @return list<array{key:string,description:string,helpUrl?:string,required:bool,example?:string}>
     */
    public static function secretDefinitions(): array
    {
        return [
            [
                'key' => 'AWS_ACCESS_KEY_ID',
                'description' => "AWS access key ID \u{2014} Create an IAM user with the needed policy (SES/S3/SQS) and create an access key under Security credentials.",
                'helpUrl' => 'https://console.aws.amazon.com/iam/',
                'required' => true,
                'example' => 'AKIA...',
            ],
            [
                'key' => 'AWS_SECRET_ACCESS_KEY',
                'description' => "AWS secret access key \u{2014} Shown once when creating the IAM access key \u{2014} store it immediately.",
                'helpUrl' => 'https://console.aws.amazon.com/iam/',
                'required' => true,
            ],
            [
                'key' => 'AWS_SES_REGION',
                'description' => "AWS SES region \u{2014} The AWS region where SES is set up (and out of sandbox for production sending).",
                'required' => true,
                'example' => 'us-east-1',
            ],
            [
                'key' => 'AWS_SES_INBOUND_TOPIC_ARN',
                'description' => "SES inbound SNS topic ARN \u{2014} ARN of the SNS topic your SES receipt rule publishes inbound mail to. One of this or AWS_SES_INBOUND_ACCOUNT_ID must be set; inbound webhook verification fails closed without an origin pin.",
                'helpUrl' => 'https://console.aws.amazon.com/ses/',
                'required' => false,
                'example' => 'arn:aws:sns:us-east-1:123456789012:ses-inbound',
            ],
            [
                'key' => 'AWS_SES_INBOUND_ACCOUNT_ID',
                'description' => "SES inbound AWS account id \u{2014} Your 12-digit AWS account id; SNS notifications published by any other AWS account are rejected. One of this or AWS_SES_INBOUND_TOPIC_ARN must be set; inbound webhook verification fails closed without an origin pin.",
                'helpUrl' => 'https://console.aws.amazon.com/iam/',
                'required' => false,
                'example' => '123456789012',
            ],
        ];
    }

    public function resetSigningCertCache(): void
    {
        $this->certCache = [];
    }

    /**
     * @param  array<string,string|list<string>|null>  $headers
     */
    public function verifySignature(array $headers, string $body): bool
    {
        try {
            $rawDecoded = json_decode($body, false, 512, JSON_THROW_ON_ERROR);
        } catch (JsonException) {
            return false;
        }
        if (! $rawDecoded instanceof stdClass) {
            return false;
        }

        /** @var array<string,mixed> $parsed */
        $parsed = json_decode($body, true, 512, JSON_THROW_ON_ERROR);
        if (! self::isSnsPayload($parsed)) {
            return false;
        }

        $expectedTopic = $this->getExpectedTopicArn();
        $expectedAccount = $this->getExpectedAccountId();

        if ($expectedTopic === null && $expectedAccount === null) {
            throw new ConfigurationError(
                "Neither AWS_SES_INBOUND_TOPIC_ARN nor AWS_SES_INBOUND_ACCOUNT_ID is set \u{2014} "
                .'SES inbound webhook verification is fail-closed without an origin pin. '
                .'Set AWS_SES_INBOUND_TOPIC_ARN to the exact topic ARN your SES receipt rule publishes '
                .'to, or AWS_SES_INBOUND_ACCOUNT_ID to your 12-digit AWS account id, in api/.env.',
            );
        }

        $topicArn = is_string($parsed['TopicArn'] ?? null) ? $parsed['TopicArn'] : null;
        $topicMatches = $expectedTopic !== null && $topicArn === $expectedTopic;
        $accountMatches = $expectedAccount !== null && self::topicArnAccountId($topicArn) === $expectedAccount;
        if (! $topicMatches && ! $accountMatches) {
            return false;
        }

        /** @var string $certUrl */
        $certUrl = $parsed['SigningCertURL'];
        if (! SesInboundUtilities::isAllowedSigningCertUrl($certUrl)) {
            return false;
        }

        $pem = $this->fetchSigningCert($certUrl);
        if ($pem === null) {
            return false;
        }

        $algorithm = match ($parsed['SignatureVersion']) {
            '2' => OPENSSL_ALGO_SHA256,
            '1' => OPENSSL_ALGO_SHA1,
            default => null,
        };
        if ($algorithm === null) {
            return false;
        }

        $canonical = SesInboundUtilities::buildSnsCanonicalString($parsed);

        /** @var string $rawSignature */
        $rawSignature = $parsed['Signature'];
        $signatureBytes = base64_decode($rawSignature, false);
        if ($signatureBytes === '') {
            return false;
        }

        try {
            $publicKey = @openssl_pkey_get_public($pem);
            if ($publicKey === false) {
                return false;
            }

            return @openssl_verify($canonical, $signatureBytes, $publicKey, $algorithm) === 1;
        } catch (Throwable) {
            return false;
        }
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
                throw new RuntimeException('SES inbound webhook body is not valid JSON.', 0, $error);
            }
            if (! $rawDecoded instanceof stdClass) {
                throw new RuntimeException('SES inbound webhook body is not an SNS notification payload.');
            }
            /** @var array<string,mixed> $parsed */
            $parsed = json_decode($body, true, 512, JSON_THROW_ON_ERROR);
        } else {
            if ($body !== [] && array_is_list($body)) {
                throw new RuntimeException('SES inbound webhook body is not an SNS notification payload.');
            }
            /** @var array<string,mixed> $parsed */
            $parsed = $body;
        }

        if (! self::isSnsPayload($parsed)) {
            throw new RuntimeException('SES inbound webhook body is not an SNS notification payload.');
        }

        /** @var string $type */
        $type = $parsed['Type'];
        /** @var string $snsMessageId */
        $snsMessageId = $parsed['MessageId'];
        /** @var string $snsTimestamp */
        $snsTimestamp = $parsed['Timestamp'];

        if ($type === 'SubscriptionConfirmation' || $type === 'UnsubscribeConfirmation') {
            $outHeaders = [];
            if (is_string($parsed['SubscribeURL'] ?? null)) {
                $outHeaders['x-sns-subscribe-url'] = $parsed['SubscribeURL'];
            }

            return [
                'id' => $snsMessageId,
                'from' => '',
                'to' => [],
                'subject' => '__sns:'.$type,
                'headers' => $outHeaders,
                'receivedAt' => self::parseIsoDate($snsTimestamp),
            ];
        }

        /** @var string $innerRaw */
        $innerRaw = $parsed['Message'];
        try {
            $innerDecoded = json_decode($innerRaw, false, 512, JSON_THROW_ON_ERROR);
        } catch (JsonException $error) {
            throw new RuntimeException('SES inbound notification `Message` is not valid JSON.', 0, $error);
        }

        if (! $innerDecoded instanceof stdClass) {
            throw new RuntimeException('SES inbound notification is missing the `mail` field.');
        }

        /** @var array<string,mixed> $sesMessage */
        $sesMessage = json_decode($innerRaw, true, 512, JSON_THROW_ON_ERROR);
        if (! is_array($sesMessage['mail'] ?? null) || ($sesMessage['mail'] !== [] && array_is_list($sesMessage['mail']))) {
            throw new RuntimeException('SES inbound notification is missing the `mail` field.');
        }

        /** @var array<string,mixed> $mail */
        $mail = $sesMessage['mail'];
        $sesReceivedAt = self::parseIsoDate(is_string($mail['timestamp'] ?? null) ? $mail['timestamp'] : '');
        $sesMessageId = is_string($mail['messageId'] ?? null) ? $mail['messageId'] : '';

        if (is_string($sesMessage['content'] ?? null) && $sesMessage['content'] !== '') {
            $rawMime = SesInboundUtilities::base64ToBuffer($sesMessage['content']);
            $email = SesInboundUtilities::parseRawMimeContent($rawMime, [
                'id' => $sesMessageId,
                'receivedAt' => $sesReceivedAt,
            ]);
            if (! is_string($email['messageId'] ?? null) || $email['messageId'] === '') {
                $email['messageId'] = $sesMessageId;
            }

            return $email;
        }

        // Header-only notification — synthesize from SES metadata.
        /** @var array<string,mixed> $ch */
        $ch = is_array($mail['commonHeaders'] ?? null) ? $mail['commonHeaders'] : [];
        $outHeaders = self::headersFromSesMail($mail);
        $messageIdFromCommon = SesInboundUtilities::unwrapMessageId(is_string($ch['messageId'] ?? null) ? $ch['messageId'] : null);
        $inReplyTo = SesInboundUtilities::unwrapMessageId(is_string($ch['inReplyTo'] ?? null) ? $ch['inReplyTo'] : null);
        $references = array_map(
            static fn (string $ref): string => SesInboundUtilities::unwrapMessageId($ref) ?? $ref,
            SesInboundUtilities::splitReferences(is_string($ch['references'] ?? null) ? $ch['references'] : null),
        );

        $from = (is_array($ch['from'] ?? null) && isset($ch['from'][0]) && is_string($ch['from'][0]))
            ? $ch['from'][0]
            : (is_string($mail['source'] ?? null) ? $mail['source'] : '');

        if (is_array($ch['to'] ?? null) && $ch['to'] !== []) {
            $to = array_values(array_filter($ch['to'], 'is_string'));
        } elseif (is_array($mail['destination'] ?? null)) {
            $to = array_values(array_filter($mail['destination'], 'is_string'));
        } else {
            $to = [];
        }

        $email = [
            'id' => $sesMessageId,
            'from' => $from,
            'to' => $to,
            'subject' => is_string($ch['subject'] ?? null) ? $ch['subject'] : '',
            'headers' => $outHeaders,
            'receivedAt' => $sesReceivedAt,
        ];

        if (is_array($ch['cc'] ?? null) && $ch['cc'] !== []) {
            $cc = array_values(array_filter($ch['cc'], 'is_string'));
            if ($cc !== []) {
                $email['cc'] = $cc;
            }
        }
        $email['messageId'] = ($messageIdFromCommon !== null && $messageIdFromCommon !== '')
            ? $messageIdFromCommon
            : $sesMessageId;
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
                    'content' => SesInboundUtilities::base64ToBuffer((string) ($a['contentBase64'] ?? '')),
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

    private function fetchSigningCert(string $url): ?string
    {
        if (! SesInboundUtilities::isAllowedSigningCertUrl($url)) {
            return null;
        }
        if (array_key_exists($url, $this->certCache)) {
            return $this->certCache[$url];
        }

        try {
            $response = $this->http->request('GET', $url, [
                'http_errors' => false,
                'timeout' => self::CERT_FETCH_TIMEOUT_MS / 1000,
            ]);
            $status = $response->getStatusCode();
            if ($status < 200 || $status >= 300) {
                return null;
            }
            $pem = (string) $response->getBody();
            if (! str_contains($pem, 'BEGIN CERTIFICATE')) {
                return null;
            }
            $this->certCache[$url] = $pem;

            return $pem;
        } catch (Throwable) {
            return null;
        }
    }

    /**
     * @param  array<string,mixed>  $value
     */
    private static function isSnsPayload(array $value): bool
    {
        return is_string($value['Type'] ?? null)
            && is_string($value['MessageId'] ?? null)
            && is_string($value['Message'] ?? null)
            && is_string($value['Timestamp'] ?? null)
            && is_string($value['Signature'] ?? null)
            && is_string($value['SigningCertURL'] ?? null)
            && is_string($value['SignatureVersion'] ?? null);
    }

    private static function topicArnAccountId(?string $arn): ?string
    {
        if ($arn === null || $arn === '') {
            return null;
        }
        $parts = explode(':', $arn);
        $account = count($parts) >= 6 ? $parts[4] : null;

        return $account !== null && preg_match('/^\d{12}$/u', $account) === 1 ? $account : null;
    }

    /**
     * @param  array<string,mixed>  $mail
     * @return array<string,string|list<string>>
     */
    private static function headersFromSesMail(array $mail): array
    {
        $out = [];
        if (is_array($mail['headers'] ?? null)) {
            foreach ($mail['headers'] as $h) {
                if (! is_array($h) || ! is_string($h['name'] ?? null) || ! is_string($h['value'] ?? null)) {
                    continue;
                }
                $lower = strtolower($h['name']);
                if (! array_key_exists($lower, $out)) {
                    $out[$lower] = $h['value'];
                } elseif (is_array($out[$lower])) {
                    $out[$lower][] = $h['value'];
                } else {
                    $out[$lower] = [$out[$lower], $h['value']];
                }
            }
        }

        $ch = is_array($mail['commonHeaders'] ?? null) ? $mail['commonHeaders'] : null;
        if ($ch !== null) {
            if (is_string($ch['subject'] ?? null) && ! array_key_exists('subject', $out)) {
                $out['subject'] = $ch['subject'];
            }
            if (is_string($ch['messageId'] ?? null) && ! array_key_exists('message-id', $out)) {
                $out['message-id'] = $ch['messageId'];
            }
            if (is_string($ch['inReplyTo'] ?? null) && ! array_key_exists('in-reply-to', $out)) {
                $out['in-reply-to'] = $ch['inReplyTo'];
            }
            if (is_string($ch['references'] ?? null) && ! array_key_exists('references', $out)) {
                $out['references'] = $ch['references'];
            }
        }

        return $out;
    }

    private static function parseIsoDate(string $value): DateTimeImmutable
    {
        try {
            if ($value !== '' && preg_match('/\d/', $value) === 1) {
                return (new DateTimeImmutable($value))->setTimezone(new DateTimeZone('UTC'));
            }
        } catch (Throwable) {
            // Fall through to current UTC timestamp.
        }

        return new DateTimeImmutable('now', new DateTimeZone('UTC'));
    }

    private function getExpectedTopicArn(): ?string
    {
        $raw = $this->resolveSetting('topicArn', 'AWS_SES_INBOUND_TOPIC_ARN');
        if ($raw === null) {
            return null;
        }
        $trimmed = trim($raw);

        return $trimmed !== '' ? $trimmed : null;
    }

    private function getExpectedAccountId(): ?string
    {
        $raw = $this->resolveSetting('accountId', 'AWS_SES_INBOUND_ACCOUNT_ID');
        if ($raw === null) {
            return null;
        }
        $trimmed = trim($raw);

        return $trimmed !== '' ? $trimmed : null;
    }

    private function resolveSetting(string $configKey, string $envKey): ?string
    {
        if (array_key_exists($configKey, $this->config) && $this->config[$configKey] !== null) {
            return $this->config[$configKey];
        }

        $envVal = $_ENV[$envKey] ?? getenv($envKey);

        return is_string($envVal) ? $envVal : null;
    }
}
