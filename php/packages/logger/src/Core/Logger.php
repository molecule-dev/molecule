<?php

declare(strict_types=1);

namespace Molecule\Core;

use InvalidArgumentException;
use Molecule\Bonds;
use Molecule\Contracts\LogWriter;
use Molecule\Providers\ConsoleLogger;

final class Logger implements LogWriter
{
    private const LEVELS = ['trace' => 0, 'debug' => 1, 'info' => 2, 'warn' => 3, 'error' => 4, 'silent' => 5];

    private ?string $level = null;

    public function __construct(private readonly Bonds $registry, private readonly LogWriter $fallback = new ConsoleLogger) {}

    public function setLevel(string $level): void
    {
        if (! isset(self::LEVELS[$level])) {
            throw new InvalidArgumentException('Unknown log level');
        }
        $this->level = $level;
    }

    public function getLevel(): string
    {
        if ($this->level === null) {
            $level = strtolower((string) env('LOG_LEVEL', 'info'));
            $this->level = isset(self::LEVELS[$level]) ? $level : 'info';
        }

        return $this->level;
    }

    public function setLogger(LogWriter $logger): void
    {
        $this->registry->bond('logger', $logger);
    }

    public function hasLogger(): bool
    {
        return $this->registry->isBonded('logger') && $this->registry->get('logger') !== $this->fallback;
    }

    public function resetLogger(): void
    {
        $this->setLogger($this->fallback);
    }

    private function write(string $level, mixed ...$args): void
    {
        if (self::LEVELS[$level] >= self::LEVELS[$this->getLevel()]) {
            ($this->registry->get('logger') ?? $this->fallback)->$level(...$args);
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
