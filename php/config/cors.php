<?php

declare(strict_types=1);

return [
    'paths' => ['api/*'], 'allowed_methods' => ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    'allowed_origins' => array_filter(explode(',', env('CORS_ORIGINS', ''))),
    'allowed_headers' => ['Authorization', 'Content-Type', 'X-Requested-With', 'X-CSRF-Token'],
    'supports_credentials' => true,
];
