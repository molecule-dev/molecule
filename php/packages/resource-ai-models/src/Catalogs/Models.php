<?php

declare(strict_types=1);

namespace Molecule\Catalogs;

use DateTimeImmutable;
use RuntimeException;

/**
 * The complete catalog remains addressable for historical billing.
 * Only enabled, current generations may be selected for new requests.
 *
 * @phpstan-type Model array<string,mixed>
 */
final readonly class Models
{
    /** @var array<string, Model> */
    private array $index;

    public function __construct()
    {
        $json = file_get_contents(__DIR__.'/../../data/ai-models.json');
        if ($json === false) {
            throw new RuntimeException('Cannot read AI model catalog');
        }
        $this->index = array_column(json_decode($json, true, flags: JSON_THROW_ON_ERROR), null, 'id');
    }

    /** @return list<Model> */
    public function all(): array
    {
        return array_values($this->index);
    }

    /** @return Model|null */
    public function getModel(string $id): ?array
    {
        return $this->index[$id] ?? null;
    }

    /** @return list<Model> */
    public function getModelsByProvider(string $provider): array
    {
        return array_values(array_filter($this->index, static fn (array $model): bool => $model['provider'] === $provider));
    }

    /** @param Model $model */
    public static function isSelectableModel(array $model): bool
    {
        return empty($model['disabled']) && empty($model['supersededBy']);
    }

    public function resolveSelectableModelId(string $id): ?string
    {
        $seen = [];
        while (isset($this->index[$id]) && ! isset($seen[$id])) {
            $model = $this->index[$id];
            if (self::isSelectableModel($model)) {
                return $id;
            }
            if (empty($model['supersededBy'])) {
                return null;
            }
            $seen[$id] = true;
            $id = $model['supersededBy'];
        }

        return null;
    }

    /**
     * @param  list<string>  $providers
     * @return list<Model>
     */
    public function getAvailableModels(array $providers): array
    {
        return array_values(array_filter($this->index, static fn (array $model): bool => in_array($model['provider'], $providers, true) && self::isSelectableModel($model)));
    }

    /**
     * @param  list<string>  $providers
     * @return list<Model>
     */
    public function discovery(array $providers, DateTimeImmutable $at = new DateTimeImmutable): array
    {
        return array_map(static fn (array $model): array => ModelPricing::withEffectivePricing($model, $at), $this->getAvailableModels($providers));
    }
}
