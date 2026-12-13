<?php

declare(strict_types=1);

namespace Molecule\Testing;

/**
 * Field-name heuristic semantic data generator matching `@molecule/api-mock-server`.
 */
final class SemanticGenerator
{
    /** @var non-empty-list<string> */
    private const array FIRST_NAMES = [
        'Emma', 'Liam', 'Olivia', 'Noah', 'Ava', 'James', 'Sophia', 'William', 'Isabella', 'Benjamin',
        'Mia', 'Lucas', 'Charlotte', 'Henry', 'Amelia', 'Alexander', 'Harper', 'Daniel', 'Evelyn', 'Michael',
    ];

    /** @var non-empty-list<string> */
    private const array LAST_NAMES = [
        'Smith', 'Johnson', 'Williams', 'Brown', 'Jones', 'Garcia', 'Miller', 'Davis', 'Rodriguez', 'Martinez',
        'Anderson', 'Taylor', 'Thomas', 'Jackson', 'White', 'Harris', 'Clark', 'Lewis', 'Robinson', 'Walker',
    ];

    /** @var non-empty-list<string> */
    private const array EMAIL_DOMAINS = ['gmail.com', 'outlook.com', 'yahoo.com', 'icloud.com', 'protonmail.com'];

    /** @var non-empty-list<string> */
    private const array MERCHANT_NAMES = [
        'Whole Foods Market', 'Target', 'Amazon.com', 'Starbucks', 'Costco', 'Trader Joes', 'Walmart Supercenter',
        'Shell Gas Station', 'CVS Pharmacy', 'Uber Eats', 'Netflix', 'Spotify Premium', 'Apple Store', 'Home Depot',
        'Chipotle Mexican Grill', 'DoorDash', 'Safeway', 'Verizon Wireless', 'Delta Air Lines', 'Nordstrom',
        'REI Co-op', 'Petco', 'IKEA', 'Sephora', 'Nike.com', 'Lyft', 'AT&T', 'United Airlines', 'Panera Bread', 'Best Buy',
    ];

    /** @var non-empty-list<string> */
    private const array CATEGORY_NAMES = [
        'Groceries', 'Dining', 'Transportation', 'Entertainment', 'Shopping', 'Utilities', 'Healthcare',
        'Education', 'Travel', 'Insurance', 'Housing', 'Personal Care', 'Gifts', 'Subscriptions', 'Fitness',
    ];

    /** @var non-empty-list<string> */
    private const array INSTITUTION_NAMES = [
        'Chase', 'Bank of America', 'Wells Fargo', 'Citibank', 'US Bank', 'Capital One', 'TD Bank', 'PNC Bank',
        'Ally Bank', 'Marcus by Goldman Sachs', 'American Express', 'Discover', 'Fidelity', 'Vanguard', 'Charles Schwab',
    ];

    /** @var non-empty-list<string> */
    private const array COLORS = [
        '#3B82F6', '#EF4444', '#10B981', '#F59E0B', '#8B5CF6', '#EC4899', '#06B6D4', '#F97316', '#6366F1', '#14B8A6',
    ];

    /** @var non-empty-list<string> */
    private const array ICONS = [
        'wallet', 'credit-card', 'bank', 'piggy-bank', 'chart-line', 'receipt', 'shopping-cart', 'home',
        'car', 'utensils', 'film', 'music', 'book', 'heart', 'gift',
    ];

    /** @var non-empty-list<string> */
    private const array PRODUCT_ADJECTIVES = [
        'Premium', 'Classic', 'Ultra', 'Pro', 'Essential', 'Deluxe', 'Vintage', 'Modern', 'Artisan', 'Organic', 'Handcrafted',
    ];

    /** @var non-empty-list<string> */
    private const array PRODUCT_NOUNS = [
        'Headphones', 'Backpack', 'Watch', 'Notebook', 'Sneakers', 'Sunglasses', 'Wallet', 'Mug',
        'Candle', 'Blanket', 'Jacket', 'T-Shirt', 'Hat', 'Scarf', 'Gloves',
    ];

    /** @var non-empty-list<string> */
    private const array REVIEW_TITLES = [
        'Absolutely love it!', 'Great quality', 'Worth every penny', 'Exceeded expectations', 'Good but not perfect',
        'Solid purchase', 'Highly recommend', 'Pretty decent', 'Amazing craftsmanship', 'Perfect gift',
    ];

    /** @var non-empty-list<string> */
    private const array STREET_NAMES = [
        'Main St', 'Oak Ave', 'Maple Dr', 'Cedar Ln', 'Elm St', 'Park Blvd', 'Washington Ave', 'Lake Dr', 'Hill Rd', 'River Way',
    ];

    /** @var non-empty-list<string> */
    private const array CITIES = [
        'San Francisco', 'New York', 'Austin', 'Denver', 'Portland', 'Seattle', 'Chicago', 'Boston', 'Nashville', 'Miami',
    ];

    /** @var non-empty-list<string> */
    private const array STATES = ['CA', 'NY', 'TX', 'CO', 'OR', 'WA', 'IL', 'MA', 'TN', 'FL'];

    /** @var non-empty-list<string> */
    private const array COUNTRIES = ['US', 'CA', 'GB', 'DE', 'FR', 'AU', 'JP'];

    /** @var non-empty-list<string> */
    private const array NOTES = [
        'Regular monthly payment', 'One-time purchase', 'Recurring subscription', 'Reimbursable expense',
        'Shared with roommate', 'Tax deductible', 'Business expense', 'Auto-pay enrolled', '', '',
    ];

    /** @var non-empty-list<string> */
    private const array SKUS = [
        'SKU-001', 'SKU-002', 'SKU-003', 'SKU-004', 'SKU-005', 'SKU-006', 'SKU-007', 'SKU-008', 'SKU-009', 'SKU-010',
    ];

    /** @var non-empty-list<string> */
    private const array TAGS = [
        'new', 'sale', 'popular', 'limited', 'bestseller', 'eco-friendly', 'handmade', 'premium', 'organic', 'vegan',
    ];

    /** @var non-empty-list<string> */
    private const array BODY_SENTENCES = [
        'Really impressed with the quality and attention to detail.',
        'Works exactly as described. Would buy again.',
        'Good value for the price. Shipping was fast too.',
        'This has become an essential part of my daily routine.',
        'The materials feel premium and durable.',
    ];

    /**
     * @param  callable():float  $rng
     * @return array{matched:bool,value:mixed}
     */
    public static function applySemanticRules(string $fieldName, callable $rng, int $index): array
    {
        $hit = static fn (mixed $v): array => ['matched' => true, 'value' => $v];

        if (preg_match('/^id$|_id$/', $fieldName)) {
            return $hit(SeededRandom::seededUUID($rng));
        }
        if (preg_match('/^first_?name$/i', $fieldName)) {
            return $hit(SeededRandom::pick($rng, self::FIRST_NAMES));
        }
        if (preg_match('/^last_?name$/i', $fieldName)) {
            return $hit(SeededRandom::pick($rng, self::LAST_NAMES));
        }
        if (preg_match('/^name$|^display_?name$|^full_?name$/i', $fieldName)) {
            return $hit(SeededRandom::pick($rng, self::FIRST_NAMES).' '.SeededRandom::pick($rng, self::LAST_NAMES));
        }
        if (preg_match('/^title$/i', $fieldName)) {
            return $hit(SeededRandom::pick($rng, self::REVIEW_TITLES));
        }
        if (preg_match('/^email$|_email$/i', $fieldName)) {
            $first = strtolower(SeededRandom::pick($rng, self::FIRST_NAMES));
            $last = strtolower(SeededRandom::pick($rng, self::LAST_NAMES));

            return $hit("{$first}.{$last}@".SeededRandom::pick($rng, self::EMAIL_DOMAINS));
        }
        if (preg_match('/^amount$|^price$|^balance$|^total$|^subtotal$/i', $fieldName)) {
            return $hit(SeededRandom::randomDollars($rng, 1, 5000));
        }
        if (preg_match('/^target_amount$|^initial_balance$/i', $fieldName)) {
            return $hit(SeededRandom::randomDollars($rng, 1000, 50000));
        }
        if (preg_match('/^current_amount$|^spent$/i', $fieldName)) {
            return $hit(SeededRandom::randomDollars($rng, 0, 20000));
        }
        if (preg_match('/^tax$/i', $fieldName)) {
            return $hit(SeededRandom::randomDollars($rng, 0, 500));
        }
        if (preg_match('/^currency$/i', $fieldName)) {
            return $hit('USD');
        }
        if (preg_match('/^description$/i', $fieldName)) {
            return $hit(SeededRandom::pick($rng, self::MERCHANT_NAMES));
        }
        if (preg_match('/^body$|^content$|^text$/i', $fieldName)) {
            return $hit(SeededRandom::pick($rng, self::BODY_SENTENCES));
        }
        if (preg_match('/^notes$/i', $fieldName)) {
            return $hit(SeededRandom::pick($rng, self::NOTES));
        }
        if (preg_match('/^reason$/i', $fieldName)) {
            return $hit(SeededRandom::pick($rng, ['adjustment', 'restock', 'return', 'initial', 'correction']));
        }
        if (preg_match('/^category$|^category_name$/i', $fieldName)) {
            return $hit(SeededRandom::pick($rng, self::CATEGORY_NAMES));
        }
        if (preg_match('/^institution$/i', $fieldName)) {
            return $hit(SeededRandom::pick($rng, self::INSTITUTION_NAMES));
        }
        if (preg_match('/^type$/i', $fieldName)) {
            return $hit(SeededRandom::pick($rng, ['checking', 'savings', 'credit', 'investment']));
        }
        if (preg_match('/^status$/i', $fieldName)) {
            return $hit('active');
        }
        if (preg_match('/^created_at$|^updated_at$|^date$/i', $fieldName)) {
            return $hit(SeededRandom::recentDate($rng));
        }
        if (preg_match('/^target_date$/i', $fieldName)) {
            return $hit(SeededRandom::futureDate($rng, 365));
        }
        if (preg_match('/^featured$|^is_active$|^enabled$/i', $fieldName)) {
            return $hit($rng() > 0.5);
        }
        if (preg_match('/(revenue|earnings|sales|spend|spent|cost|payout|mrr|arr)$/i', $fieldName)) {
            return $hit(SeededRandom::randomDollars($rng, 500, 250000));
        }
        if (preg_match('/^(total|num|count)[A-Z]|(posts|views|comments|claps|likes|followers|following|members|users|orders|visitors|sessions|clicks|impressions|downloads|subscribers|projects|tasks|messages|notifications|reviews|bookings|files|items|count)$/i', $fieldName)) {
            return $hit(SeededRandom::randomInt($rng, 12, 8400));
        }
        if (preg_match('/(streak|streakdays|activedays|windowdays|days|weeks|months)$/i', $fieldName)) {
            return $hit(SeededRandom::randomInt($rng, 1, 30));
        }
        if (preg_match('/words/i', $fieldName)) {
            return $hit(SeededRandom::randomInt($rng, 800, 42000));
        }
        if (preg_match('/(rate|percent|percentage|ratio|growth|change|completion|progress|score)$/i', $fieldName)) {
            return $hit(SeededRandom::randomInt($rng, 1, 98));
        }
        if (preg_match('/^(avg|average|mean)|(_avg|average|readtime|duration)$/i', $fieldName)) {
            return $hit(SeededRandom::randomInt($rng, 1, 60));
        }
        if (preg_match('/^quantity$|^count$|^available$|^reserved$/i', $fieldName)) {
            return $hit(SeededRandom::randomInt($rng, 0, 100));
        }
        if (preg_match('/^rating$/i', $fieldName)) {
            return $hit(SeededRandom::randomInt($rng, 3, 5));
        }
        if (preg_match('/^month$/i', $fieldName)) {
            return $hit(SeededRandom::randomInt($rng, 1, 12));
        }
        if (preg_match('/^year$/i', $fieldName)) {
            return $hit(2026);
        }
        if (preg_match('/^total_sold$/i', $fieldName)) {
            return $hit(SeededRandom::randomInt($rng, 10, 500));
        }
        if (preg_match('/^page$/i', $fieldName)) {
            return $hit(1);
        }
        if (preg_match('/^limit$/i', $fieldName)) {
            return $hit(20);
        }
        if (preg_match('/^color$/i', $fieldName)) {
            return $hit(SeededRandom::pick($rng, self::COLORS));
        }
        if (preg_match('/^icon$/i', $fieldName)) {
            return $hit(SeededRandom::pick($rng, self::ICONS));
        }
        if (preg_match('/^sku$/i', $fieldName)) {
            return $hit(SeededRandom::pick($rng, self::SKUS));
        }
        if (preg_match('/^tags$/i', $fieldName)) {
            $count = SeededRandom::randomInt($rng, 1, 3);
            $out = [];
            for ($i = 0; $i < $count; $i++) {
                $out[] = SeededRandom::pick($rng, self::TAGS);
            }

            return $hit($out);
        }
        if (preg_match('/^line1$|^address_line_?1$|^street$/i', $fieldName)) {
            return $hit(SeededRandom::randomInt($rng, 100, 9999).' '.SeededRandom::pick($rng, self::STREET_NAMES));
        }
        if (preg_match('/^line2$|^address_line_?2$/i', $fieldName)) {
            return $hit($rng() > 0.6 ? 'Apt '.SeededRandom::randomInt($rng, 1, 400) : '');
        }
        if (preg_match('/^city$/i', $fieldName)) {
            return $hit(SeededRandom::pick($rng, self::CITIES));
        }
        if (preg_match('/^state$|^province$/i', $fieldName)) {
            return $hit(SeededRandom::pick($rng, self::STATES));
        }
        if (preg_match('/^postal_?code$|^zip_?code$|^zip$/i', $fieldName)) {
            return $hit((string) SeededRandom::randomInt($rng, 10000, 99999));
        }
        if (preg_match('/^country$/i', $fieldName)) {
            return $hit(SeededRandom::pick($rng, self::COUNTRIES));
        }
        if (preg_match('/^image$|^image_url$|^avatar$|^thumbnail$/i', $fieldName)) {
            return $hit("https://picsum.photos/seed/{$index}/400/400");
        }
        if (preg_match('/^images$|^thumbnails$/i', $fieldName)) {
            return $hit(["https://picsum.photos/seed/{$index}/400/400"]);
        }
        if (preg_match('/^url$|^link$/i', $fieldName)) {
            return $hit("https://example.com/item/{$index}");
        }
        if (preg_match('/^account_number$/i', $fieldName)) {
            return $hit('****'.SeededRandom::randomInt($rng, 1000, 9999));
        }
        if (preg_match('/^payment_method_id$/i', $fieldName)) {
            return $hit('pm_'.substr(str_replace('-', '', SeededRandom::seededUUID($rng)), 0, 24));
        }
        if (preg_match('/^product_name$/i', $fieldName)) {
            return $hit(SeededRandom::pick($rng, self::PRODUCT_ADJECTIVES).' '.SeededRandom::pick($rng, self::PRODUCT_NOUNS));
        }
        if (preg_match('/^variants$/i', $fieldName)) {
            return $hit([]);
        }

        return ['matched' => false, 'value' => null];
    }
}
