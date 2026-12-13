<?php

declare(strict_types=1);

namespace Molecule\Utilities;

use Closure;
use Throwable;

/**
 * Direct-SMTP send client matching `@molecule/api-smtp`.
 *
 * Validates connection config, builds normalized transport options, redacts
 * credentials from SMTP diagnostics and responses, and normalizes all
 * transport errors into {@see SmtpError} with stable codes.
 */
final class SmtpClient
{
    private readonly SmtpTransport $transport;

    /** @var list<string> */
    private readonly array $secrets;

    private readonly string $marker;

    private bool $disconnected = false;

    /**
     * @param  array<string,mixed>|null  $config
     * @param  (Closure(array<string,mixed>):SmtpTransport)|null  $createTransport
     */
    public function __construct(?array $config, ?Closure $createTransport = null)
    {
        $validated = self::validateConfig($config);
        $options = self::buildTransportOptions($validated);
        $this->transport = $createTransport !== null
            ? $createTransport($options)
            : new SocketSmtpTransport($options);

        $auth = is_array($validated['auth'] ?? null) ? $validated['auth'] : null;
        $credential = '';
        if ($auth !== null) {
            if (array_key_exists('accessToken', $auth) && is_string($auth['accessToken'])) {
                $credential = $auth['accessToken'];
            } elseif (is_string($auth['pass'] ?? null)) {
                $credential = $auth['pass'];
            }
        }

        if ($credential !== '') {
            $user = is_string($auth['user'] ?? null) ? $auth['user'] : '';
            $secrets = [
                $credential,
                base64_encode($credential),
                base64_encode("\0".$user."\0".$credential),
                base64_encode('user='.$user."\x01auth=Bearer ".$credential."\x01\x01"),
            ];
            usort($secrets, static fn (string $a, string $b): int => strlen($b) <=> strlen($a));
            $this->secrets = $secrets;
        } else {
            $this->secrets = [];
        }

        $marker = '[REDACTED]';
        foreach ($this->secrets as $secret) {
            if (str_contains('[REDACTED]', $secret)) {
                $marker = '';
                break;
            }
        }
        $this->marker = $marker;
    }

    /**
     * Connect to a user-supplied SMTP server and return a normalized client.
     *
     * @param  array<string,mixed>|null  $config
     * @param  (Closure(array<string,mixed>):SmtpTransport)|null  $createTransport
     */
    public static function connect(?array $config, ?Closure $createTransport = null): self
    {
        return new self($config, $createTransport);
    }

    /**
     * Build normalized transport options from an SMTP config.
     *
     * @param  array<string,mixed>  $config
     * @return array<string,mixed>
     */
    public static function buildTransportOptions(array $config): array
    {
        $options = [
            'host' => $config['host'],
            'port' => $config['port'],
            'secure' => ($config['secure'] ?? false) === true,
            'requireTLS' => ($config['requireTLS'] ?? false) === true,
            'connectionTimeout' => $config['connectionTimeoutMs'] ?? 30_000,
            'socketTimeout' => $config['socketTimeoutMs'] ?? 30_000,
            'greetingTimeout' => $config['greetingTimeoutMs'] ?? 30_000,
        ];

        $auth = $config['auth'] ?? null;
        if (is_array($auth)) {
            if (array_key_exists('accessToken', $auth)) {
                $options['auth'] = [
                    'type' => 'OAuth2',
                    'user' => $auth['user'],
                    'accessToken' => $auth['accessToken'],
                ];
            } else {
                $options['auth'] = [
                    'user' => $auth['user'],
                    'pass' => $auth['pass'],
                ];
            }
        }

        return $options;
    }

    /**
     * Verify connection and credentials via SMTP handshake.
     */
    public function verify(): void
    {
        $this->assertConnected();
        try {
            $this->transport->verify();
        } catch (Throwable $err) {
            throw $this->normalizeError($err, 'connection-failed');
        }
    }

    /**
     * Send a single email message and return normalized delivery info.
     *
     * @param  array<string,mixed>  $message
     * @return array{messageId:string,accepted:list<string>,rejected:list<string>,response:string}
     */
    public function sendMail(array $message): array
    {
        $this->assertConnected();
        try {
            $info = $this->transport->sendMail(self::toSendMailOptions($message));
        } catch (Throwable $err) {
            throw $this->normalizeError($err, 'send-failed');
        }

        return [
            'messageId' => is_string($info['messageId'] ?? null) ? $info['messageId'] : '',
            'accepted' => self::flattenAddresses($info['accepted'] ?? []),
            'rejected' => self::flattenAddresses($info['rejected'] ?? []),
            'response' => $this->sanitize(is_string($info['response'] ?? null) ? $info['response'] : ''),
        ];
    }

    /**
     * Close the transport cleanly. Idempotent.
     */
    public function disconnect(): void
    {
        if ($this->disconnected) {
            return;
        }
        try {
            $this->transport->close();
            $this->disconnected = true;
        } catch (Throwable $err) {
            throw $this->normalizeError($err, 'disconnected');
        }
    }

    /**
     * @param  array<string,mixed>|null  $config
     * @return array<string,mixed>
     */
    private static function validateConfig(?array $config): array
    {
        if ($config === null) {
            throw new SmtpError('invalid-config', 'SmtpConfig is required');
        }
        if (! isset($config['host']) || ! is_string($config['host']) || $config['host'] === '') {
            throw new SmtpError('invalid-config', 'SmtpConfig.host must be a non-empty string');
        }
        $port = $config['port'] ?? null;
        if ((! is_int($port) && ! is_float($port)) || ! is_finite((float) $port) || $port <= 0) {
            throw new SmtpError('invalid-config', 'SmtpConfig.port must be a positive number');
        }
        if (array_key_exists('auth', $config) && $config['auth'] !== null) {
            if (! is_array($config['auth'])) {
                throw new SmtpError('invalid-config', 'SmtpConfig.auth must be an object or null');
            }
            if (! array_key_exists('user', $config['auth']) || ! is_string($config['auth']['user'])) {
                throw new SmtpError('invalid-config', 'SmtpConfig.auth.user must be a string');
            }
            $hasPass = array_key_exists('pass', $config['auth']) && is_string($config['auth']['pass']);
            $hasToken = array_key_exists('accessToken', $config['auth']) && is_string($config['auth']['accessToken']);
            if (! $hasPass && ! $hasToken) {
                throw new SmtpError(
                    'invalid-config',
                    'SmtpConfig.auth requires either `pass` or `accessToken`',
                );
            }
        }

        return $config;
    }

    /**
     * @param  array<string,mixed>  $message
     * @return array<string,mixed>
     */
    private static function toSendMailOptions(array $message): array
    {
        $options = [
            'from' => $message['from'] ?? '',
            'to' => $message['to'] ?? '',
            'cc' => $message['cc'] ?? null,
            'bcc' => $message['bcc'] ?? null,
            'subject' => $message['subject'] ?? '',
            'text' => $message['text'] ?? null,
            'html' => $message['html'] ?? null,
            'replyTo' => $message['replyTo'] ?? null,
            'headers' => $message['headers'] ?? null,
        ];

        if (isset($message['attachments']) && is_array($message['attachments'])) {
            $attachments = [];
            foreach ($message['attachments'] as $att) {
                if (! is_array($att)) {
                    continue;
                }
                $attachments[] = [
                    'filename' => $att['filename'] ?? '',
                    'content' => $att['content'] ?? null,
                    'path' => $att['path'] ?? null,
                    'contentType' => $att['contentType'] ?? null,
                ];
            }
            $options['attachments'] = $attachments;
        }

        return $options;
    }

    /**
     * @param  list<string|array{address:string}>  $addresses
     * @return list<string>
     */
    private static function flattenAddresses(array $addresses): array
    {
        $out = [];
        foreach ($addresses as $address) {
            if (is_string($address)) {
                $out[] = $address;
            } else {
                $out[] = $address['address'];
            }
        }

        return $out;
    }

    private function assertConnected(): void
    {
        if ($this->disconnected) {
            throw new SmtpError('disconnected', 'SMTP client is disconnected.');
        }
    }

    private function sanitize(string $message): string
    {
        $clean = $message;
        foreach ($this->secrets as $secret) {
            $clean = str_replace($secret, $this->marker, $clean);
        }

        return $clean;
    }

    private function normalizeError(Throwable $err, string $fallbackCode): SmtpError
    {
        if ($err instanceof SmtpError) {
            return new SmtpError($err->errorCode, $this->sanitize($err->getMessage()), $err->responseCode, $err);
        }

        $transportCode = $err instanceof SmtpTransportException ? $err->transportCode : null;
        $responseCode = $err instanceof SmtpTransportException ? $err->responseCode : null;
        $rawMessage = $err->getMessage();
        $message = $this->sanitize($rawMessage !== '' ? $rawMessage : 'SMTP error');

        if ($transportCode === 'EAUTH' || $responseCode === 535 || $responseCode === 530) {
            return new SmtpError('auth-failed', 'SMTP authentication failed.', $responseCode, $err);
        }

        if (in_array($transportCode, ['ECONNECTION', 'ECONNREFUSED', 'ENOTFOUND', 'EDNS', 'ESOCKET'], true)) {
            return new SmtpError('connection-failed', $message, $responseCode, $err);
        }

        if (in_array($transportCode, ['ETIMEDOUT', 'ETIME'], true)) {
            return new SmtpError('timeout', $message, $responseCode, $err);
        }

        if ($transportCode === 'ETLS' || preg_match('/STARTTLS/i', $message) === 1) {
            return new SmtpError('tls-required', $message, $responseCode, $err);
        }

        return new SmtpError($fallbackCode, $message, $responseCode, $err);
    }
}
