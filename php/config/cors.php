<?php

declare(strict_types=1);
use Molecule\Middleware\Cors;

$env = [];
foreach (['APP_ORIGIN', 'SITE_ORIGIN', 'CORS_ORIGIN', 'APP_URL', 'APP_URL_SCHEME', 'CAPACITOR_ANDROID', 'CAPACITOR_ANDROID_HOSTNAME'] as $key) {
    $env[$key] = env($key);
}
$env['NODE_ENV'] = env('NODE_ENV', match (env('APP_ENV')) {
    'local','development' => 'development','testing' => 'test',default => 'production'
});
$env['CORS_ORIGIN'] = implode(',', array_filter([$env['CORS_ORIGIN'], env('CORS_ORIGINS')]));
$options = Cors::createDefaultCorsOptions($env);

return [
    'paths' => ['api/*'], 'allowed_methods' => ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    'allowed_origins' => array_values(array_diff($options['origin'], [Cors::LOCAL])),
    'allowed_origins_patterns' => array_values(array_intersect($options['origin'], [Cors::LOCAL])),
    'allowed_headers' => ['Authorization', 'Content-Type', 'X-Requested-With', 'X-CSRF-Token'],
    'exposed_headers' => explode(', ', $options['exposedHeaders']),
    'supports_credentials' => $options['credentials'],
];
