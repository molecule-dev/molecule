<?php

declare(strict_types=1);

namespace Molecule;

use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Str;
use Molecule\Utilities\Slug;
use Symfony\Component\HttpFoundation\Response;

final readonly class Properties
{
    private const array FIELDS = ['name', 'description', 'type', 'status', 'addressLine1', 'addressLine2', 'city', 'region', 'postalCode', 'countryCode', 'latitude', 'longitude', 'coverImageUrl'];

    public function __construct(private Session $session) {}

    private function error(int $code, string $key, string $error): Response
    {
        return response()->json(['error' => $error, 'errorKey' => 'property.error.'.$key], $code);
    }

    private function invalid(): Response
    {
        return response()->json(['error' => 'Bad request.', 'errorKey' => 'resource.error.badRequest'], 400);
    }

    private function text(mixed $value): string
    {
        return is_string($value) ? trim($value) : '';
    }

    private function numeric(mixed $v, float $min, float $max, bool $integer = false): bool
    {
        return $v === null || ((is_int($v) || is_float($v)) && $v >= $min && $v <= $max && (! $integer || floor($v) == $v));
    }

    private function now(): string
    {
        return now('UTC')->format('Y-m-d\TH:i:s.v\Z');
    }

    public function handle(Request $request, ?string $id = null, ?string $part = null): Response
    {
        $read = in_array($request->method(), ['GET', 'HEAD'], true);
        $user = $this->session->resolve($request) ? $request->attributes->get('userId') : null;
        if (! $read && ! $user) {
            return $this->error(401, 'unauthorized', 'Unauthorized');
        }
        $query = DB::table('properties')->whereNull('deletedAt');
        if ($read && $id === null) {
            $page = max(1, (int) $request->query('page', '1'));
            $perPage = min(100, max(1, (int) $request->query('perPage', '20') ?: 20));
            $status = $request->query('status');
            if ($user && is_string($status) && $status !== '' && $status !== 'active') {
                $query->where('status', $status)->where('ownerId', $user);
            } else {
                $query->where('status', 'active');
            }
            foreach (['type', 'city'] as $field) {
                $value = $request->query($field);
                if (is_string($value) && $value !== '') {
                    $query->where($field, $value);
                }
            }
            $data = $query->orderByDesc('createdAt')->forPage($page, $perPage)->get();

            return response()->json(compact('data', 'page', 'perPage'));
        }
        $input = $request->json()->all();
        if (! $read && $part === null && ! $request->isMethod('DELETE')) {
            if (($id === null || array_key_exists('name', $input)) && $this->text($input['name'] ?? null) === '') {
                return $this->error(400, 'nameRequired', 'Property name is required');
            }
            if (($id === null && ($this->text($input['addressLine1'] ?? null) === '' || $this->text($input['city'] ?? null) === '')) || (($id === null || array_key_exists('countryCode', $input)) && ! preg_match('/^[a-z]{2}$/iD', $this->text($input['countryCode'] ?? null)))) {
                return $this->error(400, 'addressRequired', 'Address line 1, city, and country code are required');
            }
            if (! $this->numeric($input['latitude'] ?? null, -90, 90) || ! $this->numeric($input['longitude'] ?? null, -180, 180)) {
                return $this->invalid();
            }
            if (isset($input['countryCode'])) {
                $input['countryCode'] = strtoupper($input['countryCode']);
            }
            $input = array_intersect_key($input, array_flip(self::FIELDS));
            if ($id === null) {
                if (Slug::slugify($input['name'], ['maxLength' => 255]) === '') {
                    return $this->error(400, 'invalidName', 'Property name is invalid');
                }
                $slug = (new Slug(DB::connection()))->uniqueSlugInTable('properties', 'slug', $input['name'], ['maxLength' => 255]);
                foreach (['name', 'addressLine1', 'city', 'countryCode'] as $field) {
                    $input[$field] = trim($input[$field]);
                }
                $input['type'] ??= 'apartment';
                $input['status'] ??= 'draft';
                $id = (string) Str::uuid();
                DB::table('properties')->insert(['id' => $id, 'slug' => $slug, 'ownerId' => $user] + $input);

                return response()->json($query->where('id', $id)->first(), 201);
            }
        }

        return DB::transaction(function () use ($query, $id, $input, $request, $read, $user, $part) {
            $query->where('id', $id);
            $row = (clone $query)->when(! $read, fn ($q) => $q->lockForUpdate())->first();
            if (! $row || ($read && $row->status !== 'active' && ($user === null || $row->ownerId !== $user))) {
                return $this->error(404, 'notFound', 'Property not found');
            }
            if (! $read && $row->ownerId !== $user) {
                return $this->error(403, 'forbidden', 'You do not have access to this property');
            }
            if ($part !== null) {
                return $this->child($row->id, $part, $input, $read);
            }
            if ($read) {
                return response()->json($row);
            }
            if ($request->isMethod('DELETE')) {
                $query->update(['deletedAt' => $this->now(), 'updatedAt' => $this->now()]);

                return response()->noContent();
            }
            $query->update(['updatedAt' => $this->now()] + $input);

            return response()->json($query->first());
        });
    }

    /** @param array<string,mixed> $input */
    private function child(string $propertyId, string $part, array $input, bool $read): Response
    {
        $table = match ($part) {
            'units' => 'property_units','amenities' => 'property_amenities','photos' => 'property_photos',default => throw new \LogicException('Invalid property collection')
        };
        $query = DB::table($table)->where('propertyId', $propertyId);
        if ($read) {
            if ($part === 'photos') {
                $query->orderBy('position');
            }
            $rows = $query->orderBy($part === 'amenities' ? 'code' : 'createdAt')->get();
            if ($part === 'units') {
                foreach ($rows as $row) {
                    $row->isAvailable = (bool) $row->isAvailable;
                }
            }

            return response()->json($rows);
        }
        if ($part === 'units') {
            $name = $this->text($input['name'] ?? null);
            if ($name === '') {
                return $this->error(400, 'unitNameRequired', 'Unit name is required');
            }
            foreach (['floor', 'bedrooms', 'bathrooms', 'maxOccupancy'] as $key) {
                if (! $this->numeric($input[$key] ?? null, $key === 'floor' ? -2147483648 : 0, 2147483647, true)) {
                    return $this->invalid();
                }
            }
            if (! $this->numeric($input['areaSquareMetres'] ?? null, 0, PHP_FLOAT_MAX)) {
                return $this->invalid();
            }
            $data = ['name' => $name, 'isAvailable' => $input['isAvailable'] ?? true] + array_intersect_key($input, array_flip(['description', 'floor', 'bedrooms', 'bathrooms', 'maxOccupancy', 'areaSquareMetres']));
        } elseif ($part === 'photos') {
            $url = $this->text($input['url'] ?? null);
            if ($url === '') {
                return $this->error(400, 'photoUrlRequired', 'Photo URL is required');
            }
            $data = ['url' => $url, 'caption' => $input['caption'] ?? null, 'position' => $input['position'] ?? 0];
        } else {
            $code = mb_strtolower($this->text($input['code'] ?? null));
            $label = $this->text($input['label'] ?? null);
            if ($code === '' || $label === '') {
                return $this->error(400, 'amenityFieldsRequired', 'Amenity code and label are required');
            }
            if ((clone $query)->where('code', $code)->exists()) {
                return $this->error(409, 'amenityExists', 'Amenity with this code already exists for this property');
            }
            $data = compact('code', 'label');
        }
        $id = (string) Str::uuid();
        DB::table($table)->insert(compact('id', 'propertyId') + $data);
        if ($part === 'units') {
            DB::table('properties')->where('id', $propertyId)->update(['unitCount' => $query->count(), 'updatedAt' => $this->now()]);
        }
        $saved = $query->where('id', $id)->first();
        if ($part === 'units' && $saved instanceof \stdClass) {
            $saved->isAvailable = (bool) $saved->isAvailable;
        }

        return response()->json($saved, 201);
    }
}
