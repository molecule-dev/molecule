<?php

declare(strict_types=1);

use Illuminate\Support\Facades\Route;
use Molecule\Addresses;
use Molecule\AuthLimit;
use Molecule\Billing;
use Molecule\Bonds;
use Molecule\Bookmarks;
use Molecule\Catalogs\ModelController;
use Molecule\Comments;
use Molecule\Devices;
use Molecule\FlagResource;
use Molecule\Follows;
use Molecule\Notifications;
use Molecule\OAuthLogin;
use Molecule\Products;
use Molecule\Projects;
use Molecule\Properties;
use Molecule\Reactions;
use Molecule\Session;
use Molecule\Tasks;
use Molecule\TopicPreferences;
use Molecule\Users;

Route::post('users', [Users::class, 'create'])->middleware(AuthLimit::class);
Route::post('users/forgot-password', [Users::class, 'forgotPassword'])->middleware(AuthLimit::class);
Route::post('users/reset-password', [Users::class, 'resetPassword'])->middleware(AuthLimit::class);
Route::post('users/log-in', [Users::class, 'login'])->middleware(AuthLimit::class);
Route::get('users/oauth/{provider}', [OAuthLogin::class, 'authorize'])->middleware(AuthLimit::class);
Route::post('users/log-in/oauth', [OAuthLogin::class, 'login'])->middleware(AuthLimit::class);
Route::post('users/payment-notification/{provider}', [Billing::class, 'notify']);
Route::post('users/logout', [Users::class, 'logout'])->middleware(Session::class);
Route::middleware(Session::class)->group(static function (): void {
    Route::get('users/me', [Users::class, 'me']);
    Route::get('users/{id}', [Users::class, 'show']);
    Route::delete('users/{id}', [Users::class, 'delete']);
    if (in_array('@molecule/api-resource-device', config('bonds'), true)) {
        Route::get('devices', [Devices::class, 'query']);
        Route::get('devices/{id}', [Devices::class, 'read']);
        Route::patch('devices/{id}', [Devices::class, 'update']);
        Route::delete('devices/{id}', [Devices::class, 'delete']);
    }
    Route::patch('users/{id}', [Users::class, 'update'])->middleware(AuthLimit::class.':email');
    Route::post('users/{id}/verify-two-factor', [Users::class, 'verifyTwoFactor'])->middleware(AuthLimit::class.':2fa');
    Route::patch('users/{id}/password', [Users::class, 'password'])->middleware(AuthLimit::class.':credential-change');
    Route::middleware(AuthLimit::class.':billing')->group(static function (): void {
        Route::patch('users/{id}/plan', [Billing::class, 'change']);
        Route::match(['get', 'post'], 'users/{id}/verify-payment/{provider}', [Billing::class, 'verify']);
        Route::post('users/{id}/billing-portal/{provider}', [Billing::class, 'portal']);
    });
    Route::get('ai/models', ModelController::class);
});

if (in_array('@molecule/api-resource-device', config('bonds'), true) && app(Bonds::class)->isBonded('push-notifications')) {
    Route::get('devices/push/public-key', [Devices::class, 'publicKey']);
}

if (in_array('@molecule/api-resource-comment', config('bonds'), true)) {
    Route::post('{resourceType}/{resourceId}/comments', [Comments::class, 'create'])->middleware(Session::class);
    Route::get('{resourceType}/{resourceId}/comments', [Comments::class, 'list']);
    Route::get('{resourceType}/{resourceId}/comments/count', [Comments::class, 'count']);
    Route::get('comments/{id}', [Comments::class, 'read']);
    Route::put('comments/{id}', [Comments::class, 'update'])->middleware(Session::class);
    Route::delete('comments/{id}', [Comments::class, 'delete'])->middleware(Session::class);
    Route::get('comments/{id}/replies', [Comments::class, 'replies']);
}

if (in_array('@molecule/api-resource-task', config('bonds'), true)) {
    Route::get('tasks', [Tasks::class, 'handle']);
    Route::post('tasks/reorder', [Tasks::class, 'handle']);
    Route::get('tasks/{id}', [Tasks::class, 'handle']);
    Route::post('tasks', [Tasks::class, 'handle']);
    Route::put('tasks/{id}', [Tasks::class, 'handle']);
    Route::delete('tasks/{id}', [Tasks::class, 'handle']);
}

if (in_array('@molecule/api-resource-bookmark', config('bonds'), true)) {
    Route::middleware(Session::class)->group(static function (): void {
        Route::get('bookmarks', [Bookmarks::class, 'handle']);
        Route::post('bookmarks', [Bookmarks::class, 'handle']);
        Route::get('bookmarks/folders', [Bookmarks::class, 'handle']);
        Route::get('bookmarks/check/{resourceType}/{resourceId}', [Bookmarks::class, 'handle']);
        Route::delete('bookmarks/{resourceType}/{resourceId}', [Bookmarks::class, 'handle']);
    });
}
if (in_array('@molecule/api-resource-follow', config('bonds'), true)) {
    Route::middleware(Session::class)->group(static function (): void {
        Route::post('follow/{targetType}/{targetId}', [Follows::class, 'handle']);
        Route::delete('follow/{targetType}/{targetId}', [Follows::class, 'handle']);
        Route::get('following', [Follows::class, 'handle']);
        Route::get('follow/check/{targetType}/{targetId}', [Follows::class, 'handle']);
    });
    Route::get('{targetType}/{targetId}/followers', [Follows::class, 'handle']);
}
if (in_array('@molecule/api-resource-reaction', config('bonds'), true)) {
    Route::post('{resourceType}/{resourceId}/reactions', [Reactions::class, 'handle'])->middleware(Session::class);
    Route::delete('{resourceType}/{resourceId}/reactions', [Reactions::class, 'handle'])->middleware(Session::class);
    Route::get('{resourceType}/{resourceId}/reactions', [Reactions::class, 'handle']);
}

if (in_array('@molecule/api-resource-notification', config('bonds'), true)) {
    $handler = [Notifications::class, 'handle'];
    Route::get('notifications', $handler);
    Route::get('notifications/unread-count', $handler);
    Route::get('notifications/preferences', $handler);
    Route::put('notifications/preferences', $handler);
    Route::post('notifications/{id}/read', $handler);
    Route::post('notifications/read-all', $handler);
    Route::delete('notifications/{id}', $handler);
}
if (in_array('@molecule/api-notifications-preferences', config('bonds'), true)) {
    Route::match(['GET', 'PUT'], 'me/notification-preferences', [TopicPreferences::class, 'handle'])->middleware(Session::class);
}

if (in_array('@molecule/api-resource-feature-flag', config('bonds'), true)) {
    $handler = [FlagResource::class, 'handle'];
    Route::match(['GET', 'POST'], 'flags', $handler);
    Route::match(['GET', 'PUT', 'DELETE'], 'flags/{id}', $handler);
    Route::match(['GET', 'POST'], 'flags/{id}/rules', $handler);
    Route::delete('flags/{id}/rules/{ruleId}', $handler);
}

if (in_array('@molecule/api-resource-project', config('bonds'), true)) {
    $handler = [Projects::class, 'handle'];
    Route::match(['GET', 'POST'], 'projects', $handler);
    Route::match(['GET', 'PATCH', 'DELETE'], 'projects/{id}', $handler);
}
if (in_array('@molecule/api-resource-product', config('bonds'), true)) {
    $handler = [Products::class, 'handle'];
    Route::match(['GET', 'POST'], 'products', $handler);
    Route::match(['GET', 'PATCH', 'DELETE'], 'products/{id}', $handler);
    Route::match(['GET', 'POST'], 'products/{id}/variants', $handler);
}
if (in_array('@molecule/api-resource-property', config('bonds'), true)) {
    $handler = [Properties::class, 'handle'];
    Route::match(['GET', 'POST'], 'properties', $handler);
    Route::match(['GET', 'PATCH', 'DELETE'], 'properties/{id}', $handler);
    Route::match(['GET', 'POST'], 'properties/{id}/{part}', $handler)->whereIn('part', ['units', 'photos', 'amenities']);
}
if (in_array('@molecule/api-resource-address', config('bonds'), true)) {
    $handler = [Addresses::class, 'handle'];
    Route::match(['GET', 'POST'], 'addresses', $handler);
    Route::match(['GET', 'PATCH', 'DELETE'], 'addresses/{id}', $handler);
    Route::post('addresses/{id}/default', $handler);
}
