<?php

declare(strict_types=1);

namespace Molecule\Bonds;

use Closure;
use Illuminate\Http\Request;
use Molecule\Bonds;
use Molecule\Core\Analytics;
use Molecule\Core\DataStore;
use Molecule\Middleware\InvalidFields;
use Molecule\Middleware\Validation;
use Molecule\Server\ExpressResponse;
use RuntimeException;
use Throwable;

final class ExpressHandlers
{
    public static function getUserId(ExpressResponse $res): ?string
    {
        $session = $res->locals['session'] ?? null;
        if (is_array($session) && isset($session['userId']) && is_string($session['userId']) && $session['userId'] !== '') {
            return $session['userId'];
        }
        if (is_object($session) && property_exists($session, 'userId') && is_string($session->userId) && $session->userId !== '') {
            return $session->userId;
        }

        return null;
    }

    public static function requireUser(ExpressResponse $res, ?Bonds $bonds = null): ?string
    {
        $id = self::getUserId($res);
        if ($id === null) {
            $res->status(401)->json([
                'error' => self::translate($bonds, 'auth.unauthorized', 'Unauthorized'),
            ]);

            return null;
        }

        return $id;
    }

    public static function getParamId(Request $req, string $name = 'id'): ?string
    {
        $params = $req->attributes->get('params', []);
        if (! is_array($params) || ! array_key_exists($name, $params)) {
            return null;
        }
        $value = $params[$name];
        if (is_array($value)) {
            return isset($value[0]) ? (string) $value[0] : null;
        }

        return is_scalar($value) ? (string) $value : null;
    }

    /** @return array{ok:true,row:array<string,mixed>}|array{ok:false,status:404} */
    public static function requireOwnership(DataStore $store, string $table, string $id, string $userId): array
    {
        $row = $store->findById($table, $id);
        if ($row === null) {
            return ['ok' => false, 'status' => 404];
        }
        if ((string) ($row['owner_id'] ?? '') !== $userId) {
            return ['ok' => false, 'status' => 404];
        }

        return ['ok' => true, 'row' => $row];
    }

    /** @return array{ok:true,row:array<string,mixed>}|array{ok:false,status:404} */
    public static function requireUserOwnership(DataStore $store, string $table, string $id, string $userId): array
    {
        $row = $store->findById($table, $id);
        if ($row === null) {
            return ['ok' => false, 'status' => 404];
        }
        if ((string) ($row['user_id'] ?? '') !== $userId) {
            return ['ok' => false, 'status' => 404];
        }

        return ['ok' => true, 'row' => $row];
    }

    public static function requireAuth(?Bonds $bonds = null): Closure
    {
        return static function (Request $req, ExpressResponse $res, callable $next) use ($bonds): mixed {
            if (self::getUserId($res) === null) {
                $res->status(401)->json([
                    'error' => self::translate($bonds, 'auth.unauthorized', 'Unauthorized'),
                ]);

                return null;
            }

            return $next();
        };
    }

    public static function validationError(ExpressResponse $res, mixed $issues, ?Bonds $bonds = null): void
    {
        $res->status(400)->json([
            'error' => self::translate($bonds, 'validation.failed', 'Validation failed'),
            'issues' => $issues,
        ]);
    }

    public static function internalError(ExpressResponse $res, mixed $error = null, ?Bonds $bonds = null): void
    {
        $cause = $error ?? new RuntimeException('internalError() called without an underlying cause');
        if ($bonds !== null) {
            $bonds->getLogger()->error($cause instanceof Throwable ? $cause->getMessage() : (string) $cause);
        }
        $res->status(500)->json([
            'error' => self::translate($bonds, 'errors.internalServer', 'Internal server error'),
        ]);
    }

    public static function trackAuthEvent(string $eventName, Bonds $bonds): Closure
    {
        return static function (Request $req, ExpressResponse $res, callable $next) use ($eventName, $bonds): mixed {
            $res->once('finish', static function () use ($eventName, $bonds, $req, $res): void {
                $id = self::getParamId($req, 'id');
                $method = $req->getMethod();
                $status = $res->statusCode;
                if ($status >= 200 && $status < 400) {
                    $analytics = new Analytics($bonds);
                    if ($analytics->hasProvider()) {
                        $analytics->track([
                            'name' => $eventName,
                            'properties' => ['method' => $method, 'userId' => $id],
                        ]);
                    }
                    $idLabel = $id ?? '-';
                    $bonds->getLogger()->info("[auth] {$eventName} method={$method} userId={$idLabel} status={$status}");
                } elseif ($status >= 400 && $status < 500) {
                    $idLabel = $id ?? '-';
                    $bonds->getLogger()->warn("[auth] {$eventName} failed method={$method} userId={$idLabel} status={$status}");
                }
            });

            return $next();
        };
    }

    /**
     * @param  array<string,mixed>  $input
     * @return array{id:string}
     */
    public static function idParamSchema(array $input): array
    {
        $id = $input['id'] ?? null;
        if (! is_string($id)) {
            $type = ! array_key_exists('id', $input) ? 'undefined' : get_debug_type($id);
            throw new InvalidFields([['field' => 'id', 'message' => "Invalid input: expected string, received {$type}", 'code' => 'invalid_type']]);
        }
        if ($id === '') {
            throw new InvalidFields([['field' => 'id', 'message' => 'Too small: expected string to have >=1 characters', 'code' => 'too_small']]);
        }

        return ['id' => $id];
    }

    /**
     * @param  array<string,mixed>  $input
     * @return array<string,mixed>
     */
    public static function uuidParamSchema(array $input): array
    {
        return Validation::idParamSchema($input);
    }

    private static function translate(?Bonds $bonds, string $key, string $default): string
    {
        $i18n = $bonds?->get('i18n');
        if (is_object($i18n) && method_exists($i18n, 't')) {
            return (string) $i18n->t($key, [], ['defaultValue' => $default]);
        }

        return $default;
    }
}
