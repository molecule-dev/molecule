<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class DrugDatabase extends Service
{
    protected function category(): string
    {
        return 'drug-database';
    }

    protected function missing(): string
    {
        return "Drug-database provider not configured. Bond one first using bond('drug-database', provider).";
    }

    public function searchDrug(mixed $query): mixed
    {
        return $this->forward('searchDrug', $query);
    }

    public function getDrug(mixed $id): mixed
    {
        return $this->forward('getDrug', $id);
    }

    public function checkInteractions(mixed $drugIds): mixed
    {
        return $this->forward('checkInteractions', $drugIds);
    }

    public function getNDCs(mixed $drugId): mixed
    {
        return $this->forward('getNDCs', $drugId);
    }
}
