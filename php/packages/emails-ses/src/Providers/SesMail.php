<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Aws\Exception\AwsException;
use Aws\Exception\CredentialsException;
use Aws\SesV2\SesV2Client;
use Illuminate\Http\Client\Factory;
use Symfony\Component\Mime\Address;
use Symfony\Component\Mime\Email;

final readonly class SesMail extends MailTransport
{
    public function __construct(Factory $http, private ?SesV2Client $client = null)
    {
        parent::__construct($http);
    }

    public function sendMail(array $message): array
    {
        $mail = new Email;
        $from = $this->address($message['from']);
        $mail->from(new Address($from['email'], $from['name'] ?? ''));
        $accepted = [];
        foreach ($this->recipients($message) as $kind => $addresses) {
            foreach ($addresses as $item) {
                $address = new Address($item['email'], $item['name'] ?? '');
                $accepted[] = $address->getAddress();
                match ($kind) {
                    'to' => $mail->addTo($address),'cc' => $mail->addCc($address),'bcc' => $mail->addBcc($address),default => throw new \InvalidArgumentException('Unknown recipient type')
                };
            }
        }
        $mail->subject($message['subject']);
        if (isset($message['text'])) {
            $mail->text($message['text']);
        }
        if (isset($message['html'])) {
            $mail->html($message['html']);
        }
        if (isset($message['replyTo'])) {
            $reply = $this->address($message['replyTo']);
            $mail->replyTo(new Address($reply['email'], $reply['name'] ?? ''));
        }
        foreach ($message['attachments'] ?? [] as $attachment) {
            if (! isset($attachment['content'])) {
                throw new \InvalidArgumentException('Email attachments require inline content.');
            }
            $mail->attach($this->bytes($attachment), $attachment['filename'] ?? null, $attachment['contentType'] ?? null);
        }
        try {
            $client = $this->client ?? new SesV2Client(array_filter(['version' => 'latest', 'region' => getenv('AWS_SES_REGION') ?: 'us-east-1', 'endpoint' => getenv('AWS_SES_ENDPOINT')]));
            $result = $client->sendEmail(['FromEmailAddress' => $from['email'], 'Destination' => ['ToAddresses' => $accepted], 'Content' => ['Raw' => ['Data' => $mail->toString()]]]);
        } catch (CredentialsException) {
            throw new SesConfigurationError;
        } catch (\Throwable $e) {
            $status = $e instanceof AwsException ? $e->getStatusCode() : null;
            throw new \RuntimeException($status !== null && $status >= 300 && $status < 600 ? "AWS SES email request returned HTTP $status." : 'AWS SES email request failed.');
        }
        $response = $result['MessageId'] ?? null;
        if (! is_string($response) || $response === '') {
            throw new \RuntimeException('AWS SES email response did not contain a message ID.');
        }

        return ['accepted' => $accepted, 'rejected' => [], 'messageId' => '<'.$response.'@email.amazonses.com>', 'response' => $response];
    }
}
