<?php

declare(strict_types=1);

namespace Molecule\Core;

abstract readonly class HostedRecognition extends HostedProvider
{
    protected const int TIMEOUT = 60000;

    private const KEYS = ['hostedServices.error.invalidInput', 'hostedServices.error.inputTooLarge', 'hostedServices.error.tokenInvalid', 'hostedServices.error.invalidResponse', 'broker.error.capacityPaused', 'broker.error.budgetExceeded', 'broker.error.rateLimited', 'broker.error.disabled', 'broker.error.scopeInsufficient'];

    /** @param array<string,mixed> $body
     * @param array<int,string> $hints
     * @return array<string,mixed> */
    protected function recognizeDocument(string $path, array $body, array $hints): array
    {
        $kind = explode('/', $path)[0];
        $failed = "The hosted $kind service returned HTTP 502.";
        try {
            $response = $this->service->request($path, $body, "Set MOLECULE_API_KEY to use hosted $kind.");
        } catch (HostedServiceError $e) {
            if ($e->status === 401) {
                throw $e;
            }throw new HostedServiceError($failed, 502);
        }
        $status = $response->getStatusCode();
        $ok = $status >= 200 && $status < 300;
        $limit = $ok ? 8388608 : 8192;
        $stream = $response->getBody();
        $text = '';
        try {
            while (! $stream->eof() && strlen($text) <= $limit) {
                $chunk = $stream->read(min(65536, $limit + 1 - strlen($text)));
                if ($chunk === '') {
                    break;
                }
                $text .= $chunk;
            }
            $data = strlen($text) > $limit ? null : json_decode($text, false, flags: JSON_THROW_ON_ERROR);
            if ($ok && strlen($text) > $limit) {
                throw new HostedServiceError($failed, 502);
            }
        } catch (\JsonException|\RuntimeException) {
            if ($ok) {
                throw new HostedServiceError($failed, 502);
            }
            $data = null;
        } finally {
            $stream->close();
        }
        if (! $ok) {
            $key = null;
            foreach ([$data->errorKey ?? null, $data->code ?? null] as $candidate) {
                if (in_array($candidate, self::KEYS, true)) {
                    $key = $candidate;
                    break;
                }
            }
            $raw = trim($response->getHeaderLine('Retry-After'));
            $retry = null;
            if ($raw !== '') {
                $seconds = is_numeric($raw) ? (float) $raw : ((strtotime($raw) ?: 0) - time());
                if (is_finite($seconds) && $seconds >= 0) {
                    $retry = (int) ceil($seconds);
                }
            }
            throw new HostedServiceError($hints[$status] ?? "The hosted $kind service returned HTTP $status.", $status, $key, $retry);
        }
        if (! is_object($data)) {
            throw new HostedServiceError("The hosted $kind response must be an object.", 502, 'hostedServices.error.upstreamFailed');
        }

        return json_decode($text, true, flags: JSON_THROW_ON_ERROR);
    }
}
