<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\HostedRecognition;
use Molecule\Core\HostedServiceError;

final readonly class HostedOcr extends HostedRecognition
{
    private const HINTS = [
        401 => 'Check MOLECULE_API_KEY: it must be a molecule project API key with the "broker" or "broker:ocr" scope, and not revoked.',
        402 => "The molecule project's owner has used the included allowance. Enable usage billing on molecule.dev, or bond another OCR provider.",
        413 => 'Images are limited to 8 MB per recognition.',
        429 => 'Too many requests for this project right now. Slow down and retry.',
        503 => 'molecule.dev has paused this service briefly. Retry after the Retry-After delay.', ];

    /** @param array{data:string,mimeType:string} $input
     * @param array{language?:string}|null $options
     * @return array<string,mixed> */
    public function recognize(array $input, ?array $options = null): array
    {
        $length = strlen($input['data']);
        if ($length > 8388608) {
            $this->oversized("The image is $length bytes. ".self::HINTS[413]);
        }
        $body = ['image' => base64_encode($input['data']), 'mimeType' => $input['mimeType']];
        if (! empty($options['language'])) {
            $body['language'] = $options['language'];
        }
        $data = $this->recognizeDocument('ocr/recognize', $body, self::HINTS);
        if (! is_string($data['text'] ?? null) || ! is_array($data['pages'] ?? null) || ! array_is_list($data['pages'])) {
            throw new HostedServiceError('The service returned an invalid OCR result.', 502, 'hostedServices.error.invalidResponse');
        }

        return $data;
    }
}
