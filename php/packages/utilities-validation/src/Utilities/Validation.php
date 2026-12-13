<?php

declare(strict_types=1);

namespace Molecule\Utilities;

use InvalidArgumentException;
use Molecule\Contracts\ValidationSchema;

final class Validation
{
    public static function isUuid(string $uuid): bool
    {
        return preg_match('/^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-8][0-9a-f]{3}-[089ab][0-9a-f]{3}-[0-9a-f]{12}|ffffffff-ffff-ffff-ffff-ffffffffffff)$/iD', $uuid) === 1;
    }

    /** Original @molecule/api-utilities-validation 1.0.4 semantics. */
    public static function isLegacyUuid(string $uuid): bool
    {
        return preg_match('/^[0-9a-f]{8}-[0-9a-f]{4}-[0-5][0-9a-f]{3}-[089ab][0-9a-f]{3}-[0-9a-f]{12}$/iD', $uuid) === 1;
    }

    public static function isEmail(string $email, bool $strict = false): bool
    {
        // ECMAScript whitespace includes BOM and excludes U+0085, unlike PCRE Unicode \s.
        if ($strict && preg_match('/[\x{2028}\x{2029}]/u', $email)) {
            return false;
        }
        $email = preg_replace('/[\p{Z}\x{FEFF}]/u', ' ', $email);
        if ($email === null) {
            return false;
        }
        if (! $strict) {
            return preg_match('/^[^\s@]+@[^\s@]+\.[^\s@]+$/D', $email) === 1;
        }
        $pattern = <<<'REGEX'
~^(([^<>()\[\]\\.,;:\s@"]+(\.[^<>()\[\]\\.,;:\s@"]+)*)|("[^\n\r]+"))@((\[?[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\]?)|(([a-zA-Z\-0-9]+\.)+[a-zA-Z]{2,}))$~D
REGEX;

        return preg_match($pattern, $email) === 1;
    }

    public static function getValidProps(string $name, ValidationSchema $schema, mixed $props): mixed
    {
        $result = self::safeParse($schema, $props);
        if ($result['success']) {
            return $result['data'];
        }
        $messages = [];
        foreach ($result['error']['issues'] as $issue) {
            $messages[] = $name.'.'.implode('.', $issue['path']).': '.$issue['message'];
        }

        throw new InvalidArgumentException(implode(', ', $messages));
    }

    /** @return array{success:true,data:mixed}|array{success:false,error:array{issues:list<array{path:list<int|string>,message:string}>}} */
    public static function safeParse(ValidationSchema $schema, mixed $data): array
    {
        return $schema->safeParse($data);
    }

    public static function validate(ValidationSchema $schema, mixed $data): mixed
    {
        return $schema->parse($data);
    }
}
