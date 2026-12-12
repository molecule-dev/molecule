<?php

declare(strict_types=1);

namespace Molecule\Server;

use Molecule\Bonds;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\HttpFoundation\Response;

final class NestExceptionFilter
{
    public function catch(mixed $exception, Request $request, NestResourceResponse $response, ?Bonds $bonds = null): Response
    {
        $isHead = strtoupper($request->getMethod()) === 'HEAD';
        if ($exception instanceof NestHttpException) {
            $status = $exception->getStatus();
            $payload = $exception->getResponse();
            $tagged = NestResourceRouter::classifyTaggedError($payload);
            if ($tagged !== null) {
                NestResourceRouter::sendSanitizedError($tagged, $request, $response, $bonds);

                return $response->toResponse($isHead);
            }
            if ($status >= 400 && $status < 500) {
                $response->removeHeader('authorization');
                $response->removeHeader('set-cookie');
                $response->clearCookies();
                $body = is_string($payload)
                    ? ['error' => $payload]
                    : (is_array($payload) || is_object($payload) ? $payload : ['error' => $exception->getMessage()]);
                $response->status($status)->json($body);

                return $response->toResponse($isHead);
            }
        }

        NestResourceRouter::sendSanitizedError($exception, $request, $response, $bonds);

        return $response->toResponse($isHead);
    }
}
