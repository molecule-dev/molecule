<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\HostedProvider;
use Molecule\Core\HostedServiceError;

final readonly class HostedClassifier extends HostedProvider
{
    protected const int TIMEOUT = 30000;

    private const HINTS = [
        401 => 'Check MOLECULE_API_KEY: it must be a molecule project API key with the "broker" or "broker:moderation" scope, and not revoked.',
        402 => "The molecule project's owner has used the included allowance. Enable usage billing on molecule.dev, or bond another classifier.",
        413 => 'Text is limited to 100,000 characters and images to 4 MB per check.',
        429 => 'Too many requests for this project right now. Slow down and retry.',
        503 => 'molecule.dev has paused this service briefly. Retry after the Retry-After delay.', ];

    private const KEYS = [
        'hostedServices.error.invalidInput',
        'hostedServices.error.inputTooLarge',
        'hostedServices.error.tokenInvalid',
        'hostedServices.error.invalidResponse',
        'broker.error.budgetExceeded',
        'broker.error.rateLimited',
        'broker.error.disabled',
        'broker.error.scopeInsufficient',
    ];

    /** @param array<mixed>|null $options
     * @return array<string,mixed> */
    public function check(string $content, ?array $options = null): array
    {
        return $this->moderate('check', compact('content'), $options ?? []);
    }

    /** @param array<mixed>|null $options
     * @return array<string,mixed> */
    public function checkImage(string $image, ?array $options = null): array
    {
        $n = strlen($image);
        if ($n > 4194304) {
            $this->oversized("The image is $n bytes. ".self::HINTS[413]);
        }

        return $this->moderate('check-image', ['image' => base64_encode($image), 'mimeType' => $options['mimeType'] ?? 'image/jpeg'], $options ?? []);
    }

    /** @param array<mixed> $body
     * @param array<mixed> $options
     * @return array<string,mixed> */
    private function moderate(string $action, array $body, array $options): array
    {
        if (! empty($options['categories'])) {
            $body['categories'] = $options['categories'];
        }
        if (isset($options['threshold'])) {
            $body['threshold'] = $options['threshold'];
        }
        try {
            $response = $this->service->request('moderation/'.$action, $body);
        } catch (HostedServiceError $error) {
            if ($error->status === 401) {
                throw $error;
            }throw new HostedServiceError('The hosted moderation request failed.', 502);
        }
        $text = (string) $response->getBody();
        $data = json_decode($text);
        $status = $response->getStatusCode();
        if ($status < 200 || $status >= 300) {
            $code = $data->errorKey ?? $data->code ?? null;
            $raw = trim($response->getHeaderLine('Retry-After'));
            $retry = null;
            if (is_numeric($raw) && is_finite((float) $raw) && (float) $raw >= 0) {
                $retry = (int) ceil((float) $raw);
            } elseif ($raw !== '' && ! is_numeric($raw) && ($date = strtotime($raw)) !== false) {
                $retry = max(0, $date - time());
            }
            throw new HostedServiceError(self::HINTS[$status] ?? "The hosted moderation service returned HTTP $status.", $status, in_array($code, self::KEYS, true) ? $code : null, $retry);
        }
        if (! is_object($data)) {
            throw new HostedServiceError('The hosted moderation response must be an object.', 502);
        }
        if (! is_bool($data->flagged ?? null) || ! is_array($data->categories ?? null)) {
            throw new HostedServiceError('The service returned an invalid moderation result.', 502, 'hostedServices.error.invalidResponse');
        }

        return json_decode($text, true, flags: JSON_THROW_ON_ERROR);
    }
}
