<?php

declare(strict_types=1);

namespace Molecule\Realtime;

use RuntimeException;

/**
 * Yjs v1 binary update accumulator and state-snapshot encoder.
 *
 * Parses Yjs v1 client-struct blocks and delete-set blocks so multiple client
 * updates merge into a single valid Yjs v1 update readable by `Y.applyUpdate()`.
 */
final class YjsDocument
{
    /** @var list<string> */
    private array $updates = [];

    /** @var array<int,list<array{numStructs:int,clock:int,rawStructs:string}>> */
    private array $clientBlocks = [];

    /** @var array<int,list<array{clock:int,len:int}>> */
    private array $deleteSet = [];

    public function applyUpdate(string $update): void
    {
        $this->updates[] = $update;
        $this->parseUpdateIntoState($update);
    }

    public function encodeStateAsUpdate(): string
    {
        if ($this->updates === []) {
            return "\x00\x00";
        }
        if (count($this->updates) === 1) {
            return $this->updates[0];
        }

        // Merge client blocks (sorted by client descending as Yjs v1 expects).
        $clients = array_keys($this->clientBlocks);
        rsort($clients);
        $mergedClients = [];
        foreach ($clients as $clientId) {
            $blocks = $this->clientBlocks[$clientId];
            usort($blocks, static fn (array $a, array $b): int => $a['clock'] <=> $b['clock']);
            $totalStructs = 0;
            $firstClock = $blocks[0]['clock'];
            $raw = '';
            foreach ($blocks as $block) {
                $totalStructs += $block['numStructs'];
                $raw .= $block['rawStructs'];
            }
            $mergedClients[] = [
                'client' => $clientId,
                'numStructs' => $totalStructs,
                'clock' => $firstClock,
                'raw' => $raw,
            ];
        }

        $out = YjsAwareness::writeVarUint(count($mergedClients));
        foreach ($mergedClients as $entry) {
            $out .= YjsAwareness::writeVarUint($entry['numStructs']);
            $out .= YjsAwareness::writeVarUint($entry['client']);
            $out .= YjsAwareness::writeVarUint($entry['clock']);
            $out .= $entry['raw'];
        }

        // Encode delete set.
        $dsClients = array_keys($this->deleteSet);
        rsort($dsClients);
        $out .= YjsAwareness::writeVarUint(count($dsClients));
        foreach ($dsClients as $clientId) {
            $items = $this->deleteSet[$clientId];
            usort($items, static fn (array $a, array $b): int => $a['clock'] <=> $b['clock']);
            $out .= YjsAwareness::writeVarUint($clientId);
            $out .= YjsAwareness::writeVarUint(count($items));
            foreach ($items as $item) {
                $out .= YjsAwareness::writeVarUint($item['clock']);
                $out .= YjsAwareness::writeVarUint($item['len']);
            }
        }

        return $out;
    }

    public function destroy(): void
    {
        $this->updates = [];
        $this->clientBlocks = [];
        $this->deleteSet = [];
    }

    private function parseUpdateIntoState(string $buf): void
    {
        $offset = 0;
        $len = strlen($buf);
        if ($len === 0) {
            return;
        }
        $numClients = YjsAwareness::readVarUint($buf, $offset, $len);
        for ($i = 0; $i < $numClients; $i++) {
            $numStructs = YjsAwareness::readVarUint($buf, $offset, $len);
            $clientId = YjsAwareness::readVarUint($buf, $offset, $len);
            $clock = YjsAwareness::readVarUint($buf, $offset, $len);
            $start = $offset;
            for ($s = 0; $s < $numStructs; $s++) {
                self::skipStruct($buf, $offset, $len);
            }
            $this->clientBlocks[$clientId][] = [
                'numStructs' => $numStructs,
                'clock' => $clock,
                'rawStructs' => substr($buf, $start, $offset - $start),
            ];
        }

        if ($offset < $len) {
            $dsCount = YjsAwareness::readVarUint($buf, $offset, $len);
            for ($i = 0; $i < $dsCount; $i++) {
                $clientId = YjsAwareness::readVarUint($buf, $offset, $len);
                $numItems = YjsAwareness::readVarUint($buf, $offset, $len);
                for ($j = 0; $j < $numItems; $j++) {
                    $dsClock = YjsAwareness::readVarUint($buf, $offset, $len);
                    $dsLen = YjsAwareness::readVarUint($buf, $offset, $len);
                    $this->deleteSet[$clientId][] = ['clock' => $dsClock, 'len' => $dsLen];
                }
            }
        }
    }

    private static function skipStruct(string $buf, int &$offset, int $len): void
    {
        if ($offset >= $len) {
            throw new RuntimeException('Unexpected end of Yjs update.');
        }
        $info = ord($buf[$offset]);
        $offset++;
        $bits5 = $info & 0x1F;
        if ($bits5 === 0 || $bits5 === 10) {
            YjsAwareness::readVarUint($buf, $offset, $len);

            return;
        }
        if (($info & 0x80) !== 0) {
            YjsAwareness::readVarUint($buf, $offset, $len);
            YjsAwareness::readVarUint($buf, $offset, $len);
        }
        if (($info & 0x40) !== 0) {
            YjsAwareness::readVarUint($buf, $offset, $len);
            YjsAwareness::readVarUint($buf, $offset, $len);
        }
        if (($info & 0xC0) === 0) {
            $hasParentName = ord($buf[$offset]);
            $offset++;
            if ($hasParentName === 1) {
                YjsAwareness::readVarString($buf, $offset, $len);
            } else {
                YjsAwareness::readVarUint($buf, $offset, $len);
                YjsAwareness::readVarUint($buf, $offset, $len);
            }
            if (($info & 0x20) !== 0) {
                YjsAwareness::readVarString($buf, $offset, $len);
            }
        }
        switch ($bits5) {
            case 1:
                YjsAwareness::readVarUint($buf, $offset, $len);
                break;
            case 2:
                self::skipStringList($buf, $offset, $len);
                break;
            case 3:
            case 4:
            case 5:
                YjsAwareness::readVarString($buf, $offset, $len);
                break;
            case 6:
                YjsAwareness::readVarString($buf, $offset, $len);
                YjsAwareness::readVarString($buf, $offset, $len);
                break;
            case 7:
                self::skipTypeContent($buf, $offset, $len);
                break;
            case 8:
                self::skipAnyList($buf, $offset, $len);
                break;
            case 9:
                YjsAwareness::readVarString($buf, $offset, $len);
                self::skipAny($buf, $offset, $len);
                break;
            default:
                throw new RuntimeException("Unsupported Yjs content type: {$bits5}");
        }
    }

    private static function skipStringList(string $buf, int &$offset, int $len): void
    {
        $n = YjsAwareness::readVarUint($buf, $offset, $len);
        for ($i = 0; $i < $n; $i++) {
            YjsAwareness::readVarString($buf, $offset, $len);
        }
    }

    private static function skipTypeContent(string $buf, int &$offset, int $len): void
    {
        $typeRef = YjsAwareness::readVarUint($buf, $offset, $len);
        if ($typeRef === 3 || $typeRef === 4) {
            YjsAwareness::readVarString($buf, $offset, $len);
        }
    }

    private static function skipAnyList(string $buf, int &$offset, int $len): void
    {
        $n = YjsAwareness::readVarUint($buf, $offset, $len);
        for ($i = 0; $i < $n; $i++) {
            self::skipAny($buf, $offset, $len);
        }
    }

    private static function skipAny(string $buf, int &$offset, int $len): void
    {
        if ($offset >= $len) {
            throw new RuntimeException('Unexpected end of Yjs any value.');
        }
        $tag = ord($buf[$offset]);
        $offset++;
        match ($tag) {
            127, 126, 121, 120 => null, // undefined, null, false, true
            125 => self::skipVarInt($buf, $offset, $len),
            124 => $offset += 4, // float32
            123 => $offset += 8, // float64
            122 => $offset += 8, // bigint64
            119, 116 => YjsAwareness::readVarString($buf, $offset, $len), // string / uint8array
            118 => self::skipAnyMap($buf, $offset, $len),
            117 => self::skipAnyList($buf, $offset, $len),
            default => throw new RuntimeException("Unsupported lib0 any tag: {$tag}"),
        };
    }

    private static function skipVarInt(string $buf, int &$offset, int $len): void
    {
        if ($offset >= $len) {
            throw new RuntimeException('Unexpected end of varInt.');
        }
        $first = ord($buf[$offset]);
        $offset++;
        if (($first & 0x80) === 0) {
            return;
        }
        while ($offset < $len) {
            $byte = ord($buf[$offset]);
            $offset++;
            if (($byte & 0x80) === 0) {
                return;
            }
        }
    }

    private static function skipAnyMap(string $buf, int &$offset, int $len): void
    {
        $n = YjsAwareness::readVarUint($buf, $offset, $len);
        for ($i = 0; $i < $n; $i++) {
            YjsAwareness::readVarString($buf, $offset, $len);
            self::skipAny($buf, $offset, $len);
        }
    }
}
