<?php

declare(strict_types=1);

namespace Molecule\Utilities;

use Closure;
use DateTimeImmutable;
use DateTimeInterface;
use DateTimeZone;
use Throwable;
use ValueError;

/**
 * IMAP client and pure normalization helpers matching `@molecule/api-imap`.
 */
final class ImapClient
{
    private const string HEADER_NAME_RE = '/^([!-9;-~]+):[\t ]?(.*)$/';

    private ?string $currentFolder = null;

    private bool $connected = true;

    public function __construct(private readonly ImapDriver $driver) {}

    /**
     * Connect to an IMAP server and return an {@see ImapClient}.
     *
     * @param  array<string,mixed>  $config
     * @param  (Closure(array<string,mixed>):ImapDriver)|null  $factory
     */
    public static function connect(array $config, ?Closure $factory = null): self
    {
        $driverOptions = [
            'host' => $config['host'] ?? '',
            'port' => $config['port'] ?? 993,
            'secure' => $config['secure'] ?? null,
            'auth' => self::toDriverAuth($config),
            'tls' => $config['tls'] ?? null,
            'logger' => false,
        ];

        $driver = $factory !== null
            ? $factory($driverOptions)
            : new SocketImapDriver($driverOptions);

        try {
            $driver->connect();
        } catch (Throwable $error) {
            $code = self::isAuthError($error) ? 'auth-failed' : 'connection-failed';
            throw new ImapError($code, "IMAP {$code}: {$error->getMessage()}", $error);
        }

        return new self($driver);
    }

    /**
     * Parse a raw RFC 822 header block into a lower-cased header map.
     *
     * @return array<string,string|list<string>>
     */
    public static function parseHeaders(?string $raw): array
    {
        if ($raw === null || $raw === '') {
            return [];
        }

        $unfolded = preg_replace('/\r?\n[\t ]+/', ' ', $raw) ?? $raw;
        $lines = preg_split('/\r?\n/', $unfolded) ?: [];

        $out = [];
        foreach ($lines as $line) {
            if ($line === '') {
                continue;
            }
            if (preg_match(self::HEADER_NAME_RE, $line, $match) !== 1) {
                continue;
            }
            $name = strtolower($match[1]);
            $value = $match[2];
            if (! array_key_exists($name, $out)) {
                $out[$name] = $value;
            } elseif (is_array($out[$name])) {
                $out[$name][] = $value;
            } else {
                $out[$name] = [$out[$name], $value];
            }
        }

        return $out;
    }

    /**
     * Walk an IMAP BODYSTRUCTURE tree depth-first and yield each leaf part.
     *
     * @param  array<string,mixed>|null  $root
     * @return list<array{
     *     part:string,
     *     type:string,
     *     encoding?:string,
     *     filename?:string,
     *     contentId?:string,
     *     disposition?:string,
     *     inline:bool,
     *     size:int
     * }>
     */
    public static function flattenBodyStructure(?array $root): array
    {
        if ($root === null) {
            return [];
        }
        $out = [];
        self::walkPart($root, $out, '1');

        return $out;
    }

    /**
     * Determine whether a discovered part is a plain-text or HTML body part.
     *
     * @param  array<string,mixed>  $part
     */
    public static function classifyTextPart(array $part): ?string
    {
        if (($part['disposition'] ?? null) === 'attachment') {
            return null;
        }
        if (is_string($part['filename'] ?? null) && $part['filename'] !== '') {
            return null;
        }
        if (($part['type'] ?? null) === 'text/plain') {
            return 'text';
        }
        if (($part['type'] ?? null) === 'text/html') {
            return 'html';
        }

        return null;
    }

    /**
     * Determine whether a discovered part should be returned as an attachment.
     *
     * @param  array<string,mixed>  $part
     */
    public static function isAttachmentPart(array $part): bool
    {
        if (($part['disposition'] ?? null) === 'attachment') {
            return true;
        }
        if (is_string($part['filename'] ?? null) && $part['filename'] !== '') {
            return true;
        }
        if (is_string($part['contentId'] ?? null) && $part['contentId'] !== '') {
            return true;
        }

        return false;
    }

    /**
     * Normalize envelope addresses, dropping entries without an address.
     *
     * @param  list<array<string,mixed>>|null  $raw
     * @return list<array{address:string,name?:string}>
     */
    public static function normalizeAddresses(?array $raw): array
    {
        if ($raw === null) {
            return [];
        }
        $out = [];
        foreach ($raw as $entry) {
            if (! is_string($entry['address'] ?? null) || $entry['address'] === '') {
                continue;
            }
            $next = ['address' => $entry['address']];
            if (is_string($entry['name'] ?? null) && $entry['name'] !== '') {
                $next['name'] = $entry['name'];
            }
            $out[] = $next;
        }

        return $out;
    }

    /**
     * Coerce an envelope date into a UTC DateTimeImmutable, falling back to Unix epoch.
     */
    public static function normalizeDate(DateTimeInterface|string|null $raw): DateTimeImmutable
    {
        $utc = new DateTimeZone('UTC');
        if ($raw instanceof DateTimeInterface) {
            return DateTimeImmutable::createFromInterface($raw)->setTimezone($utc);
        }
        if (is_string($raw) && trim($raw) !== '') {
            try {
                return (new DateTimeImmutable($raw, $utc))->setTimezone($utc);
            } catch (Throwable) {
                // Fall through to epoch.
            }
        }

        return new DateTimeImmutable('@0');
    }

    /**
     * Coerce driver flags into a plain list of strings.
     *
     * @param  array<int|string,string>|null  $raw
     * @return list<string>
     */
    public static function normalizeFlags(?array $raw): array
    {
        if ($raw === null) {
            return [];
        }

        return array_values($raw);
    }

    /**
     * Normalize a mailbox list entry into an ImapFolder array.
     *
     * @param  array<string,mixed>  $raw
     * @return array{path:string,name:string,delimiter:string,subscribed:bool,specialUse?:string}
     */
    public static function normalizeFolder(array $raw): array
    {
        $path = is_string($raw['path'] ?? null) ? $raw['path'] : '';
        $delimiter = is_string($raw['delimiter'] ?? null) ? $raw['delimiter'] : '/';
        $segments = $delimiter !== '' ? explode($delimiter, $path) : [$path];
        $lastSegment = $segments[count($segments) - 1] ?? $path;
        $name = is_string($raw['name'] ?? null) ? $raw['name'] : $lastSegment;

        $folder = [
            'path' => $path,
            'name' => $name,
            'delimiter' => $delimiter,
            'subscribed' => (bool) ($raw['subscribed'] ?? false),
        ];
        if (is_string($raw['specialUse'] ?? null) && $raw['specialUse'] !== '') {
            $folder['specialUse'] = $raw['specialUse'];
        }

        return $folder;
    }

    /**
     * Normalize an envelope subject string.
     */
    public static function normalizeSubject(?string $raw): string
    {
        return $raw !== null ? trim($raw) : '';
    }

    /**
     * Return true if a BODYSTRUCTURE tree has any non-inline attachment.
     *
     * @param  array<string,mixed>|null  $root
     */
    public static function detectHasAttachments(?array $root): bool
    {
        if ($root === null) {
            return false;
        }

        return self::walkForAttachment($root);
    }

    /**
     * Normalize a driver envelope into from/to/cc/subject/date fields.
     *
     * @param  array<string,mixed>|null  $envelope
     * @return array{
     *     from:list<array{address:string,name?:string}>,
     *     to:list<array{address:string,name?:string}>,
     *     cc:list<array{address:string,name?:string}>,
     *     subject:string,
     *     date:DateTimeImmutable
     * }
     */
    public static function normalizeEnvelope(?array $envelope): array
    {
        $from = is_array($envelope['from'] ?? null) ? array_values($envelope['from']) : null;
        $to = is_array($envelope['to'] ?? null) ? array_values($envelope['to']) : null;
        $cc = is_array($envelope['cc'] ?? null) ? array_values($envelope['cc']) : null;
        $subject = is_string($envelope['subject'] ?? null) ? $envelope['subject'] : null;
        $rawDate = $envelope['date'] ?? null;
        $dateInput = ($rawDate instanceof DateTimeInterface || is_string($rawDate)) ? $rawDate : null;

        return [
            'from' => self::normalizeAddresses($from),
            'to' => self::normalizeAddresses($to),
            'cc' => self::normalizeAddresses($cc),
            'subject' => self::normalizeSubject($subject),
            'date' => self::normalizeDate($dateInput),
        ];
    }

    /**
     * List all mailbox folders available on the server.
     *
     * @return list<array{path:string,name:string,delimiter:string,subscribed:bool,specialUse?:string}>
     */
    public function listFolders(): array
    {
        $this->ensureConnected();
        try {
            $raw = $this->driver->list();

            return array_map(self::normalizeFolder(...), $raw);
        } catch (Throwable $error) {
            throw self::wrapProtocolError('list folders', $error);
        }
    }

    /**
     * Open the named mailbox folder so subsequent operations target it.
     */
    public function selectFolder(string $name): void
    {
        $this->ensureConnected();
        try {
            $this->driver->mailboxOpen($name);
            $this->currentFolder = $name;
        } catch (Throwable $error) {
            if (self::isFolderNotFound($error)) {
                throw new ImapError('folder-not-found', "Folder not found: {$name}", $error);
            }
            throw self::wrapProtocolError("open folder {$name}", $error);
        }
    }

    /**
     * Return a paginated, newest-first list of message summaries from a folder.
     *
     * @param  array{folder:string,limit?:int,offset?:int,since?:DateTimeInterface,search?:string}  $options
     * @return list<array{
     *     uid:int,
     *     from:list<array{address:string,name?:string}>,
     *     to:list<array{address:string,name?:string}>,
     *     subject:string,
     *     date:DateTimeImmutable,
     *     hasAttachments:bool,
     *     flags:list<string>
     * }>
     */
    public function listMessages(array $options): array
    {
        $this->ensureConnected();
        $folder = $options['folder'];
        if ($this->currentFolder !== $folder) {
            $this->selectFolder($folder);
        }

        $limit = max(0, $options['limit'] ?? 50);
        $offset = max(0, $options['offset'] ?? 0);

        try {
            $query = [];
            if (isset($options['since'])) {
                $query['since'] = $options['since'];
            }
            if (isset($options['search']) && $options['search'] !== '') {
                $query['text'] = $options['search'];
            }
            $result = $this->driver->search($query, ['uid' => true]);
            $uids = is_array($result) ? $result : [];
        } catch (Throwable $error) {
            throw self::wrapProtocolError('search messages', $error);
        }

        if ($uids === []) {
            return [];
        }

        sort($uids, SORT_NUMERIC);
        $end = max(0, count($uids) - $offset);
        $start = max(0, $end - $limit);
        $tail = array_slice($uids, $start, $end - $start);
        if ($tail === []) {
            return [];
        }

        try {
            $messages = $this->driver->fetchAll(
                $tail,
                ['uid' => true, 'envelope' => true, 'flags' => true, 'bodyStructure' => true, 'internalDate' => true],
                ['uid' => true],
            );
        } catch (Throwable $error) {
            throw self::wrapProtocolError('fetch message summaries', $error);
        }

        $summaries = [];
        foreach ($messages as $msg) {
            $env = self::normalizeEnvelope(is_array($msg['envelope'] ?? null) ? $msg['envelope'] : null);
            $bs = is_array($msg['bodyStructure'] ?? null) ? $msg['bodyStructure'] : null;
            $rawFlags = is_array($msg['flags'] ?? null) ? array_values($msg['flags']) : null;
            $summaries[] = [
                'uid' => is_numeric($msg['uid'] ?? null) ? (int) $msg['uid'] : 0,
                'from' => $env['from'],
                'to' => $env['to'],
                'subject' => $env['subject'],
                'date' => $env['date'],
                'hasAttachments' => self::detectHasAttachments($bs),
                'flags' => self::normalizeFlags($rawFlags),
            ];
        }

        usort($summaries, static fn (array $a, array $b): int => $b['uid'] <=> $a['uid']);

        return $summaries;
    }

    /**
     * Fetch the full content (headers, text, HTML, attachments) of a single message by UID.
     *
     * @return array{
     *     uid:int,
     *     from:list<array{address:string,name?:string}>,
     *     to:list<array{address:string,name?:string}>,
     *     cc?:list<array{address:string,name?:string}>,
     *     subject:string,
     *     date:DateTimeImmutable,
     *     text?:string,
     *     html?:string,
     *     attachments:list<array{
     *         filename?:string,
     *         contentType:string,
     *         content:string,
     *         size:int,
     *         inline:bool,
     *         contentId?:string
     *     }>,
     *     headers:array<string,string|list<string>>
     * }
     */
    public function fetchMessage(int $uid): array
    {
        $this->ensureFolder();
        try {
            $raw = $this->driver->fetchOne(
                (string) $uid,
                [
                    'uid' => true,
                    'envelope' => true,
                    'flags' => true,
                    'bodyStructure' => true,
                    'internalDate' => true,
                    'headers' => true,
                ],
                ['uid' => true],
            );
        } catch (Throwable $error) {
            throw self::wrapProtocolError("fetch message uid={$uid}", $error);
        }

        if ($raw === false) {
            throw new ImapError('message-not-found', "Message uid={$uid} not found");
        }

        $env = self::normalizeEnvelope(is_array($raw['envelope'] ?? null) ? $raw['envelope'] : null);
        $parts = self::flattenBodyStructure(is_array($raw['bodyStructure'] ?? null) ? $raw['bodyStructure'] : null);

        $textParts = array_values(array_filter($parts, static fn (array $part): bool => self::classifyTextPart($part) !== null));
        $attachmentParts = array_values(array_filter($parts, static fn (array $part): bool => self::isAttachmentPart($part)));

        $partIdSet = [];
        foreach (array_merge($textParts, $attachmentParts) as $part) {
            if ($part['part'] !== '') {
                $partIdSet[$part['part']] = $part['part'];
            }
        }
        $partIds = array_values($partIdSet);

        $downloaded = [];
        if ($partIds !== []) {
            try {
                $downloaded = $this->driver->downloadMany($uid, $partIds, ['uid' => true]);
            } catch (Throwable $error) {
                throw self::wrapProtocolError("download parts for uid={$uid}", $error);
            }
        }

        $text = null;
        $html = null;
        foreach ($textParts as $part) {
            $entry = $downloaded[$part['part']] ?? null;
            if ($entry === null || $entry['content'] === null) {
                continue;
            }
            $charset = is_string($entry['meta']['charset'] ?? null) ? $entry['meta']['charset'] : null;
            $decoded = self::decodeText($entry['content'], $charset);
            $kind = self::classifyTextPart($part);
            if ($kind === 'text' && $text === null) {
                $text = $decoded;
            }
            if ($kind === 'html' && $html === null) {
                $html = $decoded;
            }
        }

        $attachments = [];
        foreach ($attachmentParts as $part) {
            if (self::classifyTextPart($part) !== null) {
                continue;
            }
            $entry = $downloaded[$part['part']] ?? null;
            $content = $entry['content'] ?? '';
            $metaContentType = is_string($entry['meta']['contentType'] ?? null) ? $entry['meta']['contentType'] : null;
            $att = [
                'contentType' => $metaContentType ?? $part['type'],
                'content' => $content,
                'size' => strlen($content),
                'inline' => $part['inline'],
            ];
            $metaFilename = is_string($entry['meta']['filename'] ?? null) ? $entry['meta']['filename'] : null;
            $filename = $metaFilename ?? ($part['filename'] ?? null);
            if ($filename !== null && $filename !== '') {
                $att['filename'] = $filename;
            }
            if (isset($part['contentId']) && $part['contentId'] !== '') {
                $att['contentId'] = $part['contentId'];
            }
            $attachments[] = $att;
        }

        $rawHeaders = is_string($raw['headers'] ?? null) ? $raw['headers'] : null;
        $message = [
            'uid' => is_numeric($raw['uid'] ?? null) ? (int) $raw['uid'] : $uid,
            'from' => $env['from'],
            'to' => $env['to'],
            'subject' => $env['subject'],
            'date' => $env['date'],
            'attachments' => $attachments,
            'headers' => self::parseHeaders($rawHeaders),
        ];
        if ($env['cc'] !== []) {
            $message['cc'] = $env['cc'];
        }
        if ($text !== null) {
            $message['text'] = $text;
        }
        if ($html !== null) {
            $message['html'] = $html;
        }

        return $message;
    }

    /**
     * Add the `\Seen` flag to the message identified by `uid`.
     */
    public function markRead(int $uid): void
    {
        $this->ensureFolder();
        try {
            $this->driver->messageFlagsAdd([$uid], ['\\Seen'], ['uid' => true]);
        } catch (Throwable $error) {
            throw self::wrapProtocolError("mark read uid={$uid}", $error);
        }
    }

    /**
     * Remove the `\Seen` flag from the message identified by `uid`.
     */
    public function markUnread(int $uid): void
    {
        $this->ensureFolder();
        try {
            $this->driver->messageFlagsRemove([$uid], ['\\Seen'], ['uid' => true]);
        } catch (Throwable $error) {
            throw self::wrapProtocolError("mark unread uid={$uid}", $error);
        }
    }

    /**
     * Move the message identified by `uid` to `toFolder`.
     */
    public function moveMessage(int $uid, string $toFolder): void
    {
        $this->ensureFolder();
        try {
            $this->driver->messageMove([$uid], $toFolder, ['uid' => true]);
        } catch (Throwable $error) {
            if (self::isFolderNotFound($error)) {
                throw new ImapError('folder-not-found', "Folder not found: {$toFolder}", $error);
            }
            throw self::wrapProtocolError("move uid={$uid} → {$toFolder}", $error);
        }
    }

    /**
     * Permanently delete the message identified by `uid` from the current folder.
     */
    public function deleteMessage(int $uid): void
    {
        $this->ensureFolder();
        try {
            $this->driver->messageDelete([$uid], ['uid' => true]);
        } catch (Throwable $error) {
            throw self::wrapProtocolError("delete uid={$uid}", $error);
        }
    }

    /**
     * Gracefully log out and close the IMAP connection; idempotent.
     */
    public function disconnect(): void
    {
        if (! $this->connected) {
            return;
        }
        $this->connected = false;
        $this->currentFolder = null;
        try {
            $this->driver->logout();
        } catch (Throwable) {
            try {
                $this->driver->close();
            } catch (Throwable) {
                // Best-effort cleanup.
            }
        }
    }

    private function ensureConnected(): void
    {
        if (! $this->connected) {
            throw new ImapError('not-connected', 'IMAP client has been disconnected');
        }
    }

    private function ensureFolder(): string
    {
        $this->ensureConnected();
        if ($this->currentFolder === null || $this->currentFolder === '') {
            throw new ImapError(
                'no-folder-selected',
                'No IMAP folder selected — call selectFolder() first',
            );
        }

        return $this->currentFolder;
    }

    /**
     * @param  array<string,mixed>  $config
     * @return array{user:string,pass?:string,accessToken?:string}
     */
    private static function toDriverAuth(array $config): array
    {
        $auth = is_array($config['auth'] ?? null) ? $config['auth'] : [];
        $user = is_string($auth['user'] ?? null) ? $auth['user'] : '';
        if (array_key_exists('accessToken', $auth) && is_string($auth['accessToken'])) {
            return ['user' => $user, 'accessToken' => $auth['accessToken']];
        }

        return ['user' => $user, 'pass' => is_string($auth['pass'] ?? null) ? $auth['pass'] : ''];
    }

    private static function isAuthError(Throwable $error): bool
    {
        if ($error instanceof ImapDriverException) {
            return $error->authenticationFailed || $error->driverCode === 'AUTHENTICATIONFAILED';
        }

        return false;
    }

    private static function isFolderNotFound(Throwable $error): bool
    {
        if ($error instanceof ImapDriverException) {
            if ($error->driverCode === 'NoSuchMailbox' || $error->serverResponseCode === 'NONEXISTENT') {
                return true;
            }
        }

        return preg_match('/no such mailbox|nonexistent/i', $error->getMessage()) === 1;
    }

    private static function wrapProtocolError(string $action, Throwable $error): ImapError
    {
        return new ImapError('protocol-error', "IMAP {$action} failed: {$error->getMessage()}", $error);
    }

    /**
     * @param  array<string,mixed>  $node
     * @param  list<array{
     *     part:string,
     *     type:string,
     *     encoding?:string,
     *     filename?:string,
     *     contentId?:string,
     *     disposition?:string,
     *     inline:bool,
     *     size:int
     * }>  $out
     */
    private static function walkPart(array $node, array &$out, string $path): void
    {
        $childNodes = $node['childNodes'] ?? null;
        if (is_array($childNodes) && count($childNodes) > 0) {
            $children = array_values($childNodes);
            foreach ($children as $i => $child) {
                if (! is_array($child)) {
                    continue;
                }
                $childPath = $path === '' ? (string) ($i + 1) : $path.'.'.($i + 1);
                self::walkPart($child, $out, $childPath);
            }

            return;
        }

        $dispParams = is_array($node['dispositionParameters'] ?? null) ? $node['dispositionParameters'] : [];
        $params = is_array($node['parameters'] ?? null) ? $node['parameters'] : [];
        $filename = is_string($dispParams['filename'] ?? null)
            ? $dispParams['filename']
            : (is_string($params['name'] ?? null) ? $params['name'] : null);
        $disposition = is_string($node['disposition'] ?? null) ? strtolower($node['disposition']) : null;
        $rawId = is_string($node['id'] ?? null) && $node['id'] !== '' ? $node['id'] : null;
        $inline = $disposition === 'inline' || ($disposition === null && $rawId !== null);

        $part = [
            'part' => is_string($node['part'] ?? null) ? $node['part'] : $path,
            'type' => strtolower(is_string($node['type'] ?? null) ? $node['type'] : 'application/octet-stream'),
        ];
        if (is_string($node['encoding'] ?? null)) {
            $part['encoding'] = $node['encoding'];
        }
        if ($filename !== null) {
            $part['filename'] = $filename;
        }
        if ($rawId !== null) {
            $part['contentId'] = self::stripAngleBrackets($rawId);
        }
        if ($disposition !== null) {
            $part['disposition'] = $disposition;
        }
        $part['inline'] = $inline;
        $part['size'] = is_numeric($node['size'] ?? null) ? (int) $node['size'] : 0;

        $out[] = $part;
    }

    private static function stripAngleBrackets(string $value): string
    {
        if (str_starts_with($value, '<') && str_ends_with($value, '>')) {
            return substr($value, 1, -1);
        }

        return $value;
    }

    /**
     * @param  array<string,mixed>  $node
     */
    private static function walkForAttachment(array $node): bool
    {
        $disposition = is_string($node['disposition'] ?? null) ? strtolower($node['disposition']) : null;
        $dispParams = is_array($node['dispositionParameters'] ?? null) ? $node['dispositionParameters'] : [];
        $params = is_array($node['parameters'] ?? null) ? $node['parameters'] : [];
        $filename = is_string($dispParams['filename'] ?? null)
            ? $dispParams['filename']
            : (is_string($params['name'] ?? null) ? $params['name'] : null);

        if ($disposition === 'attachment') {
            return true;
        }
        if ($filename !== null && $filename !== '' && $disposition !== 'inline') {
            return true;
        }
        $childNodes = $node['childNodes'] ?? null;
        if (is_array($childNodes)) {
            foreach ($childNodes as $child) {
                if (is_array($child) && self::walkForAttachment($child)) {
                    return true;
                }
            }
        }

        return false;
    }

    private static function decodeText(string $bytes, ?string $charset): string
    {
        $encoding = strtolower(trim($charset ?? 'utf-8'));
        if ($encoding === '' || $encoding === 'utf-8' || $encoding === 'utf8') {
            return mb_convert_encoding($bytes, 'UTF-8', 'UTF-8');
        }
        $map = [
            'latin1' => 'ISO-8859-1',
            'latin-1' => 'ISO-8859-1',
            'iso-8859-1' => 'ISO-8859-1',
            'windows-1252' => 'Windows-1252',
            'cp1252' => 'Windows-1252',
            'us-ascii' => 'ASCII',
            'ascii' => 'ASCII',
        ];
        $phpEncoding = $map[$encoding] ?? $encoding;
        try {
            $converted = mb_convert_encoding($bytes, 'UTF-8', $phpEncoding);

            return is_string($converted) ? $converted : mb_convert_encoding($bytes, 'UTF-8', 'UTF-8');
        } catch (ValueError) {
            return mb_convert_encoding($bytes, 'UTF-8', 'UTF-8');
        }
    }
}
