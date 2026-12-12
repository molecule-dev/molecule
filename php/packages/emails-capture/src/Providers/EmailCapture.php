<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Contracts\EmailTransport;
use Molecule\Core\Capture;

final readonly class EmailCapture extends Capture implements EmailTransport
{
    public function sendMail(array $message): array
    {
        $to = $message['to'];
        $accepted = array_map(static fn ($v) => is_string($v) ? $v : $v['address'], is_array($to) && array_is_list($to) ? $to : [$to]);

        return $this->sendEvent('email', $accepted[0] ?? null, $message['subject'] ?? null, $message, 'sendMail', [$message], static fn ($id) => ['accepted' => $accepted, 'rejected' => [], 'messageId' => $id]);
    }
}
