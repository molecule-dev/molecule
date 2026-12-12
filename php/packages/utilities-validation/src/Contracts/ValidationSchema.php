<?php

declare(strict_types=1);

namespace Molecule\Contracts;

interface ValidationSchema
{
    /** @return array{success:true,data:mixed}|array{success:false,error:array{issues:list<array{path:list<int|string>,message:string}>}} */
    public function safeParse(mixed $data): array;

    public function parse(mixed $data): mixed;
}
