<?php

declare(strict_types=1);

namespace Molecule\Core;

final class PublicIp
{
    public static function isPublicIpv4(string $ip): bool
    {
        $parts = explode('.', $ip);
        if (count($parts) !== 4) {
            return false;
        }
        $octets = [];
        foreach ($parts as $part) {
            if ($part === '' || ! ctype_digit($part)) {
                return false;
            }
            $n = (int) $part;
            if ($n < 0 || $n > 255) {
                return false;
            }
            $octets[] = $n;
        }
        [$a, $b, $c] = $octets;
        if ($a === 0 || $a === 10 || $a === 127) {
            return false;
        }
        if ($a === 100 && $b >= 64 && $b <= 127) {
            return false;
        }
        if ($a === 169 && $b === 254) {
            return false;
        }
        if ($a === 172 && $b >= 16 && $b <= 31) {
            return false;
        }
        if ($a === 192 && $b === 168) {
            return false;
        }
        if ($a === 192 && $b === 0 && ($c === 0 || $c === 2)) {
            return false;
        }
        if ($a === 198 && ($b === 18 || $b === 19)) {
            return false;
        }
        if ($a === 198 && $b === 51 && $c === 100) {
            return false;
        }
        if ($a === 203 && $b === 0 && $c === 113) {
            return false;
        }
        if ($a >= 224) {
            return false;
        }

        return true;
    }

    /** @return list<int>|null */
    public static function ipv6ToBytes(mixed $ip): ?array
    {
        $text = is_scalar($ip) ? (string) $ip : '';
        if (! str_contains($text, ':')) {
            return null;
        }
        $firstDouble = strpos($text, '::');
        if ($firstDouble !== false && strpos($text, '::', $firstDouble + 1) !== false) {
            return null;
        }

        $groupsOf = static function (string $part): ?array {
            if ($part === '') {
                return [];
            }
            $out = [];
            $pieces = explode(':', $part);
            $lastIndex = count($pieces) - 1;
            foreach ($pieces as $i => $piece) {
                if (str_contains($piece, '.')) {
                    if ($i !== $lastIndex) {
                        return null;
                    }
                    $quadParts = explode('.', $piece);
                    if (count($quadParts) !== 4) {
                        return null;
                    }
                    $quad = [];
                    foreach ($quadParts as $q) {
                        if ($q === '' || ! ctype_digit($q)) {
                            return null;
                        }
                        $val = (int) $q;
                        if ($val < 0 || $val > 255) {
                            return null;
                        }
                        $quad[] = $val;
                    }
                    $out[] = ($quad[0] << 8) | $quad[1];
                    $out[] = ($quad[2] << 8) | $quad[3];

                    continue;
                }
                if (preg_match('/^[0-9a-fA-F]{1,4}$/D', $piece) !== 1) {
                    return null;
                }
                $out[] = (int) hexdec($piece);
            }

            return $out;
        };

        if ($firstDouble === false) {
            $groups = $groupsOf($text);
            if ($groups === null || count($groups) !== 8) {
                return null;
            }
        } else {
            $head = $groupsOf(substr($text, 0, $firstDouble));
            $tail = $groupsOf(substr($text, $firstDouble + 2));
            if ($head === null || $tail === null || count($head) + count($tail) >= 8) {
                return null;
            }
            $zeros = array_fill(0, 8 - count($head) - count($tail), 0);
            $groups = array_merge($head, $zeros, $tail);
        }

        $bytes = [];
        foreach ($groups as $g) {
            $bytes[] = ($g >> 8) & 0xFF;
            $bytes[] = $g & 0xFF;
        }

        return $bytes;
    }

    public static function isPublicIpv6(mixed $ip): bool
    {
        $text = is_scalar($ip) ? (string) $ip : '';
        if (str_contains($text, '%')) {
            return false;
        }
        $bytes = self::ipv6ToBytes($text);
        if ($bytes === null) {
            return false;
        }

        [$b0, $b1, $b2, $b3] = $bytes;
        $zeroFrom = static function (int $from, int $n) use ($bytes): bool {
            for ($i = $from; $i < $from + $n; $i++) {
                if ($bytes[$i] !== 0) {
                    return false;
                }
            }

            return true;
        };

        if ($zeroFrom(0, 10) && $bytes[10] === 0xFF && $bytes[11] === 0xFF) {
            return self::isPublicIpv4("{$bytes[12]}.{$bytes[13]}.{$bytes[14]}.{$bytes[15]}");
        }
        if ($zeroFrom(0, 12)) {
            return false;
        }
        if ($b0 === 0x00 && $b1 === 0x64 && $b2 === 0xFF && $b3 === 0x9B) {
            return false;
        }
        if ($b0 === 0x20 && $b1 === 0x02) {
            return false;
        }
        if ($b0 === 0xFE && ($b1 & 0xC0) === 0x80) {
            return false;
        }
        if (($b0 & 0xFE) === 0xFC) {
            return false;
        }
        if ($b0 === 0xFF) {
            return false;
        }
        if ($b0 === 0x01 && $b1 === 0x00 && $zeroFrom(2, 6)) {
            return false;
        }
        if ($b0 === 0x20 && $b1 === 0x01) {
            if ($b2 === 0x0D && $b3 === 0xB8) {
                return false;
            }
            if ($b2 === 0x00 && $b3 <= 0x03) {
                return false;
            }
        }

        return ($b0 & 0xE0) === 0x20;
    }

    /** @param list<array{address:string,family:int}> $addrs */
    public static function isDialable(array $addrs): bool
    {
        return array_all(
            $addrs,
            static fn (array $entry): bool => $entry['family'] === 6
                ? self::isPublicIpv6($entry['address'])
                : self::isPublicIpv4($entry['address']),
        );
    }

    /** @return array{address:string,family:int}|null */
    public static function resolvePublicAddress(string $hostname): ?array
    {
        if (filter_var($hostname, FILTER_VALIDATE_IP, FILTER_FLAG_IPV4) !== false) {
            return self::isPublicIpv4($hostname) ? ['address' => $hostname, 'family' => 4] : null;
        }
        if (filter_var($hostname, FILTER_VALIDATE_IP, FILTER_FLAG_IPV6) !== false) {
            return self::isPublicIpv6($hostname) ? ['address' => $hostname, 'family' => 6] : null;
        }

        $addrs = [];
        $records = @dns_get_record($hostname, DNS_A | DNS_AAAA);
        if (is_array($records)) {
            foreach ($records as $record) {
                if (isset($record['ip']) && is_string($record['ip'])) {
                    $addrs[] = ['address' => $record['ip'], 'family' => 4];
                } elseif (isset($record['ipv6']) && is_string($record['ipv6'])) {
                    $addrs[] = ['address' => $record['ipv6'], 'family' => 6];
                }
            }
        }
        if ($addrs === []) {
            $ips = @gethostbynamel($hostname);
            if (is_array($ips)) {
                foreach ($ips as $ip) {
                    $addrs[] = ['address' => $ip, 'family' => 4];
                }
            }
        }
        if ($addrs === [] || ! self::isDialable($addrs)) {
            return null;
        }

        return $addrs[0];
    }
}
