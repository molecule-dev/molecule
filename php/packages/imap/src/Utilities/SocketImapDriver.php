<?php

declare(strict_types=1);

namespace Molecule\Utilities;

use DateTimeInterface;

/**
 * Native PHP IMAP4rev1 socket driver built on `stream_socket_client`.
 *
 * Implements the {@see ImapDriver} slice used by {@see ImapClient} without
 * requiring `ext-imap` (which was unbundled in PHP 8.4).
 */
final class SocketImapDriver implements ImapDriver
{
    /** @var resource|null */
    private $socket = null;

    private int $tagCounter = 0;

    private string $host;

    private int $port;

    private bool $secure;

    /** @var array{user:string,pass?:string,accessToken?:string} */
    private array $auth;

    private bool $rejectUnauthorized;

    /**
     * @param  array<string,mixed>  $options
     */
    public function __construct(array $options)
    {
        $this->host = is_string($options['host'] ?? null) ? $options['host'] : 'localhost';
        $this->port = is_numeric($options['port'] ?? null) ? (int) $options['port'] : 993;
        $this->secure = ($options['secure'] ?? true) !== false;
        $auth = is_array($options['auth'] ?? null) ? $options['auth'] : [];
        $parsedAuth = ['user' => is_string($auth['user'] ?? null) ? $auth['user'] : ''];
        if (is_string($auth['pass'] ?? null)) {
            $parsedAuth['pass'] = $auth['pass'];
        }
        if (is_string($auth['accessToken'] ?? null)) {
            $parsedAuth['accessToken'] = $auth['accessToken'];
        }
        $this->auth = $parsedAuth;
        $tls = is_array($options['tls'] ?? null) ? $options['tls'] : [];
        $this->rejectUnauthorized = ($tls['rejectUnauthorized'] ?? true) !== false;
    }

    public function connect(): void
    {
        $scheme = $this->secure ? 'ssl' : 'tcp';
        $host = str_contains($this->host, ':') && ! str_starts_with($this->host, '[')
            ? '['.$this->host.']'
            : $this->host;
        $address = sprintf('%s://%s:%d', $scheme, $host, $this->port);
        $context = stream_context_create([
            'ssl' => [
                'verify_peer' => $this->rejectUnauthorized,
                'verify_peer_name' => $this->rejectUnauthorized,
                'allow_self_signed' => ! $this->rejectUnauthorized,
                'peer_name' => $this->host,
            ],
        ]);

        $errno = 0;
        $errstr = '';
        $socket = @stream_socket_client($address, $errno, $errstr, 30.0, STREAM_CLIENT_CONNECT, $context);
        if ($socket === false) {
            $errMsg = is_string($errstr) ? $errstr : '';
            throw new ImapDriverException(
                $errMsg !== '' ? $errMsg : sprintf('Failed to connect to %s:%d', $this->host, $this->port),
            );
        }

        stream_set_timeout($socket, 30, 0);
        $this->socket = $socket;

        $greeting = $this->readLine();
        if (! str_starts_with($greeting, '* OK') && ! str_starts_with($greeting, '* PREAUTH')) {
            $this->close();
            throw new ImapDriverException('Unexpected IMAP greeting: '.$greeting);
        }

        if (str_starts_with($greeting, '* PREAUTH')) {
            return;
        }

        if (isset($this->auth['accessToken'])) {
            $payload = base64_encode('user='.$this->auth['user']."\x01auth=Bearer ".$this->auth['accessToken']."\x01\x01");
            $result = $this->command('AUTHENTICATE XOAUTH2 '.$payload);
        } else {
            $result = $this->command('LOGIN '.self::quote($this->auth['user']).' '.self::quote($this->auth['pass'] ?? ''));
        }

        if ($result['status'] !== 'OK') {
            $this->close();
            throw new ImapDriverException(
                $result['text'] !== '' ? $result['text'] : 'Authentication failed',
                'AUTHENTICATIONFAILED',
                $result['responseCode'],
                true,
            );
        }
    }

    public function logout(): void
    {
        if ($this->socket === null) {
            return;
        }
        try {
            $this->command('LOGOUT');
        } finally {
            $this->close();
        }
    }

    public function close(): void
    {
        if (is_resource($this->socket)) {
            @fclose($this->socket);
        }
        $this->socket = null;
    }

    /**
     * @return list<array<string,mixed>>
     */
    public function list(): array
    {
        $res = $this->command('LIST "" "*"');
        $this->assertOk($res, 'LIST failed');

        $folders = [];
        foreach ($res['untagged'] as $line) {
            if (preg_match('/^\* LIST \(([^)]*)\) ("([^"]*)"|NIL) ("((?:[^"\\\\]|\\\\.)*)"|(\S+))$/i', $line, $m) !== 1) {
                continue;
            }
            $flags = preg_split('/\s+/', trim($m[1]), -1, PREG_SPLIT_NO_EMPTY);
            $delimiter = strtoupper($m[2]) === 'NIL' ? '/' : ($m[3] !== '' ? $m[3] : '/');
            $path = isset($m[5]) && $m[5] !== '' ? stripcslashes($m[5]) : ($m[6] ?? '');
            $folder = [
                'path' => $path,
                'delimiter' => $delimiter,
                'subscribed' => true,
            ];
            if (is_array($flags)) {
                foreach ($flags as $flag) {
                    if (in_array($flag, ['\\Sent', '\\Drafts', '\\Trash', '\\Junk', '\\Archive', '\\Flagged', '\\All'], true)) {
                        $folder['specialUse'] = $flag;
                        break;
                    }
                }
            }
            $folders[] = $folder;
        }

        return $folders;
    }

    public function mailboxOpen(string $path): void
    {
        $res = $this->command('SELECT '.self::quote($path));
        if ($res['status'] !== 'OK') {
            $isMissing = $res['responseCode'] === 'NONEXISTENT'
                || $res['responseCode'] === 'TRYCREATE'
                || preg_match('/no such mailbox|nonexistent|does not exist/i', $res['text']) === 1;
            throw new ImapDriverException(
                $res['text'] !== '' ? $res['text'] : 'SELECT failed',
                $isMissing ? 'NoSuchMailbox' : null,
                $isMissing ? 'NONEXISTENT' : $res['responseCode'],
            );
        }
    }

    /**
     * @param  array<string,mixed>  $query
     * @param  array<string,mixed>  $options
     * @return list<int>
     */
    public function search(array $query, array $options = []): array
    {
        $criteria = [];
        if (($query['since'] ?? null) instanceof DateTimeInterface) {
            $criteria[] = 'SINCE '.$query['since']->format('d-M-Y');
        }
        if (is_string($query['text'] ?? null) && $query['text'] !== '') {
            $criteria[] = 'TEXT '.self::quote($query['text']);
        }
        if ($criteria === []) {
            $criteria[] = 'ALL';
        }

        $prefix = ($options['uid'] ?? true) ? 'UID ' : '';
        $res = $this->command($prefix.'SEARCH '.implode(' ', $criteria));
        $this->assertOk($res, 'SEARCH failed');

        $uids = [];
        foreach ($res['untagged'] as $line) {
            if (preg_match('/^\* SEARCH(?:\s+(.*))?$/i', $line, $m) === 1 && isset($m[1]) && trim($m[1]) !== '') {
                foreach (preg_split('/\s+/', trim($m[1])) ?: [] as $tok) {
                    if (ctype_digit($tok)) {
                        $uids[] = (int) $tok;
                    }
                }
            }
        }

        return $uids;
    }

    /**
     * @param  array<string,mixed>  $query
     * @param  array<string,mixed>  $options
     * @return array<string,mixed>|false
     */
    public function fetchOne(string $seq, array $query, array $options = []): array|false
    {
        $items = $this->fetchAll($seq, $query, $options);

        return $items[0] ?? false;
    }

    /**
     * @param  list<int>|string  $range
     * @param  array<string,mixed>  $query
     * @param  array<string,mixed>  $options
     * @return list<array<string,mixed>>
     */
    public function fetchAll(array|string $range, array $query, array $options = []): array
    {
        $set = is_array($range) ? implode(',', $range) : $range;
        if ($set === '') {
            return [];
        }

        $fields = ['UID'];
        if (($query['flags'] ?? false) === true) {
            $fields[] = 'FLAGS';
        }
        if (($query['envelope'] ?? false) === true) {
            $fields[] = 'ENVELOPE';
        }
        if (($query['bodyStructure'] ?? false) === true) {
            $fields[] = 'BODYSTRUCTURE';
        }
        if (($query['headers'] ?? false) === true) {
            $fields[] = 'BODY.PEEK[HEADER]';
        }

        $prefix = ($options['uid'] ?? true) ? 'UID ' : '';
        $res = $this->command($prefix.'FETCH '.$set.' ('.implode(' ', $fields).')');
        $this->assertOk($res, 'FETCH failed');

        $messages = [];
        foreach ($res['untagged'] as $line) {
            $parsed = self::parseFetchLine($line);
            if ($parsed !== null) {
                $messages[] = $parsed;
            }
        }

        return $messages;
    }

    /**
     * @param  list<int>  $range
     * @param  list<string>  $flags
     * @param  array<string,mixed>  $options
     */
    public function messageFlagsAdd(array $range, array $flags, array $options = []): bool
    {
        $prefix = ($options['uid'] ?? true) ? 'UID ' : '';
        $res = $this->command($prefix.'STORE '.implode(',', $range).' +FLAGS.SILENT ('.implode(' ', $flags).')');
        $this->assertOk($res, 'STORE +FLAGS failed');

        return true;
    }

    /**
     * @param  list<int>  $range
     * @param  list<string>  $flags
     * @param  array<string,mixed>  $options
     */
    public function messageFlagsRemove(array $range, array $flags, array $options = []): bool
    {
        $prefix = ($options['uid'] ?? true) ? 'UID ' : '';
        $res = $this->command($prefix.'STORE '.implode(',', $range).' -FLAGS.SILENT ('.implode(' ', $flags).')');
        $this->assertOk($res, 'STORE -FLAGS failed');

        return true;
    }

    /**
     * @param  list<int>  $range
     * @param  array<string,mixed>  $options
     */
    public function messageMove(array $range, string $destination, array $options = []): void
    {
        $prefix = ($options['uid'] ?? true) ? 'UID ' : '';
        $set = implode(',', $range);
        $res = $this->command($prefix.'MOVE '.$set.' '.self::quote($destination));
        if ($res['status'] !== 'OK') {
            $isMissing = $res['responseCode'] === 'NONEXISTENT'
                || $res['responseCode'] === 'TRYCREATE'
                || preg_match('/no such mailbox|nonexistent|does not exist/i', $res['text']) === 1;
            throw new ImapDriverException(
                $res['text'] !== '' ? $res['text'] : 'MOVE failed',
                $isMissing ? 'NoSuchMailbox' : null,
                $isMissing ? 'NONEXISTENT' : $res['responseCode'],
            );
        }
    }

    /**
     * @param  list<int>  $range
     * @param  array<string,mixed>  $options
     */
    public function messageDelete(array $range, array $options = []): bool
    {
        $this->messageFlagsAdd($range, ['\\Deleted'], $options);
        $res = $this->command('EXPUNGE');
        $this->assertOk($res, 'EXPUNGE failed');

        return true;
    }

    /**
     * @param  list<string>  $parts
     * @param  array<string,mixed>  $options
     * @return array<int|string,array{meta:array<string,mixed>,content:?string}>
     */
    public function downloadMany(int $range, array $parts, array $options = []): array
    {
        $out = [];
        $prefix = ($options['uid'] ?? true) ? 'UID ' : '';
        foreach ($parts as $part) {
            $res = $this->command($prefix.'FETCH '.$range.' (BODY.PEEK['.$part.'])');
            $this->assertOk($res, 'FETCH BODY part failed');
            $content = null;
            foreach ($res['untagged'] as $line) {
                $body = self::extractBodyPart($line, $part);
                if ($body !== null) {
                    $content = $body;
                    break;
                }
            }
            $out[$part] = [
                'meta' => [],
                'content' => $content,
            ];
        }

        return $out;
    }

    /**
     * @return array{status:string,responseCode:?string,text:string,untagged:list<string>}
     */
    private function command(string $command): array
    {
        if ($this->socket === null) {
            throw new ImapDriverException('IMAP socket is not connected');
        }
        $tag = 'A'.(++$this->tagCounter);
        $line = $tag.' '.$command."\r\n";
        if (@fwrite($this->socket, $line) === false) {
            throw new ImapDriverException('Failed to write IMAP command');
        }

        $untagged = [];
        while (true) {
            $resp = $this->readResponseItem();
            if (str_starts_with($resp, $tag.' ')) {
                $rest = substr($resp, strlen($tag) + 1);
                if (preg_match('/^(OK|NO|BAD)(?:\s+\[([A-Z0-9_-]+)[^\]]*\])?\s*(.*)$/i', $rest, $m) === 1) {
                    return [
                        'status' => strtoupper($m[1]),
                        'responseCode' => $m[2] !== '' ? strtoupper($m[2]) : null,
                        'text' => $m[3],
                        'untagged' => $untagged,
                    ];
                }

                return [
                    'status' => 'BAD',
                    'responseCode' => null,
                    'text' => $rest,
                    'untagged' => $untagged,
                ];
            }
            $untagged[] = $resp;
        }
    }

    private function readResponseItem(): string
    {
        $item = $this->readLine();
        while (preg_match('/\{(\d+)\}$/', $item, $m) === 1) {
            $size = (int) $m[1];
            $literal = $this->readExact($size);
            $tail = $this->readLine();
            $item .= "\r\n".$literal.$tail;
        }

        return $item;
    }

    private function readLine(): string
    {
        if ($this->socket === null) {
            throw new ImapDriverException('IMAP socket is closed');
        }
        $line = @fgets($this->socket, 65536);
        if ($line === false) {
            throw new ImapDriverException('Unexpected EOF from IMAP server');
        }

        return rtrim($line, "\r\n");
    }

    private function readExact(int $bytes): string
    {
        if ($this->socket === null) {
            throw new ImapDriverException('IMAP socket is closed');
        }
        $buf = '';
        while (strlen($buf) < $bytes) {
            $remaining = max(1, $bytes - strlen($buf));
            $chunk = @fread($this->socket, $remaining);
            if ($chunk === false || $chunk === '') {
                throw new ImapDriverException('Unexpected EOF while reading IMAP literal');
            }
            $buf .= $chunk;
        }

        return $buf;
    }

    /**
     * @param  array{status:string,responseCode:?string,text:string,untagged:list<string>}  $res
     */
    private function assertOk(array $res, string $fallback): void
    {
        if ($res['status'] !== 'OK') {
            throw new ImapDriverException(
                $res['text'] !== '' ? $res['text'] : $fallback,
                null,
                $res['responseCode'],
            );
        }
    }

    private static function quote(string $value): string
    {
        return '"'.str_replace(['\\', '"'], ['\\\\', '\\"'], $value).'"';
    }

    /**
     * @return array<string,mixed>|null
     */
    private static function parseFetchLine(string $line): ?array
    {
        if (preg_match('/^\* (\d+) FETCH \((.*)\)$/s', $line, $m) !== 1) {
            return null;
        }
        $body = $m[2];
        $msg = ['seq' => (int) $m[1], 'uid' => (int) $m[1]];
        if (preg_match('/\bUID\s+(\d+)/i', $body, $uidMatch) === 1) {
            $msg['uid'] = (int) $uidMatch[1];
        }
        if (preg_match('/\bFLAGS\s+\(([^)]*)\)/i', $body, $flagsMatch) === 1) {
            $flags = preg_split('/\s+/', trim($flagsMatch[1]), -1, PREG_SPLIT_NO_EMPTY);
            $msg['flags'] = is_array($flags) ? $flags : [];
        }
        if (preg_match('/BODY\[HEADER\]\s+\{(\d+)\}\r\n(.*)$/s', $body, $hdrMatch) === 1) {
            $len = (int) $hdrMatch[1];
            $msg['headers'] = substr($hdrMatch[2], 0, $len);
        }
        if (preg_match('/\bENVELOPE\s+\(/i', $body, $envMatch, PREG_OFFSET_CAPTURE) === 1) {
            $start = $envMatch[0][1] + strlen($envMatch[0][0]) - 1;
            $pos = $start;
            $parsed = self::parseSexp($body, $pos);
            if (is_array($parsed)) {
                $msg['envelope'] = [
                    'date' => is_string($parsed[0] ?? null) ? $parsed[0] : null,
                    'subject' => is_string($parsed[1] ?? null) ? $parsed[1] : null,
                    'from' => self::parseEnvelopeAddrList($parsed[2] ?? null),
                    'to' => self::parseEnvelopeAddrList($parsed[5] ?? null),
                    'cc' => self::parseEnvelopeAddrList($parsed[6] ?? null),
                ];
            }
        }
        if (preg_match('/\bBODYSTRUCTURE\s+\(/i', $body, $bsMatch, PREG_OFFSET_CAPTURE) === 1) {
            $start = $bsMatch[0][1] + strlen($bsMatch[0][0]) - 1;
            $pos = $start;
            $parsed = self::parseSexp($body, $pos);
            if (is_array($parsed)) {
                $msg['bodyStructure'] = self::sexpToBodyNode(array_values($parsed));
            }
        }

        return $msg;
    }

    private static function extractBodyPart(string $line, string $part): ?string
    {
        $pattern = '/BODY\['.preg_quote($part, '/').'\]\s+\{(\d+)\}\r\n(.*)$/si';
        if (preg_match($pattern, $line, $m) === 1) {
            return substr($m[2], 0, (int) $m[1]);
        }
        $quotedPattern = '/BODY\['.preg_quote($part, '/').'\]\s+"((?:[^"\\\\]|\\\\.)*)"/si';
        if (preg_match($quotedPattern, $line, $m) === 1) {
            return stripcslashes($m[1]);
        }

        return null;
    }

    /**
     * @return list<array{name?:string,address:string}>
     */
    private static function parseEnvelopeAddrList(mixed $node): array
    {
        if (! is_array($node)) {
            return [];
        }
        $out = [];
        foreach ($node as $item) {
            if (! is_array($item)) {
                continue;
            }
            $mailbox = is_string($item[2] ?? null) ? $item[2] : '';
            $host = is_string($item[3] ?? null) ? $item[3] : '';
            if ($mailbox === '' || $host === '') {
                continue;
            }
            $entry = ['address' => $mailbox.'@'.$host];
            if (is_string($item[0] ?? null) && $item[0] !== '') {
                $entry['name'] = $item[0];
            }
            $out[] = $entry;
        }

        return $out;
    }

    /**
     * @param  list<mixed>  $node
     * @return array<string,mixed>
     */
    private static function sexpToBodyNode(array $node): array
    {
        if (isset($node[0]) && is_array($node[0])) {
            $children = [];
            foreach ($node as $child) {
                if (is_array($child)) {
                    $children[] = self::sexpToBodyNode(array_values($child));
                } else {
                    break;
                }
            }

            return ['childNodes' => $children];
        }

        $type = is_string($node[0] ?? null) ? strtolower($node[0]) : 'application';
        $subtype = is_string($node[1] ?? null) ? strtolower($node[1]) : 'octet-stream';
        $params = self::pairListToMap($node[2] ?? null);
        $id = is_string($node[3] ?? null) ? $node[3] : null;
        $encoding = is_string($node[5] ?? null) ? $node[5] : null;
        $size = is_numeric($node[6] ?? null) ? (int) $node[6] : 0;

        $out = [
            'type' => $type.'/'.$subtype,
            'size' => $size,
        ];
        if ($params !== []) {
            $out['parameters'] = $params;
        }
        if ($id !== null) {
            $out['id'] = $id;
        }
        if ($encoding !== null) {
            $out['encoding'] = $encoding;
        }

        return $out;
    }

    /**
     * @return array<string,string>
     */
    private static function pairListToMap(mixed $list): array
    {
        if (! is_array($list)) {
            return [];
        }
        $out = [];
        $count = count($list);
        for ($i = 0; $i + 1 < $count; $i += 2) {
            if (is_string($list[$i]) && is_string($list[$i + 1])) {
                $out[strtolower($list[$i])] = $list[$i + 1];
            }
        }

        return $out;
    }

    private static function parseSexp(string $input, int &$pos): mixed
    {
        $len = strlen($input);
        while ($pos < $len && ($input[$pos] === ' ' || $input[$pos] === "\t" || $input[$pos] === "\r" || $input[$pos] === "\n")) {
            $pos++;
        }
        if ($pos >= $len) {
            return null;
        }
        $ch = $input[$pos];
        if ($ch === '(') {
            $pos++;
            $list = [];
            while ($pos < $len) {
                while ($pos < $len && ($input[$pos] === ' ' || $input[$pos] === "\t" || $input[$pos] === "\r" || $input[$pos] === "\n")) {
                    $pos++;
                }
                if ($pos < $len && $input[$pos] === ')') {
                    $pos++;
                    break;
                }
                $list[] = self::parseSexp($input, $pos);
            }

            return $list;
        }
        if ($ch === '"') {
            $pos++;
            $buf = '';
            while ($pos < $len) {
                $c = $input[$pos++];
                if ($c === '\\' && $pos < $len) {
                    $buf .= $input[$pos++];
                } elseif ($c === '"') {
                    break;
                } else {
                    $buf .= $c;
                }
            }

            return $buf;
        }
        if ($ch === '{') {
            $endBrace = strpos($input, "}\r\n", $pos);
            if ($endBrace !== false) {
                $size = (int) substr($input, $pos + 1, $endBrace - $pos - 1);
                $pos = $endBrace + 3;
                $lit = substr($input, $pos, $size);
                $pos += $size;

                return $lit;
            }
        }
        $start = $pos;
        while ($pos < $len && ! in_array($input[$pos], [' ', "\t", "\r", "\n", '(', ')'], true)) {
            $pos++;
        }
        $atom = substr($input, $start, $pos - $start);
        if (strtoupper($atom) === 'NIL') {
            return null;
        }

        return $atom;
    }
}
