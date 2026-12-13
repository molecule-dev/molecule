<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class NutritionDatabase extends Service
{
    protected function category(): string
    {
        return 'nutrition-database';
    }

    protected function missing(): string
    {
        return "Nutrition-database provider not configured. Bond one first using bond('nutrition-database', provider).";
    }

    public function searchFood(mixed $query, mixed $options = null): mixed
    {
        return $this->forward('searchFood', $query, $options);
    }

    public function getFoodByBarcode(mixed $barcode): mixed
    {
        return $this->forward('getFoodByBarcode', $barcode);
    }

    public function getFood(mixed $id): mixed
    {
        return $this->forward('getFood', $id);
    }
}
