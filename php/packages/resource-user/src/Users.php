<?php

declare(strict_types=1);

namespace Molecule;

use Illuminate\Database\UniqueConstraintViolationException;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Str;
use Molecule\Catalogs\Locales;
use Molecule\Core\Password;
use Molecule\Core\TwoFactor;

final readonly class Users
{
    public function __construct(private Session $session, private Password $passwords, private DeviceService $devices, private TwoFactor $twoFactor) {}

    private function error(string $name, int $status = 400, int $max = 1024): JsonResponse
    {
        $key = 'user.error.'.$name;
        $message = (new Locales('@molecule/api-locales-user'))->t($key, request()->getLocale(), ['min' => 8, 'max' => $max]);

        return response()->json(['error' => $message, 'errorKey' => $key], $status);
    }

    private function validatePassword(mixed $password, bool $change = false): ?JsonResponse
    {
        if (! is_string($password) || $password === '') {
            return $this->error($change ? 'newPasswordRequired' : 'passwordRequired');
        }
        $length = strlen(mb_convert_encoding($password, 'UTF-16LE', 'UTF-8')) / 2;

        return match (true) {
            $length < 8 => $this->error('passwordTooShort'),
            $length > 1024 => $this->error('passwordTooLong'),
            default => null,
        };
    }

    /** @return array<string,mixed> */
    private function read(string $id): array
    {
        return (array) DB::table('users')->select(['id', 'name', 'email', 'username', 'createdAt', 'updatedAt'])->where('id', $id)->firstOrFail();
    }

    public function create(Request $request): JsonResponse
    {
        $password = $request->input('password');
        $username = mb_substr(trim($request->string('username')->toString()), 0, 255);
        if ($username !== '' && ! preg_match('/^[A-Za-z0-9][A-Za-z0-9_.-]*$/D', $username)) {
            return $this->error('usernameInvalid');
        }
        if (! $password && $request->has('user')) {
            return $this->error('bodyNestedUnderUser');
        }
        if ($failure = $this->validatePassword($password)) {
            return $failure;
        }
        $email = mb_substr(mb_strtolower(trim($request->string('email')->toString())), 0, 1023);
        if ($email !== '' && ! preg_match('/^[^\s@]+@[^\s@]+\.[^\s@]+$/D', $email)) {
            return $this->error('emailInvalid');
        }
        $id = (string) Str::uuid();
        $now = now()->toISOString();
        try {
            $hash = $this->passwords->hash($password);
        } catch (\RangeException) {
            return $this->error('passwordTooLong', 400, 72);
        }
        $props = ['id' => $id, 'username' => $username !== '' ? $username : null, 'name' => mb_substr((string) $request->string('name'), 0, 255), 'email' => $email !== '' ? $email : null, 'createdAt' => $now, 'updatedAt' => $now, 'passwordHash' => $hash];
        try {
            return DB::transaction(function () use ($props, $id): JsonResponse {
                DB::table('users')->insert($props);

                return $this->session->issue($this->read($id), 201);
            });
        } catch (UniqueConstraintViolationException) {
            return $this->error($username !== '' && DB::table('users')->where('username', $username)->exists() ? 'usernameUnavailable' : 'emailAlreadyRegistered', 403);
        }
    }

    public function login(Request $request): JsonResponse
    {
        $username = (string) $request->string('username');
        $email = mb_strtolower(trim((string) $request->string('email')));
        $user = DB::table('users')->where($username !== '' ? ['username' => $username] : ['email' => $email])->first();
        $password = $request->input('password');
        if (! $user && is_string($password)) {
            // Keep the unknown-account path at the same KDF cost as a wrong password.
            $this->passwords->hash(bin2hex(random_bytes(24)));
        }
        if (! $user || ! is_string($password) || ! $this->passwords->compare($password, $user->passwordHash)) {
            return $this->error('invalidCredentials', 403);
        }

        if ($user->twoFactorSecret !== null) {
            $token = $request->input('twoFactorToken');
            if ($token === null || $token === '') {
                return response()->json(['twoFactorRequired' => true], 206);
            }
            try {
                if (! is_string($token) || ! $this->consume($user, $token, 'login')) {
                    return $this->error('invalidTwoFactorToken', 403);
                }
            } catch (\Throwable) {
                return $this->error('twoFactorVerificationUnavailable', 500);
            }
        }

        return $this->session->issue($this->read($user->id), 200);
    }

    /** @return array{twoFactorEnabled:bool,hasPendingTwoFactor:bool} */
    private function factorState(string $id): array
    {
        $row = DB::table('users')->where('id', $id)->first(['twoFactorSecret', 'pendingTwoFactorSecret']);

        return ['twoFactorEnabled' => isset($row->twoFactorSecret), 'hasPendingTwoFactor' => isset($row->pendingTwoFactorSecret)];
    }

    private function consume(\stdClass $user, string $token, string $action): bool
    {
        $secret = $action === 'enable' ? 'pendingTwoFactorSecret' : 'twoFactorSecret';
        $result = $this->twoFactor->verify(['secret' => $user->$secret, 'token' => $token, 'afterTimeStep' => $user->lastTwoFactorTimeStep]);
        if (! $result['valid']) {
            return false;
        }
        $query = DB::table('users')->where('id', $user->id)->where($secret, $user->$secret);
        $changes = [];
        if (isset($result['timeStep'])) {
            $step = $result['timeStep'];
            $query->where(static fn ($q) => $q->whereNull('lastTwoFactorTimeStep')->orWhere('lastTwoFactorTimeStep', '<', $step));
            $changes['lastTwoFactorTimeStep'] = $step;
        }
        if ($action !== 'login') {
            $changes += ['pendingTwoFactorSecret' => null, 'twoFactorSecret' => $action === 'enable' ? $user->$secret : null, 'updatedAt' => now()->toISOString()];
        }

        return ! $changes || $query->update($changes) === 1;
    }

    public function verifyTwoFactor(Request $request, string $id): JsonResponse
    {
        $id = $this->authSelf($request, $id);
        abort_unless($this->twoFactor->hasProvider(), 404);
        $action = $request->input('action');
        $user = DB::table('users')->where('id', $id)->first();
        if (! $user) {
            return $this->error('notFound', 404);
        }
        try {
            if ($action === 'setup') {
                $secret = $this->twoFactor->generateSecret();
                $urls = $this->twoFactor->getUrls(['secret' => $secret, 'username' => $user->username ?: $id, 'service' => env('APP_NAME', 'App')]);
                DB::table('users')->where('id', $id)->update(['pendingTwoFactorSecret' => $secret]);

                return response()->json($urls + ['secret' => $secret]);
            }
            if (! in_array($action, ['enable', 'disable'], true)) {
                return $this->error('invalidAction');
            }
            $token = $request->input('token');
            if (! is_string($token) || $token === '') {
                return $this->error('tokenRequired');
            }
            if ($action === 'enable' && ! $user->pendingTwoFactorSecret) {
                return $this->error('noPendingTwoFactorSetup');
            }
            if ($action === 'disable' && ! $user->twoFactorSecret) {
                return $this->error('twoFactorNotEnabled');
            }
            if (! $this->consume($user, $token, $action)) {
                return $this->error('invalidToken', 403);
            }

            return response()->json(['twoFactorEnabled' => $action === 'enable']);
        } catch (\Throwable) {
            return $this->error('twoFactorOperationFailed', 500);
        }
    }

    public function me(Request $request): JsonResponse
    {
        $user = $this->read($request->attributes->get('userId'));
        $body = ['props' => $user, 'user' => $user] + $this->factorState($user['id']);
        if ($token = $request->bearerToken()) {
            $body['accessToken'] = $token;
        }

        return response()->json($body);
    }

    private function authSelf(Request $request, string $id): string
    {
        $user = $request->attributes->get('userId');
        abort_unless($id === 'me' || $id === $user, 403);

        return $user;
    }

    public function show(Request $request, string $id): JsonResponse
    {
        $uid = $this->authSelf($request, $id);

        return response()->json(['props' => $this->read($uid)] + $this->factorState($uid));
    }

    public function delete(Request $request, string $id): JsonResponse
    {
        $id = $this->authSelf($request, $id);

        return DB::transaction(function () use ($id): JsonResponse {
            if (! DB::table('users')->where('id', $id)->delete()) {
                return $this->error('notFound', 404);
            }
            $this->devices->deleteByUserId($id);
            $this->devices->track(['name' => 'user.deleted', 'userId' => $id]);

            return response()->json(['props' => ['id' => $id]]);
        });
    }

    public function update(Request $request, string $id): JsonResponse
    {
        $id = $this->authSelf($request, $id);
        if (! $request->has('name')) {
            return $this->error('noUpdatableFields');
        }
        DB::table('users')->where('id', $id)->update(['name' => mb_substr((string) $request->string('name'), 0, 255), 'updatedAt' => now()->toISOString()]);

        return response()->json(['props' => $this->read($id)]);
    }

    public function password(Request $request, string $id): JsonResponse
    {
        $id = $this->authSelf($request, $id);
        $new = $request->input('newPassword');
        if ($failure = $this->validatePassword($new, true)) {
            return $failure;
        }
        $old = $request->input('currentPassword');
        if (! is_string($old) || $old === '') {
            return $this->error('currentPasswordRequired');
        }

        return DB::transaction(function () use ($id, $old, $new, $request): JsonResponse {
            $users = DB::table('users')->where('id', $id);
            if (! $this->passwords->compare($old, $users->lockForUpdate()->value('passwordHash'))) {
                return $this->error('currentPasswordIncorrect', 403);
            }
            try {
                $users->update(['passwordHash' => $this->passwords->hash($new)]);
            } catch (\RangeException) {
                return $this->error('passwordTooLong', 400, 72);
            }
            $this->devices->deleteOthersByUserId($id, $request->attributes->get('deviceId'));

            return response()->json(['success' => true]);
        });
    }

    public function logout(Request $request): JsonResponse
    {
        return $this->session->revoke($request);
    }
}
