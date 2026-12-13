<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use RuntimeException;

final class OpenFoodFactsNutrition
{
    private const DEFAULT_BASE_URL = 'https://world.openfoodfacts.org';

    private const DEFAULT_USER_AGENT = 'OpenFoodFactsClient/1.0';

    private const DEFAULT_SEARCH_LIMIT = 20;

    private const DEFAULT_SEARCH_PAGE = 1;

    private const SOURCE = 'open-food-facts';

    private const SEARCH_FIELDS = 'code,_id,product_name,product_name_en,brands,image_front_url,image_url,ingredients_text,ingredients_text_en,serving_size,serving_quantity,product_quantity_unit,quantity,nutriments';

    private string $baseUrl;

    private string $userAgent;

    /** @param array{baseUrl?:string|null,userAgent?:string|null,timeout?:int} $config */
    public function __construct(
        array $config = [],
        private readonly ClientInterface $http = new Client,
    ) {
        $base = $config['baseUrl'] ?? ($_ENV['OPEN_FOOD_FACTS_BASE_URL'] ?? getenv('OPEN_FOOD_FACTS_BASE_URL'));
        $ua = $config['userAgent'] ?? ($_ENV['OPEN_FOOD_FACTS_USER_AGENT'] ?? getenv('OPEN_FOOD_FACTS_USER_AGENT'));
        $this->baseUrl = is_string($base) && $base !== '' ? $base : self::DEFAULT_BASE_URL;
        $this->userAgent = is_string($ua) && $ua !== '' ? $ua : self::DEFAULT_USER_AGENT;
    }

    /**
     * @param  array{limit?:int,page?:int}  $options
     * @return list<array<string,mixed>>
     */
    public function searchFood(string $query, array $options = []): array
    {
        $params = http_build_query([
            'search_terms' => $query,
            'json' => '1',
            'page_size' => (string) ($options['limit'] ?? self::DEFAULT_SEARCH_LIMIT),
            'page' => (string) ($options['page'] ?? self::DEFAULT_SEARCH_PAGE),
            'fields' => self::SEARCH_FIELDS,
        ]);
        $data = $this->fetchJson($this->baseUrl.'/cgi/search.pl?'.$params);
        $products = is_array($data['products'] ?? null) ? $data['products'] : [];
        $out = [];
        foreach ($products as $p) {
            if (is_array($p)) {
                $out[] = self::mapProduct($p);
            }
        }

        return $out;
    }

    /** @return array<string,mixed>|null */
    public function getFoodByBarcode(string $barcode): ?array
    {
        return $this->lookup($barcode);
    }

    /** @return array<string,mixed>|null */
    public function getFood(string $id): ?array
    {
        return $this->lookup($id);
    }

    /** @return array<string,mixed>|null */
    private function lookup(string $barcode): ?array
    {
        $url = $this->baseUrl.'/api/v2/product/'.rawurlencode($barcode).'.json';
        $data = $this->fetchJson($url);
        if (($data['status'] ?? null) !== 1 || ! is_array($data['product'] ?? null)) {
            return null;
        }

        return self::mapProduct($data['product']);
    }

    /** @return array<string,mixed> */
    private function fetchJson(string $url): array
    {
        $response = $this->http->request('GET', $url, [
            'http_errors' => false,
            'headers' => [
                'Accept' => 'application/json',
                'User-Agent' => $this->userAgent,
            ],
        ]);
        $status = $response->getStatusCode();
        if ($status === 429) {
            throw new OpenFoodFactsRateLimitedError(
                'Open Food Facts API rate limit exceeded (HTTP 429)',
                self::parseRetryAfter($response->getHeaderLine('Retry-After')),
            );
        }
        if ($status < 200 || $status >= 300) {
            throw new RuntimeException("Open Food Facts API request failed with status {$status}", $status);
        }
        $decoded = json_decode((string) $response->getBody(), true, 512, JSON_THROW_ON_ERROR);

        return is_array($decoded) ? $decoded : [];
    }

    private static function parseRetryAfter(string $value): ?int
    {
        $trimmed = trim($value);
        if ($trimmed === '') {
            return null;
        }
        if (is_numeric($trimmed) && (float) $trimmed >= 0) {
            return (int) floor((float) $trimmed);
        }
        $ts = strtotime($trimmed);
        if ($ts !== false) {
            $delta = $ts - time();

            return $delta > 0 ? $delta : 0;
        }

        return null;
    }

    /** @param array<string,mixed> $product */
    private static function detectReferenceUnit(array $product): string
    {
        $unit = is_string($product['product_quantity_unit'] ?? null) ? strtolower($product['product_quantity_unit']) : '';
        if ($unit === 'ml' || $unit === 'l') {
            return 'ml';
        }
        $qty = is_string($product['quantity'] ?? null) ? strtolower($product['quantity']) : '';
        if (preg_match('/\b(ml|cl|dl|l|liter|litre)\b/', $qty) === 1) {
            return 'ml';
        }

        return 'g';
    }

    private static function numberOrNull(mixed $value): int|float|null
    {
        if (is_int($value) || is_float($value)) {
            return is_finite((float) $value) ? $value : null;
        }
        if (is_string($value) && $value !== '' && is_numeric($value)) {
            $f = (float) $value;

            return is_finite($f) ? (floor($f) === $f ? (int) $f : $f) : null;
        }

        return null;
    }

    /**
     * @param  array<string,mixed>  $nutriments
     * @return array<string,mixed>
     */
    private static function buildNutritionFacts(array $nutriments, string $suffix, int|float $referenceQuantity, string $referenceUnit): array
    {
        $sodiumGrams = self::numberOrNull($nutriments["sodium_{$suffix}"] ?? null);
        $saltGrams = self::numberOrNull($nutriments["salt_{$suffix}"] ?? null);
        $sodiumMg = null;
        if ($sodiumGrams !== null) {
            $val = (float) $sodiumGrams * 1000.0;
            $sodiumMg = floor($val) === $val ? (int) $val : $val;
        } elseif ($saltGrams !== null) {
            $val = ((float) $saltGrams / 2.5) * 1000.0;
            $sodiumMg = floor($val) === $val ? (int) $val : $val;
        }

        return [
            'referenceQuantity' => $referenceQuantity,
            'referenceUnit' => $referenceUnit,
            'calories' => self::numberOrNull($nutriments["energy-kcal_{$suffix}"] ?? null),
            'protein' => self::numberOrNull($nutriments["proteins_{$suffix}"] ?? null),
            'fat' => self::numberOrNull($nutriments["fat_{$suffix}"] ?? null),
            'saturatedFat' => self::numberOrNull($nutriments["saturated-fat_{$suffix}"] ?? null),
            'carbs' => self::numberOrNull($nutriments["carbohydrates_{$suffix}"] ?? null),
            'sugar' => self::numberOrNull($nutriments["sugars_{$suffix}"] ?? null),
            'fiber' => self::numberOrNull($nutriments["fiber_{$suffix}"] ?? null),
            'sodium' => $sodiumMg,
        ];
    }

    /**
     * @param  array<string,mixed>  $product
     * @return array<string,mixed>|null
     */
    private static function buildPerServing(array $product, string $referenceUnit): ?array
    {
        $nutriments = is_array($product['nutriments'] ?? null) ? $product['nutriments'] : null;
        if ($nutriments === null) {
            return null;
        }
        $servingQuantity = self::numberOrNull($product['serving_quantity'] ?? null);
        if ($servingQuantity === null || (float) $servingQuantity <= 0.0) {
            return null;
        }
        $facts = self::buildNutritionFacts($nutriments, 'serving', $servingQuantity, $referenceUnit);
        $hasAny = $facts['calories'] !== null || $facts['protein'] !== null || $facts['fat'] !== null
            || $facts['saturatedFat'] !== null || $facts['carbs'] !== null || $facts['sugar'] !== null
            || $facts['fiber'] !== null || $facts['sodium'] !== null;
        if (! $hasAny) {
            return null;
        }
        $facts['serving'] = [
            'quantity' => $servingQuantity,
            'unit' => $referenceUnit,
            'label' => is_string($product['serving_size'] ?? null) ? trim($product['serving_size']) : '',
        ];

        return $facts;
    }

    /**
     * @param  array<string,mixed>  $product
     * @return array<string,mixed>
     */
    private static function mapProduct(array $product): array
    {
        $referenceUnit = self::detectReferenceUnit($product);
        $nutriments = is_array($product['nutriments'] ?? null) ? $product['nutriments'] : [];
        $code = is_string($product['code'] ?? null) ? $product['code'] : null;
        $id = $code ?? (is_string($product['_id'] ?? null) ? $product['_id'] : '');
        $brand = null;
        if (is_string($product['brands'] ?? null)) {
            $firstBrand = trim(explode(',', $product['brands'])[0]);
            if ($firstBrand !== '') {
                $brand = $firstBrand;
            }
        }
        $name = '';
        if (is_string($product['product_name'] ?? null) && trim($product['product_name']) !== '') {
            $name = $product['product_name'];
        } elseif (is_string($product['product_name_en'] ?? null) && trim($product['product_name_en']) !== '') {
            $name = $product['product_name_en'];
        }
        $ingredients = '';
        if (is_string($product['ingredients_text'] ?? null) && trim($product['ingredients_text']) !== '') {
            $ingredients = $product['ingredients_text'];
        } elseif (is_string($product['ingredients_text_en'] ?? null) && trim($product['ingredients_text_en']) !== '') {
            $ingredients = $product['ingredients_text_en'];
        }
        $imageUrl = null;
        if (is_string($product['image_front_url'] ?? null) && $product['image_front_url'] !== '') {
            $imageUrl = $product['image_front_url'];
        } elseif (is_string($product['image_url'] ?? null) && $product['image_url'] !== '') {
            $imageUrl = $product['image_url'];
        }

        return [
            'id' => $id,
            'name' => $name,
            'brand' => $brand,
            'barcode' => $code !== null && $code !== '' ? $code : null,
            'nutrition' => self::buildNutritionFacts($nutriments, '100g', 100, $referenceUnit),
            'perServing' => self::buildPerServing($product, $referenceUnit),
            'imageUrl' => $imageUrl,
            'ingredientsText' => $ingredients,
            'source' => self::SOURCE,
        ];
    }
}
