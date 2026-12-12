<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Illuminate\Http\Client\Factory;
use InvalidArgumentException;

final readonly class SendGrid extends MailTransport
{
    public function __construct(Factory $http, #[\SensitiveParameter] ?string $apiKey = null, private ?bool $testMode = null, private ?string $baseUrl = null)
    {
        parent::__construct($http, $apiKey);
    }

    public function sendMail(array $message): array
    {
        $key = $this->key('SENDGRID_API_KEY');
        $recipients = $this->recipients($message);
        $payload = ['personalizations' => [$recipients], 'from' => $this->address($message['from']), 'subject' => $message['subject']];
        foreach (['text' => 'text/plain', 'html' => 'text/html'] as $field => $mime) {
            if (isset($message[$field]) && $message[$field] !== '') {
                $payload['content'][] = ['type' => $mime, 'value' => $message[$field]];
            }
        }
        if (! isset($payload['content'])) {
            throw new InvalidArgumentException('SendGrid messages require text or HTML content');
        }
        if (isset($message['replyTo'])) {
            $payload['reply_to'] = $this->address($message['replyTo']);
        }
        foreach ($message['attachments'] ?? [] as $attachment) {
            $payload['attachments'][] = array_filter([
                'filename' => $attachment['filename'],
                'content' => base64_encode($this->bytes($attachment)),
                'type' => $attachment['contentType'] ?? null,
                'disposition' => isset($attachment['cid']) ? 'inline' : 'attachment',
                'contentId' => $attachment['cid'] ?? null,
            ], static fn ($value) => $value !== null);
        }
        if ($this->testMode ?? (env('SENDGRID_TEST_MODE') === true)) {
            $payload['mail_settings'] = ['sandbox_mode' => ['enable' => true]];
        }
        $base = rtrim($this->baseUrl ?? env('SENDGRID_BASE_URL', 'https://api.sendgrid.com'), '/');
        $this->validateEndpoint($base, 'SENDGRID_BASE_URL');
        $response = $this->http->withoutRedirecting()->timeout(10)->withToken($key)->post($base.'/v3/mail/send', $payload)->throw();
        $result = ['accepted' => array_column($recipients['to'], 'email'), 'rejected' => [], 'response' => (string) $response->status()];
        if ($id = $response->header('x-message-id')) {
            $result['messageId'] = $id;
        }

        return $result;
    }
}
