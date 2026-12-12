<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\HostedProvider;
use Molecule\Core\HostedServiceError;

final readonly class HostedSpeech extends HostedProvider
{
    protected const int TIMEOUT = 120000;

    private const LIMIT = 'Split the input: text into chunks of at most 4096 characters, audio into clips of at most 12 MB.';

    /** @param array<string,mixed> $params
     * @return array{audio:string,contentType:string} */
    public function synthesize(array $params): array
    {
        $body = ['input' => $params['input'], 'voice' => $params['voice'] ?? $this->config['defaultVoice'] ?? 'alloy', 'model' => $params['model'] ?? $this->config['defaultTTSModel'] ?? 'tts-1'];
        foreach (['responseFormat', 'speed'] as $key) {
            if (! empty($params[$key])) {
                $body[$key] = $params[$key];
            }
        }
        $data = $this->call('speech/synthesize', $body, 'speech', 'speech', self::LIMIT);
        $audio = base64_decode($data['audio'], true);
        if ($audio === false) {
            throw new HostedServiceError('Invalid audio data.', 502);
        }

        return ['audio' => $audio, 'contentType' => $data['contentType']];
    }

    /** @param array<string,mixed> $params
     * @return array<mixed> */
    public function transcribe(array $params): array
    {
        $n = strlen($params['audio']);
        if ($n > 12582912) {
            $this->oversized("The audio is $n bytes; the hosted service accepts at most 12582912. ".self::LIMIT);
        }
        $body = ['audio' => base64_encode($params['audio'])];
        foreach (['filename', 'model', 'language', 'prompt'] as $key) {
            if (! empty($params[$key])) {
                $body[$key] = $params[$key];
            }
        }

        return $this->call('speech/transcribe', $body, 'speech', 'speech', self::LIMIT);
    }
}
