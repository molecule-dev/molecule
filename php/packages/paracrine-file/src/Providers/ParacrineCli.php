<?php

declare(strict_types=1);

namespace Molecule\Providers;

use InvalidArgumentException;

final class ParacrineCli
{
    /**
     * @param  list<string>  $argv
     * @param  array{rootDir?:string}  $config
     * @return list<string>
     */
    public static function runCli(array $argv, array $config = []): array
    {
        $command = $argv[0] ?? null;
        $commandArgs = array_slice($argv, 1);
        ['flags' => $flags, 'rest' => $rest] = self::parseArgs($commandArgs);
        $asText = ($flags['text'] ?? false) === true;

        $store = new FileParacrine($config);
        try {
            switch ($command) {
                case 'send':
                    $body = implode(' ', $rest);
                    if ($body === '') {
                        throw new InvalidArgumentException("a message body is required: send \u{2026} <body>");
                    }
                    $input = [
                        'from' => self::requireString($flags, 'from'),
                        'to' => self::requireString($flags, 'to'),
                        'body' => $body,
                    ];
                    if (array_key_exists('subject', $flags)) {
                        $input['subject'] = is_string($flags['subject']) ? $flags['subject'] : 'true';
                    }
                    if (array_key_exists('thread', $flags)) {
                        $input['threadId'] = self::requireString($flags, 'thread');
                    }
                    $message = $store->send($input);

                    return [self::render($message, static fn (array $m): string => "sent {$m['id']} -> {$m['to']}", $asText)];

                case 'recv':
                    $query = ['for' => self::requireString($flags, 'for')];
                    if (array_key_exists('since', $flags)) {
                        $query['since'] = self::requireString($flags, 'since');
                    }
                    if (($flags['unread'] ?? false) === true) {
                        $query['unreadOnly'] = true;
                    }
                    if (array_key_exists('prefix', $flags)) {
                        $query['subjectPrefix'] = self::requireString($flags, 'prefix');
                    }
                    $messages = $store->receive($query);
                    if ($messages === []) {
                        return [$asText ? '(no messages)' : '[]'];
                    }

                    return array_map(
                        static fn (array $m): string => self::render(
                            $m,
                            static fn (array $msg): string => "{$msg['sentAt']} {$msg['from']} -> {$msg['to']}"
                                .(isset($msg['subject']) ? " \u{2014} {$msg['subject']}" : '')
                                ."\n{$msg['body']}",
                            $asText,
                        ),
                        $messages,
                    );

                case 'ack':
                    if ($rest === []) {
                        throw new InvalidArgumentException('ack needs at least one message id');
                    }
                    $by = self::requireString($flags, 'for');
                    foreach ($rest as $messageId) {
                        $store->ack($messageId, $by);
                    }

                    return ['acked '.count($rest)." message(s) for {$by}"];

                case 'reads':
                    if (count($rest) !== 1) {
                        throw new InvalidArgumentException('reads needs exactly one message id');
                    }
                    $reads = $store->reads($rest[0]);
                    if ($reads === []) {
                        return [$asText ? '(no receipts)' : '[]'];
                    }

                    return array_map(
                        static fn (array $r): string => self::render(
                            $r,
                            static fn (array $read): string => "read by {$read['by']} at {$read['at']}",
                            $asText,
                        ),
                        $reads,
                    );

                case 'status':
                    $status = $store->status();
                    $text = $status['unreadableLegacyFiles'] === []
                        ? '(no unreadable legacy files)'
                        : implode("\n", $status['unreadableLegacyFiles']);

                    return [self::render($status, static fn (): string => $text, $asText)];

                default:
                    throw new InvalidArgumentException(
                        "usage: paracrine <send|recv|ack|reads|status> \u{2026}  (send --from A --to B|--to * body; "
                        ."recv --for A [--unread]; ack --for A <id\u{2026}>; reads <id>; status)",
                    );
            }
        } finally {
            $store->close();
        }
    }

    /**
     * @param  list<string>  $argv
     * @return array{flags:array<string,string|true>,rest:list<string>}
     */
    private static function parseArgs(array $argv): array
    {
        $flags = [];
        $rest = [];
        $count = count($argv);
        for ($i = 0; $i < $count; $i++) {
            $arg = $argv[$i];
            if (! str_starts_with($arg, '--')) {
                $rest[] = $arg;

                continue;
            }
            $key = substr($arg, 2);
            $next = $argv[$i + 1] ?? null;
            if ($next !== null && ! str_starts_with($next, '--')) {
                $flags[$key] = $next;
                $i++;
            } else {
                $flags[$key] = true;
            }
        }

        return ['flags' => $flags, 'rest' => $rest];
    }

    /** @param array<string,string|true> $flags */
    private static function requireString(array $flags, string $key): string
    {
        $value = $flags[$key] ?? null;
        if (! is_string($value) || $value === '') {
            throw new InvalidArgumentException("--{$key} <value> is required");
        }

        return $value;
    }

    /**
     * @param  array<string,mixed>  $value
     * @param  callable(array<string,mixed>):string  $text
     */
    private static function render(array $value, callable $text, bool $asText): string
    {
        return $asText ? $text($value) : json_encode($value, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
    }
}
