<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use Molecule\Contracts\LogWriter;

final readonly class ConsoleLogger implements LogWriter
{
    /** @param null|Closure(string,array<mixed>):void $output */
    public function __construct(private ?Closure $output = null) {}

    private function write(string $level, mixed ...$args): void
    {
        if ($this->output) {
            ($this->output)($level, $args);

            return;
        }
        error_log(implode(' ', array_map(static fn ($v) => is_string($v) ? $v : json_encode($v, JSON_PARTIAL_OUTPUT_ON_ERROR | JSON_UNESCAPED_UNICODE), $args)));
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
