<?php

declare(strict_types=1);

namespace Molecule\Contracts;

interface LogWriter
{
    public function trace(mixed ...$args): void;

    public function debug(mixed ...$args): void;

    public function info(mixed ...$args): void;

    public function warn(mixed ...$args): void;

    public function error(mixed ...$args): void;
}
