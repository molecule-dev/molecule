<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Bonds;
use Molecule\Contracts\LogWriter;
use Molecule\Core\Logger;

final class Loglevel implements LogWriter
{
    /** @var array<string,Logger> */
    private array $instances = [];

    private Logger $default;

    public function __construct(private readonly LogWriter $writer = new ConsoleLogger)
    {
        $this->default = $this->createLogger();
    }

    /** @param array{name?:string,level?:string} $options */
    public function createLogger(array $options = []): Logger
    {
        $name = $options['name'] ?? 'molecule';
        $logger = $this->instances[$name] ??= new Logger(new Bonds, $this->writer);
        $logger->setLevel($options['level'] ?? 'trace');

        return $logger;
    }

    public function setLevel(string $level): void
    {
        $this->default->setLevel($level);
    }

    public function getLevel(): string
    {
        return $this->default->getLevel();
    }

    public function trace(mixed ...$args): void
    {
        $this->default->trace(...$args);
    }

    public function debug(mixed ...$args): void
    {
        $this->default->debug(...$args);
    }

    public function info(mixed ...$args): void
    {
        $this->default->info(...$args);
    }

    public function warn(mixed ...$args): void
    {
        $this->default->warn(...$args);
    }

    public function error(mixed ...$args): void
    {
        $this->default->error(...$args);
    }
}
