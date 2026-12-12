<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\ActivitySink;
use Molecule\Core\Logger;
use Throwable;

final readonly class ConsoleActivity implements ActivitySink
{
    public function __construct(private Logger $logger) {}

    public function record(array $event): void
    {
        $message = '[activity] '.$event['type'].' '.$event['status'];
        try {
            $this->logger->info($message, array_intersect_key($event, array_flip(['id', 'type', 'status', 'timestamp'])));
        } catch (Throwable) {
            error_log('Activity logger failed.');
            error_log($message);
        }
    }
}
