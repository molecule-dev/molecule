<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\StructuredLog;

final class Pino extends StructuredLog
{
    /** @param array<string,mixed> $bindings */
    public function createChildLogger(array $bindings): self
    {
        return new self(['bindings' => array_replace($this->options['bindings'] ?? [], $bindings)] + $this->options);
    }

    protected function emit(string $level, array $args): void
    {
        if (! $args || ! $this->enabled($level)) {
            return;
        }
        $args = array_values($args);
        $row = ['level' => self::LEVELS[$level], 'time' => (int) floor(microtime(true) * 1000), 'pid' => getmypid(), 'hostname' => gethostname()];
        if (isset($this->options['name'])) {
            $row['name'] = $this->options['name'];
        }
        $row += $this->options['bindings'] ?? [];
        if (count($args) === 2 && is_string($args[0]) && (is_array($args[1]) || is_object($args[1]))) {
            $args = array_reverse($args);
        }
        if ($args[0] instanceof \Throwable) {
            $e = array_shift($args);
            $row['err'] = $e;
            if (! $args) {
                $args[] = $e->getMessage();
            }
        } elseif (is_array($args[0]) || is_object($args[0])) {
            $row += (array) array_shift($args);
        }
        if ($args) {
            $row['msg'] = self::format($args);
        }
        $this->send($row);
    }
}
