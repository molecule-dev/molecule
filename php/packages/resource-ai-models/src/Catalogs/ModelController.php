<?php

declare(strict_types=1);

namespace Molecule\Catalogs;

use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Molecule\Bonds;

final readonly class ModelController
{
    public function __construct(private Models $models, private Bonds $bonds) {}

    public function __invoke(Request $request): JsonResponse
    {
        if (! $request->attributes->get('userId')) {
            $key = 'resource.error.unauthorized';
            $locales = $this->bonds->get('locales', 'resource') ?? new Locales('@molecule/api-locales-resource');

            return new JsonResponse([
                'error' => $locales->t($key, $request->getLocale()),
                'errorKey' => $key,
            ], 401);
        }

        return new JsonResponse(['models' => $this->models->discovery(array_keys($this->bonds->getAll('ai')))]);
    }
}
