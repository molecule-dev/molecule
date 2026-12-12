<?php

declare(strict_types=1);

namespace Molecule\Providers;

use InvalidArgumentException;

final readonly class SendGrid extends MailTransport
{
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
                'content_id' => $attachment['cid'] ?? null,
            ], static fn ($value) => $value !== null);
        }
        if (env('SENDGRID_TEST_MODE') === true) {
            $payload['mail_settings'] = ['sandbox_mode' => ['enable' => true]];
        }
        $response = $this->http->withoutRedirecting()->timeout(10)->withToken($key)->post('https://api.sendgrid.com/v3/mail/send', $payload)->throw();
        $result = ['accepted' => array_column($recipients['to'], 'email'), 'rejected' => [], 'response' => (string) $response->status()];
        if ($id = $response->header('x-message-id')) {
            $result['messageId'] = $id;
        }

        return $result;
    }
}
