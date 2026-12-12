<?php

declare(strict_types=1);

namespace Molecule\AITools;

interface ExecutionBackend
{
    public function projectRoot(): string;

    public function readFile(string $path): string;

    public function writeFile(string $path, string $content): void;

    public function deleteFile(string $path): void;

    /** @return list<array{name:string,type:'file'|'directory'}> */
    public function readDir(string $path): array;

    /**
     * @param  array{cwd?:string,timeout?:int,budgetMs?:int}  $opts
     * @return array{stdout:string,stderr:string,exitCode:int}
     */
    public function run(string $command, array $opts = []): array;
}
