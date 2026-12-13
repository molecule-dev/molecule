<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Illuminate\Http\Client\Factory;
use RuntimeException;
use Symfony\Component\Mime\Address;
use Symfony\Component\Mime\Email;
use Symfony\Component\Process\Process;

final readonly class Sendmail extends MailTransport
{
    public function __construct(Factory $http, private ?string $path = null)
    {
        parent::__construct($http);
    }

    public function sendMail(array $message): array
    {
        $path = $this->path ?? env('SENDMAIL_PATH', '/usr/sbin/sendmail');
        if (! is_file($path)) {
            throw new RuntimeException('Sendmail could not be started (ENOENT).');
        }
        if (! is_executable($path)) {
            throw new RuntimeException('Sendmail could not be started (EACCES).');
        }
        $email = new Email;
        $from = null;
        $accepted = [];
        try {
            foreach (['from', 'to', 'cc', 'bcc', 'replyTo'] as $field) {
                if (! isset($message[$field])) {
                    continue;
                }
                $values = $message[$field];
                if (! is_array($values) || ! array_is_list($values)) {
                    $values = [$values];
                }
                $addresses = [];
                foreach ($values as $address) {
                    $entry = is_string($address) ? Address::create($address) : new Address($address['address'], $address['name'] ?? '');
                    $raw = $entry->getAddress();
                    if (str_starts_with($raw, '-') || preg_match('/[\x00-\x20\x7f]/', $raw)) {
                        throw new RuntimeException('Invalid envelope');
                    }
                    $addresses[] = $entry;
                    if ($field === 'from') {
                        $from ??= $raw;
                    }
                    if (in_array($field, ['to', 'cc', 'bcc'], true)) {
                        $accepted[] = $raw;
                    }
                }
                $email->$field(...$addresses);
            }
            if (! $accepted) {
                throw new RuntimeException('No recipients');
            }
        } catch (\Throwable) {
            throw new RuntimeException('Sendmail requires valid envelope addresses.');
        }
        $email->subject($message['subject'] ?? '');
        if (isset($message['html'])) {
            $email->html($message['html']);
        }
        if (isset($message['text']) || ! isset($message['html'])) {
            $email->text($message['text'] ?? '');
        }
        foreach ($message['attachments'] ?? [] as $attachment) {
            if (! is_string($attachment['content'] ?? null)) {
                throw new RuntimeException('Sendmail could not queue the message.');
            }
            $email->attach($this->bytes($attachment), $attachment['filename'] ?? null, $attachment['contentType'] ?? null);
        }
        $id = isset($message['messageId']) ? trim($message['messageId'], '<>') : $email->generateMessageId();
        $email->getHeaders()->addIdHeader('Message-ID', $id);
        $args = [$path, '-i'];
        if ($from !== null) {
            array_push($args, '-f', $from);
        }
        $process = new Process([...$args, ...$accepted]);
        $process->setInput(str_replace("\r\n", "\n", $email->toString()));
        try {
            $code = $process->run();
        } catch (\Throwable) {
            throw new RuntimeException('Sendmail could not queue the message.');
        }
        if ($code !== 0) {
            throw new RuntimeException("Sendmail exited with status $code.");
        }

        return ['accepted' => $accepted, 'rejected' => [], 'messageId' => "<$id>", 'response' => 'Messages queued for delivery'];
    }
}
