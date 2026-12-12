<?php

declare(strict_types=1);

namespace Molecule\Core;

use Psr\Http\Message\ResponseInterface;

trait EmbeddingResponse
{
    protected static function tokens(mixed $n): int
    {
        return is_int($n) && $n >= 0 ? $n : 0;
    }

    protected static function retryAfter(string $header): ?int
    {
        if (trim($header) === '') {
            return null;
        }
        if (is_numeric($header)) {
            return (float) $header >= 0 ? (int) ceil((float) $header) : null;
        }
        $date = strtotime($header);

        return $date === false ? null : max(0, $date - time());
    }

    protected static function valid(mixed $vector): bool
    {
        return is_array($vector) && $vector !== [] && array_is_list($vector) && array_all($vector, static fn ($v) => (is_float($v) || is_int($v)) && is_finite($v));
    }

    protected function read(ResponseInterface $response, int $limit): mixed
    {
        $body = $response->getBody();
        $bytes = '';
        try {
            while (true) {
                $chunk = $body->read(65536);
                if ($chunk === '') {
                    if ($body->eof()) {
                        break;
                    }
                    throw new EmbeddingError('Vendor returned invalid JSON.');
                }
                $bytes .= $chunk;
                if (strlen($bytes) > $limit) {
                    throw new EmbeddingError('Vendor JSON response exceeded the size limit.');
                }
            }

            return json_decode($bytes, false, flags: JSON_THROW_ON_ERROR);
        } catch (EmbeddingError $e) {
            throw $e;
        } catch (\JsonException|\RuntimeException) {
            throw new EmbeddingError('Vendor returned invalid JSON.');
        } finally {
            $body->close();
        }
    }
}
