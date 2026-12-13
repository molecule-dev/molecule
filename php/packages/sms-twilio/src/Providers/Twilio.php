<?php

declare(strict_types=1);

namespace Molecule\Providers;

use DateTimeImmutable;
use DateTimeInterface;
use DateTimeZone;
use Molecule\Core\SmsGateway;
use RuntimeException;

final readonly class Twilio extends SmsGateway
{
    /** @return array{string,string,string} */
    private function credentials(): array
    {
        $id = $this->option('accountSid', 'TWILIO_ACCOUNT_SID');
        $key = $this->option('authToken', 'TWILIO_AUTH_TOKEN');
        if ($id === '') {
            throw new RuntimeException('Twilio accountSid is required. Set config.accountSid or TWILIO_ACCOUNT_SID.');
        }
        if ($key === '') {
            throw new RuntimeException('Twilio authToken is required. Set config.authToken or TWILIO_AUTH_TOKEN.');
        }

        return ['https://api.twilio.com/2010-04-01/Accounts/'.rawurlencode($id).'/Messages', $id, $key];
    }

    private function status(string $status): string
    {
        return match ($status) {
            'sending','sent' => 'sent',
            'delivered','read' => 'delivered',
            'failed','undelivered','canceled' => 'failed',
            default => 'queued',
        };
    }

    public function send(string $to, string $message, ?array $options = null): array
    {
        [$url,$id,$key] = $this->credentials();
        $from = $options['from'] ?? $this->option('defaultFrom', 'TWILIO_FROM_NUMBER');
        if (! $from) {
            throw new RuntimeException('SMS sender number is required. Set config.defaultFrom, TWILIO_FROM_NUMBER, or options.from.');
        }
        $params = ['To' => $to, 'From' => $from, 'Body' => $message];
        if (! empty($options['callbackUrl'])) {
            $params['StatusCallback'] = $options['callbackUrl'];
        }
        if (! empty($options['scheduledAt'])) {
            $at = $options['scheduledAt'];
            $date = $at instanceof DateTimeInterface ? DateTimeImmutable::createFromInterface($at) : new DateTimeImmutable($at);
            $params['ScheduleType'] = 'fixed';
            $params['SendAt'] = $date->setTimezone(new DateTimeZone('UTC'))->format('Y-m-d\TH:i:s\Z');
        }
        $data = $this->request($url.'.json', $id, $key, ['form_params' => $params]);

        return ['id' => $data['sid'], 'status' => $this->status($data['status']), 'to' => $data['to']];
    }

    /** @return array<string,string> */
    public function getStatus(string $messageId): array
    {
        [$url,$id,$key] = $this->credentials();
        $data = $this->request($url.'/'.rawurlencode($messageId).'.json', $id, $key);
        $result = ['id' => $data['sid'], 'status' => $this->status($data['status'])];
        if ($result['status'] === 'delivered' && ! empty($data['date_updated'])) {
            $result['deliveredAt'] = (new DateTimeImmutable($data['date_updated']))->setTimezone(new DateTimeZone('UTC'))->format('Y-m-d\TH:i:s.v\Z');
        }
        if (! empty($data['error_message'])) {
            $result['error'] = $data['error_message'];
        }

        return $result;
    }
}
