<?php

declare(strict_types=1);

namespace Molecule\Core;

abstract class ChatTranscript
{
    abstract public string $format {get; }

    abstract public string $label {get; }

    /** @param array{text:string,fileName?:string} $input */
    abstract public function detect(array $input): bool;

    /** @param array{text:string,fileName?:string} $input
     * @return array<string,mixed> */
    abstract public function read(array $input): array;

    /** @return list<string> */
    protected static function lines(string $text): array
    {
        return explode("\n", str_replace(["\r\n", "\r"], "\n", $text));
    }

    /** @param list<array{role:string,text:string,files:list<mixed>}> $turns */
    protected static function append(array &$turns, ?string $role, string $body): void
    {
        $body = trim($body);
        if ($body === '' || $role === null) {
            return;
        }
        $last = array_key_last($turns);
        if ($last !== null && $turns[$last]['role'] === $role) {
            $turns[$last]['text'] .= "\n\n".$body;
        } else {
            $turns[] = ['role' => $role, 'text' => $body, 'files' => []];
        }
    }

    protected static function iso(mixed $value): ?string
    {
        if (! is_int($value) && ! is_float($value)) {
            return null;
        }
        $seconds = (int) floor((int) $value / 1000);

        return gmdate('Y-m-d\TH:i:s', $seconds).sprintf('.%03dZ', (int) $value - $seconds * 1000);
    }

    /** @return array{role:string,text:string,files:list<mixed>,timestamp?:string,model?:string} */
    protected static function turn(string $role, string $text, mixed $time, ?string $model = null): array
    {
        $turn = ['role' => $role, 'text' => $text, 'files' => []];
        if (($stamp = self::iso($time)) !== null) {
            $turn['timestamp'] = $stamp;
        }
        if ($model !== null) {
            $turn['model'] = $model;
        }

        return $turn;
    }
}
