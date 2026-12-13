<?php

declare(strict_types=1);

namespace Molecule;

use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Str;
use Molecule\Middleware\InvalidFields;
use Molecule\Middleware\ObjectSchema;
use Symfony\Component\HttpFoundation\Response;

final readonly class Addresses
{
    private const array FLAGS = ['isDefaultShipping', 'isDefaultBilling'];

    public function __construct(private Session $session) {}

    public function handle(Request $request, ?string $id = null): Response
    {
        return $this->session->handle($request, fn (Request $r) => $this->execute($r, $r->attributes->get('userId'), $id));
    }

    private function format(\stdClass $row): \stdClass
    {
        foreach (self::FLAGS as $flag) {
            $row->$flag = (bool) $row->$flag;
        }

        return $row;
    }

    private function execute(Request $request, string $userId, ?string $id): Response
    {
        $owned = DB::table('addresses')->where('userId', $userId);
        $read = in_array($request->method(), ['GET', 'HEAD'], true);
        if ($read && $id === null) {
            return response()->json(['data' => $owned->orderByDesc('isDefaultShipping')->orderByDesc('isDefaultBilling')->orderByDesc('createdAt')->get()->map($this->format(...))]);
        }
        $create = $id === null;
        $default = $request->isMethod('POST') && ! $create;
        $data = [];
        if (! $read && ! $request->isMethod('DELETE')) {
            $schema = ['label' => ['string', 'codepoints' => true, 1, 100], 'recipientName' => ['string', 'codepoints' => true, 1, 255, 'required' => $create], 'line1' => ['string', 'codepoints' => true, 1, 255, 'required' => $create], 'line2' => ['string', 'codepoints' => true, 1, 255], 'city' => ['string', 'codepoints' => true, 1, 255, 'required' => $create], 'region' => ['string', 'codepoints' => true, 1, 255], 'postalCode' => ['string', 'codepoints' => true, 1, 32, 'required' => $create], 'countryIso' => ['string', 'codepoints' => true, 2, 2, 'required' => $create, 'pattern' => '/^[A-Za-z]{2}$/'], 'phone' => ['string', 'codepoints' => true, 1, 64], 'isDefaultShipping' => ['boolean'], 'isDefaultBilling' => ['boolean']];
            try {
                $data = ObjectSchema::parse($default ? ['kind' => ['enum', ['shipping', 'billing'], 'required' => true]] : $schema, $request->json()->all());
            } catch (InvalidFields $e) {
                $issues = [];
                foreach ($e->errors as $issue) {
                    $message = $issue['message'];
                    if ($issue['field'] === 'countryIso') {
                        $message = str_replace(['>=2 characters', '<=2 characters'], 'exactly 2 characters', $message);
                    }
                    $issues[] = $issue['field'].': '.$message;
                }

                return response()->json(['error' => implode(', ', $issues), 'errorKey' => 'address.error.validationFailed'], 400);
            }
            if (isset($data['countryIso'])) {
                $data['countryIso'] = strtoupper($data['countryIso']);
            }
            if ($default) {
                $data = [$data['kind'] === 'shipping' ? 'isDefaultShipping' : 'isDefaultBilling' => true];
            }
        }

        return DB::transaction(function () use ($owned, $create, $read, $default, $data, $id, $request, $userId) {
            if (! $read) {
                DB::table('users')->where('id', $userId)->lockForUpdate()->first();
            }
            $id ??= (string) Str::uuid();
            $entry = (clone $owned)->where('id', $id);
            if (! $create) {
                $row = (clone $entry)->first();
                if (! $row instanceof \stdClass) {
                    return response()->json(['error' => 'Address not found', 'errorKey' => 'address.error.notFound'], 404);
                }
                if ($read) {
                    return response()->json($this->format($row));
                }
                if ($request->isMethod('DELETE')) {
                    $entry->delete();

                    return response()->noContent();
                }
            }
            foreach (self::FLAGS as $flag) {
                if ($data[$flag] ?? false) {
                    (clone $owned)->where('id', '!=', $id)->where($flag, true)->update([$flag => false]);
                }
            }
            if ($create) {
                DB::table('addresses')->insert(compact('id', 'userId') + $data);
            } elseif ($data) {
                $entry->update($data);
            }
            if ($default) {
                return response()->noContent();
            }
            $saved = $entry->first();
            if (! $saved instanceof \stdClass) {
                throw new \RuntimeException('Address write returned no row');
            }

            return response()->json($this->format($saved), $create ? 201 : 200);
        });
    }
}
