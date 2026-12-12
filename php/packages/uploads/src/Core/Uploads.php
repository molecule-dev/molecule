<?php

declare(strict_types=1);

namespace Molecule\Core;

use Illuminate\Http\Request;
use Illuminate\Support\Arr;
use Symfony\Component\HttpFoundation\File\UploadedFile;
use Symfony\Component\HttpFoundation\JsonResponse;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\HttpFoundation\StreamedResponse;
use Throwable;

final readonly class Uploads extends Service
{
    protected function category(): string
    {
        return 'uploads';
    }

    protected function missing(): string
    {
        return 'Upload provider not configured. Call setProvider() first.';
    }

    public function storage(): UploadStorage
    {
        $p = $this->getProvider();

        return $p instanceof UploadStorage ? $p : throw new \LogicException('Invalid upload provider.');
    }

    public const BLOCKED_UPLOAD_TYPES = ['text/html', 'application/xhtml+xml', 'application/javascript', 'text/javascript', 'application/x-javascript', 'image/svg+xml', 'text/xml', 'application/xml'];

    public const INLINE_UPLOAD_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'text/plain'];

    public static function baseUploadType(string $type): string
    {
        return strtolower(trim(explode(';', $type, 2)[0]));
    }

    public static function isBlockedUploadType(string $type): bool
    {
        $type = self::baseUploadType($type);
        $subtype = explode('/', $type, 2)[1] ?? $type;

        return in_array($type, self::BLOCKED_UPLOAD_TYPES, true) || str_ends_with($subtype, '+xml') || preg_match('/javascript|ecmascript|jscript|livescript/', $subtype) === 1;
    }

    public static function checkType(string $type, bool $allowActiveTypes = false): void
    {
        $type = self::baseUploadType($type);
        if (! $allowActiveTypes && self::isBlockedUploadType($type)) {
            throw new UploadRefusedError('uploads.error.fileTypeBlocked', "Files of type $type cannot be uploaded.", 415, ['type' => $type]);
        }
    }

    public static function isInlineUploadType(string $type): bool
    {
        $type = self::baseUploadType($type);

        return in_array($type, self::INLINE_UPLOAD_TYPES, true) || preg_match('~^(audio|video)/[\w.+-]+$~D', $type) === 1;
    }

    public static function truncate(string $text, int $limit): string
    {
        $encoded = mb_convert_encoding($text, 'UTF-16LE', 'UTF-8');
        $bytes = substr($encoded, 0, $limit * 2);
        if ($bytes !== '' && (ord($bytes[-1]) & 0xFC) === 0xD8) {
            $bytes = substr($bytes, 0, -2)."\xfd\xff";
        }

        return mb_convert_encoding($bytes, 'UTF-8', 'UTF-16LE');
    }

    /** @param resource $stream
     * @param array{inline?:bool,type?:string,filename?:string,size?:int} $options */
    public static function sendUpload($stream, array $options = []): StreamedResponse
    {
        $type = self::baseUploadType($options['type'] ?? '');
        $inline = ($options['inline'] ?? false) && self::isInlineUploadType($type);
        $disposition = $inline ? 'inline' : 'attachment';
        $name = self::truncate($options['filename'] ?? '', 200);
        if ($name !== '') {
            $ascii = preg_replace_callback('/[^\x20-\x7e]|["\\\\%]/u', static fn ($m) => strlen($m[0]) === 4 ? '__' : '_', $name);
            $encoded = strtr(rawurlencode($name), ['%21' => '!', '%2A' => '*', '%27' => "'", '%28' => '(', '%29' => ')']);
            $disposition .= '; filename="'.$ascii.'"; filename*=UTF-8'."''".$encoded;
        }
        $headers = ['Content-Type' => $inline ? $type : 'application/octet-stream', 'Content-Disposition' => $disposition, 'X-Content-Type-Options' => 'nosniff', 'Content-Security-Policy' => "sandbox; default-src 'none'"];
        if (isset($options['size'])) {
            $headers['Content-Length'] = (string) $options['size'];
        }

        return new StreamedResponse(static function () use ($stream): void {
            try {
                fpassthru($stream);
            } finally {
                fclose($stream);
            }
        }, 200, $headers);
    }

    /** @return list<array{id:string,fieldname:string}> */
    public static function getUploads(Request $request, ?string $field = null): array
    {
        $files = $request->attributes->get('molecule.uploads', []);

        return $field === null ? $files : array_values(array_filter($files, fn ($f) => $f['fieldname'] === $field));
    }

    public function discardUploads(Request $request): void
    {
        $remaining = [];
        foreach (self::getUploads($request) as $file) {
            try {
                $this->storage()->deleteFile($file['id']);
            } catch (Throwable) {
                $remaining[] = $file;
            }
        }
        $request->attributes->set('molecule.uploads', $remaining);
    }

    /** @param array{field:string,types?:list<string>,allowActiveTypes?:bool,maxFileBytes?:int,maxFields?:int,maxFieldBytes?:int,required?:bool,maxFiles?:int} $options */
    public function receiveUploads(array $options): \Closure
    {
        $active = $options['allowActiveTypes'] ?? false;
        $types = $options['types'] ?? [];
        foreach ($types as $type) {
            if (! $active && self::isBlockedUploadType($type)) {
                throw new \InvalidArgumentException("receiveUploads() lists $type, a type a browser runs. Pass allowActiveTypes: true to store it, and serve those files with sendUpload().");
            }
        }

        return function (Request $request, \Closure $next) use ($options, $types, $active) {
            $field = $options['field'];
            $max = $options['maxFiles'] ?? 1;
            $bytes = $options['maxFileBytes'] ?? 10485760;
            $limit = $bytes >= 1048576 ? round($bytes / 1048576, 1).' MB' : ($bytes >= 1024 ? round($bytes / 1024, 1).' KB' : $bytes.' B');
            $count = 0;
            try {
                if (self::baseUploadType((string) $request->headers->get('Content-Type')) !== 'multipart/form-data') {
                    throw new UploadRefusedError('middleware.error.notMultipart', 'Send the file as multipart/form-data in the "'.$field.'" field.');
                }
                $fields = Arr::dot($request->request->all());
                if (count($fields) > ($options['maxFields'] ?? 20) || array_any($fields, fn ($v) => strlen((string) $v) > ($options['maxFieldBytes'] ?? 65536))) {
                    throw new UploadRefusedError('middleware.error.payloadTooLarge', 'The request is too large.', 413);
                }
                foreach ($request->files->all() as $key => $part) {
                    foreach (is_array($part) ? $part : [$part] as $input) {
                        if (++$count > $max) {
                            throw new UploadRefusedError('middleware.error.tooManyFiles', "Too many files. The limit is $max.", 413);
                        }
                        if ($key !== $field) {
                            throw new UploadRefusedError('middleware.error.unexpectedFile', 'Send the file in the "'.$field.'" field, not "'.$key.'".', 400);
                        }
                        if (! $input instanceof UploadedFile) {
                            throw new UploadRefusedError('middleware.error.badRequest', 'Bad request.', 400);
                        }
                        if (in_array($input->getError(), [UPLOAD_ERR_INI_SIZE, UPLOAD_ERR_FORM_SIZE], true) || ($input->isValid() && $input->getSize() > $bytes)) {
                            throw new UploadRefusedError('middleware.error.fileTooLarge', "The file is larger than $limit.", 413);
                        }
                        if (! $input->isValid()) {
                            throw new UploadRefusedError('middleware.error.badRequest', 'Bad request.', 400);
                        }
                        $mime = self::baseUploadType($input->getClientMimeType());
                        if ($types && ! array_any($types, static function ($t) use ($mime) {
                            $t = strtolower(trim($t));

                            return str_ends_with($t, '/*') ? str_starts_with($mime, substr($t, 0, -1)) : $t === $mime;
                        })) {
                            throw new UploadRefusedError('middleware.error.fileTypeNotAllowed', 'This file type is not allowed. Allowed types: '.implode(', ', $types).'.');
                        }
                        self::checkType($mime, $active);
                        $stream = fopen($input->getPathname(), 'rb');
                        if (! $stream) {
                            throw new \RuntimeException('Cannot open upload.');
                        }
                        try {
                            $file = $this->storage()->upload($field, $stream, ['filename' => $input->getClientOriginalName(), 'mimeType' => $mime, 'encoding' => '7bit', 'allowActiveTypes' => $active]);
                            $request->attributes->set('molecule.uploads', [...self::getUploads($request), $file]);
                        } finally {
                            fclose($stream);
                        }
                    }
                }
                if (! $count && ($options['required'] ?? true)) {
                    throw new UploadRefusedError('middleware.error.fileMissing', 'Send a file in the "'.$field.'" field.', 400);
                }
                $response = $next($request);
                if ($response instanceof Response && $response->getStatusCode() >= 400) {
                    $this->discardUploads($request);
                }

                return $response;
            } catch (Throwable $e) {
                $this->discardUploads($request);
                if ($e instanceof UploadRefusedError) {
                    return new JsonResponse(['error' => $e->getMessage(), 'errorKey' => $e->errorKey], $e->status);
                }
                throw $e;
            }
        };
    }
}
