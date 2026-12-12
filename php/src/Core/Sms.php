<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class Sms extends Service
{
    protected function category(): string
    {
        return 'sms';
    }

    protected function missing(): string
    {
        return "SMS provider not configured. Bond one first using bond('sms', provider).";
    }

    public function send(mixed $to, mixed $message, mixed $options = null): mixed
    {
        return $this->forward('send', $to, $message, $options);
    }

    public function sendBulk(mixed $messages): mixed
    {
        return $this->forward('sendBulk', $messages);
    }

    public function getStatus(mixed $messageId): mixed
    {
        return $this->forward('getStatus', $messageId);
    }
}
