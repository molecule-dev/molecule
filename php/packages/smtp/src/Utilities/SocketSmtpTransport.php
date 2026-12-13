<?php

declare(strict_types=1);

namespace Molecule\Utilities;

use RuntimeException;

/**
 * Native PHP RFC 5321 SMTP transport built on `stream_socket_client`.
 *
 * Supports implicit TLS (`secure: true`), explicit STARTTLS (`requireTLS`),
 * AUTH PLAIN / LOGIN / XOAUTH2, multi-recipient envelopes, custom headers,
 * multipart text+HTML bodies, and MIME attachments.
 */
final class SocketSmtpTransport implements SmtpTransport
{
    /** @var resource|null */
    private $socket = null;

    private string $host;

    private int $port;

    private bool $secure;

    private bool $requireTls;

    private int $connectionTimeoutMs;

    private int $socketTimeoutMs;

    private int $greetingTimeoutMs;

    /** @var array{type?:string,user:string,pass?:string,accessToken?:string}|null */
    private ?array $auth;

    /**
     * @param  array<string,mixed>  $options
     */
    public function __construct(array $options)
    {
        $this->host = is_string($options['host'] ?? null) ? $options['host'] : 'localhost';
        $this->port = is_numeric($options['port'] ?? null) ? (int) $options['port'] : 25;
        $this->secure = ($options['secure'] ?? false) === true;
        $this->requireTls = ($options['requireTLS'] ?? false) === true;
        $this->connectionTimeoutMs = is_numeric($options['connectionTimeout'] ?? null) ? (int) $options['connectionTimeout'] : 30_000;
        $this->socketTimeoutMs = is_numeric($options['socketTimeout'] ?? null) ? (int) $options['socketTimeout'] : 30_000;
        $this->greetingTimeoutMs = is_numeric($options['greetingTimeout'] ?? null) ? (int) $options['greetingTimeout'] : 30_000;

        $auth = $options['auth'] ?? null;
        if (is_array($auth) && is_string($auth['user'] ?? null)) {
            $parsedAuth = ['user' => $auth['user']];
            if (is_string($auth['type'] ?? null)) {
                $parsedAuth['type'] = $auth['type'];
            }
            if (is_string($auth['pass'] ?? null)) {
                $parsedAuth['pass'] = $auth['pass'];
            }
            if (is_string($auth['accessToken'] ?? null)) {
                $parsedAuth['accessToken'] = $auth['accessToken'];
            }
            $this->auth = $parsedAuth;
        } else {
            $this->auth = null;
        }
    }

    public function verify(): void
    {
        $socket = $this->openSession();
        try {
            $this->command($socket, 'NOOP', [250]);
            $this->quietQuit($socket);
        } finally {
            $this->closeSocket($socket);
        }
    }

    /**
     * @param  array<string,mixed>  $options
     * @return array{
     *     messageId:string,
     *     accepted:list<string>,
     *     rejected:list<string>,
     *     response:string
     * }
     */
    public function sendMail(array $options): array
    {
        $fromRaw = is_string($options['from'] ?? null) ? $options['from'] : '';
        $fromAddr = self::extractEmailAddress($fromRaw);
        $toList = self::normalizeAddressList($options['to'] ?? []);
        $ccList = self::normalizeAddressList($options['cc'] ?? []);
        $bccList = self::normalizeAddressList($options['bcc'] ?? []);
        $recipients = array_merge($toList, $ccList, $bccList);

        if ($recipients === []) {
            throw new SmtpTransportException('No recipients defined', 'EENVELOPE');
        }

        [$messageId, $rawMessage] = $this->buildMimeMessage($options, $fromRaw, $toList, $ccList);

        $socket = $this->openSession();
        try {
            $this->command($socket, 'MAIL FROM:<'.$fromAddr.'>', [250]);

            $accepted = [];
            $rejected = [];
            foreach ($recipients as $rcpt) {
                $rcptAddr = self::extractEmailAddress($rcpt);
                [$code, $line] = $this->sendAndRead($socket, 'RCPT TO:<'.$rcptAddr.'>');
                if ($code === 250 || $code === 251) {
                    $accepted[] = $rcptAddr;
                } else {
                    $rejected[] = $rcptAddr;
                }
            }

            if ($accepted === []) {
                throw new SmtpTransportException('All recipients were rejected', 'EENVELOPE', 550);
            }

            $this->command($socket, 'DATA', [354]);
            $stuffed = preg_replace('/(^|\r\n)\./', '$1..', $rawMessage) ?? $rawMessage;
            $this->writeRaw($socket, $stuffed."\r\n.\r\n");
            [$dataCode, $dataResponse] = $this->readResponse($socket);
            if ($dataCode < 200 || $dataCode >= 300) {
                throw new SmtpTransportException($dataResponse, null, $dataCode);
            }

            $this->quietQuit($socket);

            return [
                'messageId' => $messageId,
                'accepted' => $accepted,
                'rejected' => $rejected,
                'response' => $dataResponse,
            ];
        } finally {
            $this->closeSocket($socket);
        }
    }

    public function close(): void
    {
        if ($this->socket !== null) {
            $this->closeSocket($this->socket);
            $this->socket = null;
        }
    }

    /**
     * @return resource
     */
    private function openSession()
    {
        $scheme = $this->secure ? 'ssl' : 'tcp';
        $host = str_contains($this->host, ':') && ! str_starts_with($this->host, '[')
            ? '['.$this->host.']'
            : $this->host;
        $address = sprintf('%s://%s:%d', $scheme, $host, $this->port);
        $timeoutSec = max(0.1, $this->connectionTimeoutMs / 1000.0);

        $context = stream_context_create([
            'ssl' => [
                'verify_peer' => true,
                'verify_peer_name' => true,
                'allow_self_signed' => false,
                'peer_name' => $this->host,
            ],
        ]);

        $errno = 0;
        $errstr = '';
        $socket = @stream_socket_client(
            $address,
            $errno,
            $errstr,
            $timeoutSec,
            STREAM_CLIENT_CONNECT,
            $context,
        );

        if ($socket === false) {
            $errMsg = is_string($errstr) ? $errstr : '';
            $code = str_contains(strtolower($errMsg), 'timed out') ? 'ETIMEDOUT' : 'ECONNECTION';
            if (str_contains(strtolower($errMsg), 'refused')) {
                $code = 'ECONNREFUSED';
            }
            throw new SmtpTransportException(
                $errMsg !== '' ? $errMsg : sprintf('Failed to connect to %s:%d', $this->host, $this->port),
                $code,
            );
        }

        $this->socket = $socket;
        $this->applyTimeout($socket, $this->greetingTimeoutMs);

        try {
            [$greetCode, $greetLine] = $this->readResponse($socket);
            if ($greetCode !== 220) {
                throw new SmtpTransportException($greetLine, 'ECONNECTION', $greetCode);
            }

            $this->applyTimeout($socket, $this->socketTimeoutMs);
            $capabilities = $this->ehlo($socket);

            if (! $this->secure && ($this->requireTls || isset($capabilities['STARTTLS']))) {
                if (! isset($capabilities['STARTTLS'])) {
                    throw new SmtpTransportException('STARTTLS is required but not supported by server', 'ETLS');
                }
                $this->command($socket, 'STARTTLS', [220]);
                $crypto = @stream_socket_enable_crypto($socket, true, STREAM_CRYPTO_METHOD_TLS_CLIENT);
                if ($crypto !== true) {
                    throw new SmtpTransportException('STARTTLS negotiation failed', 'ETLS');
                }
                $capabilities = $this->ehlo($socket);
            }

            if ($this->auth !== null) {
                $this->authenticate($socket, $this->auth, $capabilities);
            }

            return $socket;
        } catch (\Throwable $error) {
            $this->closeSocket($socket);
            throw $error;
        }
    }

    /**
     * @param  resource  $socket
     * @return array<string,string>
     */
    private function ehlo($socket): array
    {
        $clientHost = gethostname();
        if (! is_string($clientHost) || $clientHost === '') {
            $clientHost = 'localhost';
        }
        [$code, $resp, $lines] = $this->sendAndReadAll($socket, 'EHLO '.$clientHost);
        if ($code !== 250) {
            $this->command($socket, 'HELO '.$clientHost, [250]);

            return [];
        }

        $capabilities = [];
        foreach ($lines as $idx => $line) {
            if ($idx === 0) {
                continue;
            }
            $trimmed = trim($line);
            if ($trimmed === '') {
                continue;
            }
            $parts = preg_split('/\s+/', $trimmed, 2);
            if ($parts !== false) {
                $capabilities[strtoupper($parts[0])] = $parts[1] ?? '';
            }
        }

        return $capabilities;
    }

    /**
     * @param  resource  $socket
     * @param  array{type?:string,user:string,pass?:string,accessToken?:string}  $auth
     * @param  array<string,string>  $capabilities
     */
    private function authenticate($socket, array $auth, array $capabilities): void
    {
        if (($auth['type'] ?? null) === 'OAuth2' || isset($auth['accessToken'])) {
            $token = $auth['accessToken'] ?? '';
            $payload = base64_encode('user='.$auth['user']."\x01auth=Bearer ".$token."\x01\x01");
            [$code, $line] = $this->sendAndRead($socket, 'AUTH XOAUTH2 '.$payload);
            if ($code !== 235) {
                throw new SmtpTransportException($line, 'EAUTH', $code);
            }

            return;
        }

        $user = $auth['user'];
        $pass = $auth['pass'] ?? '';
        $authMechs = strtoupper($capabilities['AUTH'] ?? 'PLAIN');

        if (str_contains($authMechs, 'PLAIN') || ! str_contains($authMechs, 'LOGIN')) {
            $payload = base64_encode("\0".$user."\0".$pass);
            [$code, $line] = $this->sendAndRead($socket, 'AUTH PLAIN '.$payload);
            if ($code !== 235) {
                throw new SmtpTransportException($line, 'EAUTH', $code);
            }

            return;
        }

        [$code, $line] = $this->sendAndRead($socket, 'AUTH LOGIN');
        if ($code !== 334) {
            throw new SmtpTransportException($line, 'EAUTH', $code);
        }
        [$code, $line] = $this->sendAndRead($socket, base64_encode($user));
        if ($code !== 334) {
            throw new SmtpTransportException($line, 'EAUTH', $code);
        }
        [$code, $line] = $this->sendAndRead($socket, base64_encode($pass));
        if ($code !== 235) {
            throw new SmtpTransportException($line, 'EAUTH', $code);
        }
    }

    /**
     * @param  resource  $socket
     * @param  list<int>  $expectedCodes
     */
    private function command($socket, string $cmd, array $expectedCodes): string
    {
        [$code, $line] = $this->sendAndRead($socket, $cmd);
        if (! in_array($code, $expectedCodes, true)) {
            $transportCode = ($code === 535 || $code === 530) ? 'EAUTH' : null;
            throw new SmtpTransportException($line, $transportCode, $code);
        }

        return $line;
    }

    /**
     * @param  resource  $socket
     * @return array{0:int,1:string}
     */
    private function sendAndRead($socket, string $cmd): array
    {
        [$code, $line] = $this->sendAndReadAll($socket, $cmd);

        return [$code, $line];
    }

    /**
     * @param  resource  $socket
     * @return array{0:int,1:string,2:list<string>}
     */
    private function sendAndReadAll($socket, string $cmd): array
    {
        $this->writeRaw($socket, $cmd."\r\n");

        return $this->readResponseAll($socket);
    }

    /**
     * @param  resource  $socket
     */
    private function writeRaw($socket, string $data): void
    {
        $len = strlen($data);
        $written = 0;
        while ($written < $len) {
            $chunk = @fwrite($socket, substr($data, $written));
            if ($chunk === false || $chunk === 0) {
                $meta = stream_get_meta_data($socket);
                if ($meta['timed_out']) {
                    throw new SmtpTransportException('SMTP socket write timed out', 'ETIMEDOUT');
                }
                throw new SmtpTransportException('Failed to write to SMTP socket', 'ESOCKET');
            }
            $written += $chunk;
        }
    }

    /**
     * @param  resource  $socket
     * @return array{0:int,1:string}
     */
    private function readResponse($socket): array
    {
        [$code, $line] = $this->readResponseAll($socket);

        return [$code, $line];
    }

    /**
     * @param  resource  $socket
     * @return array{0:int,1:string,2:list<string>}
     */
    private function readResponseAll($socket): array
    {
        $lines = [];
        $code = 0;
        $lastFullLine = '';

        while (true) {
            $raw = @fgets($socket, 8192);
            if ($raw === false) {
                $meta = stream_get_meta_data($socket);
                if ($meta['timed_out']) {
                    throw new SmtpTransportException('SMTP socket read timed out', 'ETIMEDOUT');
                }
                throw new SmtpTransportException('Unexpected EOF while reading SMTP response', 'ECONNECTION');
            }

            $trimmed = rtrim($raw, "\r\n");
            $lastFullLine = $trimmed;

            if (preg_match('/^(\d{3})([- ])(.*)$/', $trimmed, $m) === 1) {
                $code = (int) $m[1];
                $lines[] = $m[3];
                if ($m[2] === ' ') {
                    break;
                }
            } else {
                $lines[] = $trimmed;
                break;
            }
        }

        return [$code, $lastFullLine, $lines];
    }

    /**
     * @param  resource  $socket
     */
    private function applyTimeout($socket, int $timeoutMs): void
    {
        $sec = intdiv(max(1, $timeoutMs), 1000);
        $usec = (max(1, $timeoutMs) % 1000) * 1000;
        stream_set_timeout($socket, $sec, $usec);
    }

    /**
     * @param  resource  $socket
     */
    private function quietQuit($socket): void
    {
        try {
            $this->writeRaw($socket, "QUIT\r\n");
            @fgets($socket, 1024);
        } catch (\Throwable) {
            // Best-effort QUIT.
        }
    }

    /**
     * @param  resource  $socket
     */
    private function closeSocket($socket): void
    {
        if (is_resource($socket)) {
            @fclose($socket);
        }
        if ($this->socket === $socket) {
            $this->socket = null;
        }
    }

    /**
     * @param  array<string,mixed>  $options
     * @param  list<string>  $toList
     * @param  list<string>  $ccList
     * @return array{0:string,1:string}
     */
    private function buildMimeMessage(array $options, string $fromRaw, array $toList, array $ccList): array
    {
        $domain = 'localhost';
        $fromAddr = self::extractEmailAddress($fromRaw);
        $atPos = strrpos($fromAddr, '@');
        if ($atPos !== false && $atPos + 1 < strlen($fromAddr)) {
            $domain = substr($fromAddr, $atPos + 1);
        }

        $messageId = sprintf('<%s@%s>', bin2hex(random_bytes(16)), $domain);
        $hasCustomMessageId = false;
        $extraHeaders = $options['headers'] ?? null;
        if (is_array($extraHeaders)) {
            foreach ($extraHeaders as $name => $value) {
                if (is_string($name) && strtolower(trim($name)) === 'message-id' && is_string($value) && $value !== '') {
                    $messageId = self::sanitizeHeaderValue($value);
                    $hasCustomMessageId = true;
                    break;
                }
            }
        }

        $headers = [
            'From: '.self::sanitizeHeaderValue($fromRaw),
            'To: '.implode(', ', array_map(self::sanitizeHeaderValue(...), $toList)),
        ];
        if ($ccList !== []) {
            $headers[] = 'Cc: '.implode(', ', array_map(self::sanitizeHeaderValue(...), $ccList));
        }
        if (is_string($options['replyTo'] ?? null) && $options['replyTo'] !== '') {
            $headers[] = 'Reply-To: '.self::sanitizeHeaderValue($options['replyTo']);
        }
        $subject = is_string($options['subject'] ?? null) ? $options['subject'] : '';
        $headers[] = 'Subject: '.self::sanitizeHeaderValue($subject);
        $headers[] = 'Date: '.gmdate('D, d M Y H:i:s').' +0000';
        if (! $hasCustomMessageId) {
            $headers[] = 'Message-ID: '.$messageId;
        }
        $headers[] = 'MIME-Version: 1.0';

        if (is_array($extraHeaders)) {
            foreach ($extraHeaders as $name => $value) {
                if (! is_string($name)) {
                    continue;
                }
                $cleanName = preg_replace('/[\r\n:]/', '', $name) ?? $name;
                if (is_array($value)) {
                    foreach ($value as $item) {
                        if (is_string($item)) {
                            $headers[] = $cleanName.': '.self::sanitizeHeaderValue($item);
                        }
                    }
                } elseif (is_string($value)) {
                    $headers[] = $cleanName.': '.self::sanitizeHeaderValue($value);
                }
            }
        }

        $text = is_string($options['text'] ?? null) ? $options['text'] : null;
        $html = is_string($options['html'] ?? null) ? $options['html'] : null;
        $attachments = is_array($options['attachments'] ?? null) ? $options['attachments'] : [];

        if ($attachments !== []) {
            $mixedBoundary = '=_mix_'.bin2hex(random_bytes(12));
            $headers[] = 'Content-Type: multipart/mixed; boundary="'.$mixedBoundary.'"';

            $parts = [];
            [$bodyContentType, $bodyPayload] = self::buildTextHtmlPart($text, $html);
            $parts[] = 'Content-Type: '.$bodyContentType."\r\n\r\n".$bodyPayload;

            foreach ($attachments as $att) {
                if (! is_array($att)) {
                    continue;
                }
                $filename = is_string($att['filename'] ?? null) ? $att['filename'] : 'attachment';
                $contentType = is_string($att['contentType'] ?? null) ? $att['contentType'] : 'application/octet-stream';
                $bytes = '';
                if (is_string($att['content'] ?? null)) {
                    $bytes = $att['content'];
                } elseif (is_string($att['path'] ?? null)) {
                    $read = @file_get_contents($att['path']);
                    if ($read === false) {
                        throw new RuntimeException('Failed to read attachment path: '.$att['path']);
                    }
                    $bytes = $read;
                }
                $safeFile = str_replace(['"', "\r", "\n"], '', $filename);
                $parts[] = implode("\r\n", [
                    'Content-Type: '.$contentType.'; name="'.$safeFile.'"',
                    'Content-Disposition: attachment; filename="'.$safeFile.'"',
                    'Content-Transfer-Encoding: base64',
                    '',
                    rtrim(chunk_split(base64_encode($bytes), 76, "\r\n")),
                ]);
            }

            $body = '';
            foreach ($parts as $part) {
                $body .= '--'.$mixedBoundary."\r\n".$part."\r\n";
            }
            $body .= '--'.$mixedBoundary.'--';
        } else {
            [$bodyContentType, $bodyPayload] = self::buildTextHtmlPart($text, $html);
            $headers[] = 'Content-Type: '.$bodyContentType;
            $body = $bodyPayload;
        }

        return [$messageId, implode("\r\n", $headers)."\r\n\r\n".$body];
    }

    /**
     * @return array{0:string,1:string}
     */
    private static function buildTextHtmlPart(?string $text, ?string $html): array
    {
        if ($text !== null && $html !== null) {
            $altBoundary = '=_alt_'.bin2hex(random_bytes(12));
            $body = '--'.$altBoundary."\r\n"
                ."Content-Type: text/plain; charset=utf-8\r\n"
                ."Content-Transfer-Encoding: 8bit\r\n\r\n"
                .self::normalizeCrlf($text)."\r\n"
                .'--'.$altBoundary."\r\n"
                ."Content-Type: text/html; charset=utf-8\r\n"
                ."Content-Transfer-Encoding: 8bit\r\n\r\n"
                .self::normalizeCrlf($html)."\r\n"
                .'--'.$altBoundary.'--';

            return ['multipart/alternative; boundary="'.$altBoundary.'"', $body];
        }

        if ($html !== null) {
            return ['text/html; charset=utf-8', self::normalizeCrlf($html)];
        }

        return ['text/plain; charset=utf-8', self::normalizeCrlf($text ?? '')];
    }

    private static function normalizeCrlf(string $input): string
    {
        return str_replace("\n", "\r\n", str_replace(["\r\n", "\r"], "\n", $input));
    }

    private static function sanitizeHeaderValue(string $value): string
    {
        return preg_replace('/[\r\n]+/', ' ', $value) ?? $value;
    }

    /**
     * @return list<string>
     */
    private static function normalizeAddressList(mixed $value): array
    {
        if (is_string($value) && $value !== '') {
            return [$value];
        }
        if (! is_array($value)) {
            return [];
        }
        $out = [];
        foreach ($value as $entry) {
            if (is_string($entry) && $entry !== '') {
                $out[] = $entry;
            }
        }

        return $out;
    }

    private static function extractEmailAddress(string $raw): string
    {
        if (preg_match('/<([^>]+)>/', $raw, $m) === 1) {
            return trim($m[1]);
        }

        return trim($raw);
    }
}
