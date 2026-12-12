<?php

declare(strict_types=1);

use Illuminate\Support\Facades\Route;
use Molecule\Catalogs\ModelController;
use Molecule\Comments;
use Molecule\Session;
use Molecule\Users;

Route::post('users', [Users::class, 'create']);
Route::post('users/log-in', [Users::class, 'login']);
Route::post('users/logout', [Users::class, 'logout']);
Route::middleware(Session::class)->group(static function (): void {
    Route::get('users/me', [Users::class, 'me']);
    Route::patch('users/{id}', [Users::class, 'update']);
    Route::patch('users/{id}/password', [Users::class, 'password']);
    Route::get('ai/models', ModelController::class);
    if (in_array('@molecule/api-resource-comment', config('bonds'), true)) {
        Route::post('project/{parent}/comments', [Comments::class, 'create']);
        Route::get('project/{parent}/comments/count', [Comments::class, 'count']);
        Route::get('comments/{id}', [Comments::class, 'read']);
        Route::put('comments/{id}', [Comments::class, 'update']);
        Route::delete('comments/{id}', [Comments::class, 'delete']);
    }
});
