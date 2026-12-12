<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Contracts\LogWriter;
use Molecule\Core\StructuredLog;

final class AxiomLogger extends StructuredLog
{
    public readonly bool $enabled;

    /** @param array<string,mixed> $options */
    public function __construct(private readonly Axiom $ingester, array $options = [], private readonly ?LogWriter $inner = new ConsoleLogger)
    {
        parent::__construct($options);
        $this->enabled = $ingester->enabled;
    }

    /** @param array<int|string,mixed> $args
     * @return array{message:string,fields:array<string,mixed>} */
    public static function splitLogArgs(array $args): array
    {
        $words = $fields = $errors = $extra = [];
        foreach ($args as $arg) {
            if (is_scalar($arg)) {
                $words[] = self::inspect($arg);
            } elseif ($arg instanceof \Throwable) {
                $errors[] = ['name' => $arg::class, 'message' => $arg->getMessage(), 'stack' => $arg->getTraceAsString()];
            } elseif (is_array($arg) && ! array_is_list($arg) || $arg instanceof \stdClass) {
                foreach ((array) $arg as $k => $value) {
                    $fields[(string) $k] = $value;
                }
            } else {
                $extra[] = $arg;
            }
        }
        if (count($errors) === 1) {
            $fields['error'] = $errors[0];
            if (! $words) {
                $words[] = $errors[0]['message'];
            }
        } elseif ($errors) {
            $fields['errors'] = $errors;
        }
        if ($extra) {
            $fields['args'] = $extra;
        }

        return ['message' => implode(' ', $words), 'fields' => $fields];
    }

    protected function emit(string $level, array $args): void
    {
        $this->inner?->$level(...$args);
        if (! $this->enabled || ! $this->enabled($level, 'info')) {
            return;
        }
        $data = self::splitLogArgs($args);
        $row = ['level' => $level, 'message' => $data['message']];
        if ($data['fields']) {
            $row['fields'] = ($this->options['fieldsMode'] ?? 'json') === 'json' ? self::encode($data['fields']) : $data['fields'];
        }
        $this->ingester->ingestLog($row);
    }

    public function flush(): void
    {
        $this->ingester->flush();
    }

    public function shutdown(int $deadlineMs = 5000): void
    {
        $this->ingester->shutdown($deadlineMs);
    }
}
