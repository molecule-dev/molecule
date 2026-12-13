<?php

declare(strict_types=1);

namespace Molecule\Core;

interface UploadStorage
{
    /** @param resource $stream
     * @param array{mimeType:string,filename?:string,encoding:string,allowActiveTypes?:bool} $info
     * @return array{id:string,fieldname:string,filename:string,encoding:string,mimetype:string,size:int,uploaded:bool} */
    public function upload(string $fieldname, $stream, array $info): array;

    /** @param array{id:string} $file */
    public function abortUpload(array $file): void;

    public function deleteFile(string $id): void;

    /** @return resource|null */
    public function getFile(string $id);

    public function ping(): void;
}
