<?php

declare(strict_types=1);

namespace Molecule;

use Molecule\Contracts\LogWriter;

final readonly class BondLogger implements LogWriter
{
    private const LEVELS = ['trace' => 0, 'debug' => 1, 'info' => 2, 'warn' => 3, 'error' => 4, 'silent' => 5];

    public function __construct(private Bonds $registry) {}

    private function write(string $level, mixed ...$args): void
    {
        $writer = $this->registry->get('logger');
        if ($writer !== null) {
            $writer->$level(...$args);

            return;
        }
        $minimum = self::LEVELS[strtolower((string) getenv('LOG_LEVEL'))] ?? self::LEVELS['info'];
        if (self::LEVELS[$level] >= $minimum) {
            error_log(implode(' ', array_map(static fn ($value) => is_string($value) ? $value : json_encode($value, JSON_PARTIAL_OUTPUT_ON_ERROR | JSON_UNESCAPED_UNICODE), $args)));
        }
    }

    public function trace(mixed ...$args): void
    {
        $this->write('trace', ...$args);
    }

    public function debug(mixed ...$args): void
    {
        $this->write('debug', ...$args);
    }

    public function info(mixed ...$args): void
    {
        $this->write('info', ...$args);
    }

    public function warn(mixed ...$args): void
    {
        $this->write('warn', ...$args);
    }

    public function error(mixed ...$args): void
    {
        $this->write('error', ...$args);
    }
}
