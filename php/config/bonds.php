<?php

declare(strict_types=1);

$manifest = dirname(__DIR__).'/molecule.php.json';

return is_file($manifest)
    ? json_decode(file_get_contents($manifest), true, flags: JSON_THROW_ON_ERROR)['injected']
    : ['@molecule/api-database-sqlite', '@molecule/api-resource-user', '@molecule/api-resource-device', '@molecule/api-resource-comment', '@molecule/api-resource-task', '@molecule/api-resource-project', '@molecule/api-resource-product', '@molecule/api-resource-property', '@molecule/api-resource-address', '@molecule/api-resource-feature-flag', '@molecule/api-feature-flags-database', '@molecule/api-resource-notification', '@molecule/api-notifications-preferences', '@molecule/api-notification-center-database', '@molecule/api-resource-bookmark', '@molecule/api-resource-follow', '@molecule/api-resource-reaction', '@molecule/api-realtime-ws'];
