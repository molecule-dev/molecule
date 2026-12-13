<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\HostedRecognition;
use Molecule\Core\HostedServiceError;

final readonly class HostedDocumentText extends HostedRecognition
{
    private const HINTS = [
        401 => 'Check MOLECULE_API_KEY: it must be a molecule project API key with the "broker" or "broker:pdf" scope, and not revoked.',
        402 => "The molecule project's owner has used the included allowance. Enable usage billing on molecule.dev, or extract text in-process with @molecule/api-document-text-pdfjs.",
        413 => 'The document is limited to 8 MB and the returned text to 500,000 characters.',
        429 => 'Too many requests for this project right now. Slow down and retry.',
        503 => 'molecule.dev has paused this service briefly. Retry after the Retry-After delay.', ];

    /** @param array<string,mixed> $input
     * @param array<string,mixed>|null $options
     * @return array<string,mixed> */
    public function extract(array $input, ?array $options = null): array
    {
        if (! is_string($input['data'] ?? null) || $input['data'] === '') {
            $this->invalid('"data" must be non-empty PDF bytes.');
        }
        $length = strlen($input['data']);
        if ($length > 8388608) {
            $this->oversized("The document is $length bytes; the limit is 8388608.");
        }
        $body = ['pdf' => base64_encode($input['data'])];
        $out = [];
        if (array_key_exists('password', $input)) {
            $pass = $input['password'];
            if (! is_string($pass) || $pass === '') {
                $this->invalid('"password" must be non-empty text when given.');
            }
            if (($n = $this->length($pass)) > 256) {
                $this->invalid('"password" is '.$n.' characters; the limit is 256.');
            }
            $out['password'] = $pass;
        }
        $options ??= [];
        if (array_key_exists('maxPages', $options)) {
            $n = $options['maxPages'];
            if (! is_int($n) || $n < 1 || $n > 500) {
                $this->invalid('"options.maxPages" must be an integer from 1 to 500.');
            }
            $out['maxPages'] = $n;
        }
        if (array_key_exists('includePages', $options)) {
            if (! is_bool($options['includePages'])) {
                $this->invalid('"options.includePages" must be a boolean.');
            }
            $out['includePages'] = $options['includePages'];
        }
        if ($out) {
            $body['options'] = $out;
        }
        $data = $this->recognizeDocument('pdf/to-text', $body, self::HINTS);
        if (! is_string($data['text'] ?? null) || ! is_int($data['pageCount'] ?? null)) {
            throw new HostedServiceError('The service returned no extracted text.', 502, 'hostedServices.error.upstreamFailed');
        }

        return $data;
    }
}
