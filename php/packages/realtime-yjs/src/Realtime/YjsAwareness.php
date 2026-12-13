<?php

declare(strict_types=1);

namespace Molecule\Realtime;

use RuntimeException;

/**
 * Binary-compatible `y-protocols/awareness` state tracker for Yjs rooms.
 *
 * Encodes and decodes lib0 varUint / varString awareness frames identically to
 * `y-protocols/awareness`, enabling wire-level interoperability with Yjs JS clients.
 */
final class YjsAwareness
{
    public readonly int $clientID;

    /** @var array<int,array<string,mixed>> */
    private array $states = [];

    /** @var array<int,array{clock:int,lastUpdated:int}> */
    private array $meta = [];

    public function __construct(?int $clientID = null)
    {
        $this->clientID = $clientID ?? random_int(1, 2147483647);
    }

    /** @return array<int,array<string,mixed>> */
    public function getStates(): array
    {
        return $this->states;
    }

    /**
     * Applies a binary `y-protocols/awareness` update and returns added/updated/removed client IDs.
     *
     * @return array{added:list<int>,updated:list<int>,removed:list<int>}
     */
    public function applyUpdate(string $update): array
    {
        $offset = 0;
        $len = strlen($update);
        $count = self::readVarUint($update, $offset, $len);
        $added = [];
        $updated = [];
        $removed = [];
        $now = (int) floor(microtime(true) * 1000);

        for ($i = 0; $i < $count; $i++) {
            $clientId = self::readVarUint($update, $offset, $len);
            $clock = self::readVarUint($update, $offset, $len);
            $rawState = self::readVarString($update, $offset, $len);
            $state = json_decode($rawState, true);
            $prevMeta = $this->meta[$clientId] ?? null;
            $prevState = $this->states[$clientId] ?? null;

            if ($prevMeta === null || $prevMeta['clock'] < $clock || ($prevMeta['clock'] === $clock && $state === null && $prevState !== null)) {
                $this->meta[$clientId] = ['clock' => $clock, 'lastUpdated' => $now];
                if ($state === null) {
                    if ($prevState !== null) {
                        unset($this->states[$clientId]);
                        $removed[] = $clientId;
                    }
                } elseif (is_array($state)) {
                    if ($prevState === null) {
                        $added[] = $clientId;
                    } else {
                        $updated[] = $clientId;
                    }
                    $this->states[$clientId] = $state;
                }
            }
        }

        return ['added' => $added, 'updated' => $updated, 'removed' => $removed];
    }

    /** @param list<int> $clientIds */
    public function removeStates(array $clientIds): void
    {
        $now = (int) floor(microtime(true) * 1000);
        foreach ($clientIds as $clientId) {
            if (isset($this->states[$clientId])) {
                unset($this->states[$clientId]);
                $prevClock = $this->meta[$clientId]['clock'] ?? 0;
                $this->meta[$clientId] = ['clock' => $prevClock + 1, 'lastUpdated' => $now];
            }
        }
    }

    /** @param list<int> $clientIds */
    public function encodeUpdate(array $clientIds): string
    {
        $out = self::writeVarUint(count($clientIds));
        foreach ($clientIds as $clientId) {
            $state = $this->states[$clientId] ?? null;
            $clock = $this->meta[$clientId]['clock'] ?? 0;
            $json = $state === null ? 'null' : json_encode($state, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR);
            $out .= self::writeVarUint($clientId);
            $out .= self::writeVarUint($clock);
            $out .= self::writeVarString($json);
        }

        return $out;
    }

    public function destroy(): void
    {
        $this->states = [];
        $this->meta = [];
    }

    public static function writeVarUint(int $num): string
    {
        if ($num < 0) {
            throw new RuntimeException('Cannot encode negative varUint.');
        }
        $buf = '';
        while ($num > 0x7F) {
            $buf .= chr(0x80 | ($num & 0x7F));
            $num >>= 7;
        }
        $buf .= chr($num & 0x7F);

        return $buf;
    }

    public static function writeVarString(string $value): string
    {
        return self::writeVarUint(strlen($value)).$value;
    }

    public static function readVarUint(string $buf, int &$offset, int $len): int
    {
        $num = 0;
        $shift = 0;
        while ($offset < $len) {
            $byte = ord($buf[$offset]);
            $offset++;
            $num += ($byte & 0x7F) << $shift;
            if ($byte < 0x80) {
                return $num;
            }
            $shift += 7;
            if ($shift > 56) {
                throw new RuntimeException('Integer out of range while decoding varUint.');
            }
        }
        throw new RuntimeException('Unexpected end of buffer while decoding varUint.');
    }

    public static function readVarString(string $buf, int &$offset, int $len): string
    {
        $strLen = self::readVarUint($buf, $offset, $len);
        if ($offset + $strLen > $len) {
            throw new RuntimeException('Unexpected end of buffer while decoding varString.');
        }
        $val = substr($buf, $offset, $strLen);
        $offset += $strLen;

        return $val;
    }
}
