<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\StructuredLog;

final class Winston extends StructuredLog
{
    protected function emit(string $level, array $args): void
    {
        if (! $args || ! $this->enabled($level)) {
            return;
        }
        $args = array_values($args);
        $row = [];
        if (count($args) === 2 && is_string($args[0]) && (is_array($args[1]) || is_object($args[1]))) {
            $row = (array) array_pop($args);
        }
        if ($args[0] instanceof \Throwable) {
            $row['stack'] = $args[0]->getTraceAsString();
        }
        $row['message'] = self::format($args);
        $row['level'] = $level === 'trace' ? 'silly' : $level;
        $row['timestamp'] = (new \DateTimeImmutable('now', new \DateTimeZone('UTC')))->format('Y-m-d\TH:i:s.v\Z');
        ksort($row);
        $this->send($row);
    }
}
