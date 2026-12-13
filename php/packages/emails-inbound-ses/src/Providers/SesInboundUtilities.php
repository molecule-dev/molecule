<?php

declare(strict_types=1);

namespace Molecule\Providers;

use DateTimeImmutable;
use DateTimeZone;
use JsonException;
use Throwable;

final class SesInboundUtilities
{
    private const string SNS_SIGNING_CERT_HOST = '/^sns\.[a-z]{2}(?:-gov)?-[a-z]+-\d\.amazonaws\.com(?:\.cn)?$/u';

    /** @var list<string> */
    private const array ADDRESS_HEADERS = ['from', 'to', 'cc', 'bcc', 'reply-to', 'sender'];

    /** @var list<string> */
    private const array OMITTED_STRUCTURED_HEADERS = ['date', 'content-type', 'content-disposition'];

    /**
     * @param  string|list<string>|null  $value
     */
    public static function headerToString(string|array|null $value): ?string
    {
        if ($value === null) {
            return null;
        }

        return is_array($value) ? implode(', ', $value) : $value;
    }

    /**
     * @param  array<string,string|list<string>|null>  $headers
     */
    public static function getHeader(array $headers, string $name): ?string
    {
        $target = strtolower($name);
        foreach ($headers as $key => $value) {
            if (strtolower((string) $key) === $target) {
                return self::headerToString($value);
            }
        }

        return null;
    }

    public static function bodyToString(string $body): string
    {
        return $body;
    }

    /**
     * @param  string|array<mixed>  $body
     *
     * @throws JsonException
     */
    public static function parseJsonBody(string|array $body): mixed
    {
        if (is_string($body)) {
            return json_decode($body, true, 512, JSON_THROW_ON_ERROR);
        }

        return $body;
    }

    /**
     * Validates that an SNS `SigningCertURL` is HTTPS on an Amazon SNS host
     * (`sns.<region>.amazonaws.com` or `.com.cn`) and names a `.pem` file.
     */
    public static function isAllowedSigningCertUrl(string $url): bool
    {
        if ($url === '' || preg_match('/[\x00-\x20\\\\]/', $url) === 1) {
            return false;
        }

        $parts = parse_url($url);
        if (! is_array($parts)) {
            return false;
        }

        $scheme = isset($parts['scheme']) ? strtolower($parts['scheme']) : '';
        $host = isset($parts['host']) ? strtolower($parts['host']) : '';
        $path = $parts['path'] ?? '';

        if ($scheme !== 'https' || $host === '' || $path === '') {
            return false;
        }

        if (preg_match(self::SNS_SIGNING_CERT_HOST, $host) !== 1) {
            return false;
        }

        return str_ends_with(strtolower($path), '.pem');
    }

    /**
     * Builds the canonical string Amazon SNS signs for a notification or
     * subscription confirmation payload.
     *
     * @param  array<string,mixed>  $payload
     */
    public static function buildSnsCanonicalString(array $payload): string
    {
        $type = $payload['Type'] ?? null;
        $orderedKeys = ($type === 'SubscriptionConfirmation' || $type === 'UnsubscribeConfirmation')
            ? ['Message', 'MessageId', 'SubscribeURL', 'Timestamp', 'Token', 'TopicArn', 'Type']
            : ['Message', 'MessageId', 'Subject', 'Timestamp', 'TopicArn', 'Type'];

        $parts = [];
        foreach ($orderedKeys as $key) {
            if (! array_key_exists($key, $payload) || ! is_string($payload[$key])) {
                continue;
            }
            $parts[] = $key;
            $parts[] = $payload[$key];
        }

        return implode("\n", $parts)."\n";
    }

    /**
     * @return list<string>
     */
    public static function splitReferences(?string $value): array
    {
        if ($value === null || $value === '') {
            return [];
        }

        $parts = preg_split('/\s+/u', $value);
        if (! is_array($parts)) {
            return [];
        }

        $out = [];
        foreach ($parts as $token) {
            $trimmed = trim($token);
            if ($trimmed !== '') {
                $out[] = $trimmed;
            }
        }

        return $out;
    }

    public static function unwrapMessageId(?string $value): ?string
    {
        if ($value === null || $value === '') {
            return null;
        }
        $trimmed = trim($value);
        if ($trimmed === '') {
            return null;
        }

        return preg_replace('/^<|>$/u', '', $trimmed) ?? $trimmed;
    }

    public static function base64ToBuffer(string $value): string
    {
        return base64_decode($value, false);
    }

    /**
     * Parses a raw RFC 822 / MIME message into a normalized InboundEmail array.
     *
     * @param  array<string,mixed>  $overrides
     * @return array<string,mixed>
     */
    public static function parseRawMimeContent(string $raw, array $overrides = []): array
    {
        [$rawHeaders, $body] = self::splitHeadersAndBody($raw);
        $parsedHeaders = self::parseHeaderBlock($rawHeaders);

        $fromEntries = self::parseAddressList(implode(', ', $parsedHeaders['from'] ?? []));
        $toEntries = self::parseAddressList(implode(', ', $parsedHeaders['to'] ?? []));
        $ccEntries = self::parseAddressList(implode(', ', $parsedHeaders['cc'] ?? []));

        $fromText = self::formatAddressList($fromEntries);
        $toAddresses = array_values(array_filter(array_map(static fn (array $e): string => $e['address'], $toEntries)));
        $ccAddresses = array_values(array_filter(array_map(static fn (array $e): string => $e['address'], $ccEntries)));

        $subject = isset($parsedHeaders['subject'][0]) ? self::decodeMimeWords($parsedHeaders['subject'][0]) : '';
        $messageId = self::unwrapMessageId($parsedHeaders['message-id'][0] ?? null);
        $inReplyTo = self::unwrapMessageId($parsedHeaders['in-reply-to'][0] ?? null);

        $rawReferences = implode(' ', $parsedHeaders['references'] ?? []);
        $referenceTokens = self::splitReferences($rawReferences);
        $references = array_map(static fn (string $v): string => self::unwrapMessageId($v) ?? $v, $referenceTokens);

        $date = self::parseDateHeader($parsedHeaders['date'][0] ?? null)
            ?? new DateTimeImmutable('now', new DateTimeZone('UTC'));

        $headers = self::buildNormalizedHeaders($parsedHeaders);

        $textParts = [];
        $htmlParts = [];
        $attachments = [];
        self::extractMimeParts($parsedHeaders, $body, $textParts, $htmlParts, $attachments);

        $email = [
            'id' => $messageId ?? ('ses-'.(int) floor(microtime(true) * 1000)),
            'from' => $fromText,
            'to' => $toAddresses,
            'subject' => $subject,
            'headers' => $headers,
            'receivedAt' => $date,
        ];

        if ($ccAddresses !== []) {
            $email['cc'] = $ccAddresses;
        }
        if ($textParts !== []) {
            $email['textBody'] = implode("\n", $textParts);
        }
        if ($htmlParts !== []) {
            $email['htmlBody'] = implode("\n", $htmlParts);
        }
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

        return array_merge($email, $overrides);
    }

    /**
     * @return array{0:string,1:string}
     */
    private static function splitHeadersAndBody(string $raw): array
    {
        if (str_starts_with($raw, "\r\n")) {
            return ['', substr($raw, 2)];
        }
        if (str_starts_with($raw, "\n")) {
            return ['', substr($raw, 1)];
        }

        $crlfPos = strpos($raw, "\r\n\r\n");
        $lfPos = strpos($raw, "\n\n");

        if ($crlfPos !== false && ($lfPos === false || $crlfPos < $lfPos)) {
            return [substr($raw, 0, $crlfPos), substr($raw, $crlfPos + 4)];
        }
        if ($lfPos !== false) {
            return [substr($raw, 0, $lfPos), substr($raw, $lfPos + 2)];
        }

        return [$raw, ''];
    }

    /**
     * @return array<string,list<string>>
     */
    private static function parseHeaderBlock(string $headerBlock): array
    {
        if (trim($headerBlock) === '') {
            return [];
        }

        $unfolded = preg_replace('/\r?\n[ \t]+/', ' ', $headerBlock) ?? $headerBlock;
        $lines = preg_split('/\r?\n/', $unfolded);
        if (! is_array($lines)) {
            return [];
        }

        $headers = [];
        foreach ($lines as $line) {
            $colon = strpos($line, ':');
            if ($colon === false || $colon === 0) {
                continue;
            }
            $name = strtolower(trim(substr($line, 0, $colon)));
            $value = trim(substr($line, $colon + 1));
            if ($name === '') {
                continue;
            }
            $headers[$name][] = $value;
        }

        return $headers;
    }

    /**
     * @param  array<string,list<string>>  $parsedHeaders
     * @return array<string,string|list<string>>
     */
    private static function buildNormalizedHeaders(array $parsedHeaders): array
    {
        $out = [];
        foreach ($parsedHeaders as $name => $values) {
            if (in_array($name, self::OMITTED_STRUCTURED_HEADERS, true)) {
                continue;
            }
            if (in_array($name, self::ADDRESS_HEADERS, true)) {
                $formatted = self::formatAddressList(self::parseAddressList(implode(', ', $values)));
                if ($formatted !== '') {
                    $out[$name] = $formatted;
                }

                continue;
            }
            if ($name === 'references') {
                $tokens = self::splitReferences(implode(' ', $values));
                if ($tokens !== []) {
                    $out[$name] = count($tokens) === 1 ? $tokens[0] : $tokens;
                }

                continue;
            }
            if ($name === 'subject') {
                $out[$name] = self::decodeMimeWords($values[0]);

                continue;
            }
            $decoded = array_map(self::decodeMimeWords(...), $values);
            $out[$name] = count($decoded) === 1 ? $decoded[0] : $decoded;
        }

        return $out;
    }

    /**
     * @param  array<string,list<string>>  $headers
     * @param  list<string>  $textParts
     * @param  list<string>  $htmlParts
     * @param  list<array<string,mixed>>  $attachments
     */
    private static function extractMimeParts(
        array $headers,
        string $body,
        array &$textParts,
        array &$htmlParts,
        array &$attachments,
    ): void {
        $ctHeader = self::parseParameterizedHeader($headers['content-type'][0] ?? null, 'text/plain');
        $mimeType = $ctHeader['value'];
        $ctParams = $ctHeader['params'];

        if (str_starts_with($mimeType, 'multipart/') && isset($ctParams['boundary']) && $ctParams['boundary'] !== '') {
            foreach (self::splitMultipartBody($body, $ctParams['boundary']) as $partRaw) {
                [$partHeaderBlock, $partBody] = self::splitHeadersAndBody($partRaw);
                $partHeaders = self::parseHeaderBlock($partHeaderBlock);
                self::extractMimeParts($partHeaders, $partBody, $textParts, $htmlParts, $attachments);
            }

            return;
        }

        $encoding = strtolower(trim($headers['content-transfer-encoding'][0] ?? ''));
        $decoded = self::decodeTransferEncoding($body, $encoding);

        $cdHeader = self::parseParameterizedHeader($headers['content-disposition'][0] ?? null, '');
        $disposition = $cdHeader['value'];
        $filename = $cdHeader['params']['filename'] ?? $ctParams['name'] ?? null;
        $contentId = self::unwrapMessageId($headers['content-id'][0] ?? null);

        $isTextBody = in_array($mimeType, ['text/plain', 'text/html'], true);
        $isAttachment = $disposition === 'attachment'
            || ($filename !== null && $filename !== '')
            || (! $isTextBody);

        if ($isAttachment) {
            $entry = [
                'name' => ($filename !== null && $filename !== '') ? $filename : 'attachment',
                'contentType' => $mimeType !== '' ? $mimeType : 'application/octet-stream',
                'contentBase64' => base64_encode($decoded),
                'sizeBytes' => strlen($decoded),
            ];
            if ($contentId !== null && $contentId !== '') {
                $entry['contentId'] = $contentId;
            }
            $attachments[] = $entry;

            return;
        }

        $charset = $ctParams['charset'] ?? 'utf-8';
        $text = self::convertToUtf8($decoded, $charset);
        $text = str_replace(["\r\n", "\r"], "\n", $text);

        if ($mimeType === 'text/plain') {
            $textParts[] = $text;
        } elseif ($mimeType === 'text/html') {
            $htmlParts[] = $text;
        }
    }

    /**
     * @return list<string>
     */
    private static function splitMultipartBody(string $body, string $boundary): array
    {
        $delimiter = '--'.$boundary;
        $delimLen = strlen($delimiter);
        $bodyLen = strlen($body);
        $positions = [];

        $offset = 0;
        while ($offset < $bodyLen) {
            $pos = strpos($body, $delimiter, $offset);
            if ($pos === false) {
                break;
            }
            $atLineStart = $pos === 0 || $body[$pos - 1] === "\n";
            if ($atLineStart) {
                $after = $pos + $delimLen;
                $isClosing = substr($body, $after, 2) === '--';
                $lineEndPos = $isClosing ? $after + 2 : $after;
                while ($lineEndPos < $bodyLen && ($body[$lineEndPos] === ' ' || $body[$lineEndPos] === "\t")) {
                    $lineEndPos += 1;
                }
                $validBoundaryLine = $lineEndPos >= $bodyLen
                    || $body[$lineEndPos] === "\n"
                    || substr($body, $lineEndPos, 2) === "\r\n";

                if ($validBoundaryLine) {
                    $partStart = $lineEndPos;
                    if (substr($body, $partStart, 2) === "\r\n") {
                        $partStart += 2;
                    } elseif ($partStart < $bodyLen && $body[$partStart] === "\n") {
                        $partStart += 1;
                    }
                    $positions[] = [
                        'markerStart' => $pos,
                        'partStart' => $partStart,
                        'closing' => $isClosing,
                    ];
                    if ($isClosing) {
                        break;
                    }
                    $offset = $partStart;

                    continue;
                }
            }
            $offset = $pos + 1;
        }

        $parts = [];
        $count = count($positions);
        for ($i = 0; $i < $count - 1; $i += 1) {
            if ($positions[$i]['closing']) {
                break;
            }
            $start = $positions[$i]['partStart'];
            $end = $positions[$i + 1]['markerStart'];
            if ($end >= 2 && substr($body, $end - 2, 2) === "\r\n") {
                $end -= 2;
            } elseif ($end >= 1 && $body[$end - 1] === "\n") {
                $end -= 1;
            }
            if ($end >= $start) {
                $parts[] = substr($body, $start, $end - $start);
            }
        }

        return $parts;
    }

    private static function decodeTransferEncoding(string $body, string $encoding): string
    {
        return match ($encoding) {
            'base64' => self::base64ToBuffer(preg_replace('/\s+/', '', $body) ?? $body),
            'quoted-printable' => quoted_printable_decode($body),
            default => $body,
        };
    }

    private static function convertToUtf8(string $bytes, string $charset): string
    {
        $normalized = strtolower(trim($charset, " \t\r\n\"'"));
        if ($normalized === '' || $normalized === 'utf-8' || $normalized === 'utf8' || $normalized === 'us-ascii' || $normalized === 'ascii') {
            return $bytes;
        }

        $converted = @iconv($normalized, 'UTF-8//IGNORE', $bytes);
        if (is_string($converted)) {
            return $converted;
        }

        return $bytes;
    }

    /**
     * @return array{value:string,params:array<string,string>}
     */
    private static function parseParameterizedHeader(?string $raw, string $default): array
    {
        if ($raw === null || trim($raw) === '') {
            return ['value' => $default, 'params' => []];
        }

        $segments = self::splitOutsideQuotes($raw, ';');
        $main = strtolower(trim($segments[0] ?? ''));
        if ($main === '') {
            $main = $default;
        }

        $params = [];
        $extended = [];
        for ($i = 1, $count = count($segments); $i < $count; $i += 1) {
            $seg = trim($segments[$i]);
            if ($seg === '') {
                continue;
            }
            $eq = strpos($seg, '=');
            if ($eq === false) {
                continue;
            }
            $key = strtolower(trim(substr($seg, 0, $eq)));
            $val = trim(substr($seg, $eq + 1));
            if (strlen($val) >= 2 && $val[0] === '"' && $val[strlen($val) - 1] === '"') {
                $val = stripcslashes(substr($val, 1, -1));
            }
            if (str_ends_with($key, '*')) {
                $baseKey = substr($key, 0, -1);
                $extended[$baseKey] = self::decodeRfc2231($val);
            } else {
                $params[$key] = self::decodeMimeWords($val);
            }
        }

        foreach ($extended as $key => $val) {
            $params[$key] = $val;
        }

        return ['value' => $main, 'params' => $params];
    }

    private static function decodeRfc2231(string $value): string
    {
        if (preg_match("/^([^']*)'[^']*'(.*)$/s", $value, $match) === 1) {
            $charset = $match[1] !== '' ? $match[1] : 'utf-8';
            $decoded = rawurldecode($match[2]);

            return self::convertToUtf8($decoded, $charset);
        }

        return rawurldecode($value);
    }

    public static function decodeMimeWords(string $value): string
    {
        if (! str_contains($value, '=?')) {
            return $value;
        }

        // RFC 2047 §6.2: linear whitespace between adjacent encoded-words is ignored.
        $collapsed = preg_replace('/(\?=)[ \t]+(=\?)/', '$1$2', $value) ?? $value;

        return preg_replace_callback(
            '/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/',
            static function (array $match): string {
                $charset = $match[1];
                $encoding = strtoupper($match[2]);
                $text = $match[3];

                if ($encoding === 'B') {
                    $decoded = base64_decode($text, false);
                } else {
                    $decoded = quoted_printable_decode(str_replace('_', ' ', $text));
                }

                return self::convertToUtf8($decoded, $charset);
            },
            $collapsed,
        ) ?? $value;
    }

    /**
     * @return list<array{name:string,address:string}>
     */
    private static function parseAddressList(string $raw): array
    {
        if (trim($raw) === '') {
            return [];
        }

        $entries = [];
        foreach (self::splitOutsideQuotes($raw, ',') as $item) {
            $trimmed = trim($item);
            if ($trimmed === '') {
                continue;
            }
            if (preg_match('/^(.*)<([^<>]+)>\s*$/s', $trimmed, $match) === 1) {
                $name = trim($match[1]);
                if (strlen($name) >= 2 && $name[0] === '"' && $name[strlen($name) - 1] === '"') {
                    $name = stripcslashes(substr($name, 1, -1));
                }
                $name = self::decodeMimeWords(trim($name));
                $address = trim($match[2]);
                if ($address !== '') {
                    $entries[] = ['name' => $name, 'address' => $address];
                }
            } else {
                $address = trim($trimmed, " \t\r\n<>");
                if ($address !== '') {
                    $entries[] = ['name' => '', 'address' => $address];
                }
            }
        }

        return $entries;
    }

    /**
     * @param  list<array{name:string,address:string}>  $entries
     */
    private static function formatAddressList(array $entries): string
    {
        $parts = [];
        foreach ($entries as $entry) {
            if ($entry['name'] !== '') {
                $escaped = str_replace(['\\', '"'], ['\\\\', '\\"'], $entry['name']);
                $parts[] = '"'.$escaped.'" <'.$entry['address'].'>';
            } else {
                $parts[] = $entry['address'];
            }
        }

        return implode(', ', $parts);
    }

    /**
     * @return list<string>
     */
    private static function splitOutsideQuotes(string $value, string $separator): array
    {
        $out = [];
        $inQuotes = false;
        $depth = 0;
        $current = '';
        $len = strlen($value);

        for ($i = 0; $i < $len; $i += 1) {
            $ch = $value[$i];
            if ($ch === '"' && ($i === 0 || $value[$i - 1] !== '\\')) {
                $inQuotes = ! $inQuotes;
                $current .= $ch;

                continue;
            }
            if (! $inQuotes) {
                if ($ch === '<') {
                    $depth += 1;
                } elseif ($ch === '>') {
                    $depth = max(0, $depth - 1);
                } elseif ($ch === $separator && $depth === 0) {
                    $out[] = $current;
                    $current = '';

                    continue;
                }
            }
            $current .= $ch;
        }

        $out[] = $current;

        return $out;
    }

    private static function parseDateHeader(?string $value): ?DateTimeImmutable
    {
        if ($value === null || trim($value) === '' || preg_match('/\d/', $value) !== 1) {
            return null;
        }

        try {
            return (new DateTimeImmutable($value))->setTimezone(new DateTimeZone('UTC'));
        } catch (Throwable) {
            return null;
        }
    }
}
