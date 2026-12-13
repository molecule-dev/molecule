<?php

declare(strict_types=1);

namespace Molecule;

use Illuminate\Database\UniqueConstraintViolationException;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Carbon;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Str;
use Molecule\Catalogs\Locales;
use Molecule\Core\Password;
use Molecule\Core\TwoFactor;

final readonly class Users
{
    public function __construct(private Session $session, private Password $passwords, private DeviceService $devices, private TwoFactor $twoFactor, private Bonds $bonds) {}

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
        $user = (array) DB::table('users')->select(['id', 'name', 'email', 'username', 'avatar', 'bio', 'createdAt', 'updatedAt', 'planKey', 'planExpiresAt', 'planAutoRenews', 'oauthServer', 'emailVerified'])->where('id', $id)->firstOrFail();
        if (isset($user['oauthServer'])) {
            $user['emailVerified'] = (bool) $user['emailVerified'];
        } else {
            unset($user['oauthServer'],$user['emailVerified']);
        }
        if ($user['planKey'] === null) {
            unset($user['planKey'],$user['planAutoRenews'],$user['planExpiresAt']);
        } elseif (isset($user['planAutoRenews'])) {
            $user['planAutoRenews'] = (bool) $user['planAutoRenews'];
        }

        return $user;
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

    public function forgotPassword(Request $request): JsonResponse
    {
        $email = $request->input('email');
        if ($email === null || $email === '' || $email === false || $email === 0) {
            return $this->error('emailRequired');
        }
        $provider = $this->bonds->get('email');
        if (! $provider) {
            return $this->error('passwordResetUnavailable', 501);
        }
        $normalized = is_string($email) ? mb_strtolower(trim($email)) : '';
        $user = $normalized !== '' ? DB::table('users')->where('email', $normalized)->first(['id', 'email']) : null;
        if (! $user) {
            return response()->json(['success' => true]);
        }
        $token = bin2hex(random_bytes(32));
        $affected = DB::table('users')->where(['id' => $user->id, 'email' => $normalized])->update(['passwordResetToken' => hash('sha256', $token), 'passwordResetTokenAt' => now()->toISOString()]);
        if (! $affected) {
            return response()->json(['success' => true]);
        }
        $origin = env('SITE_ORIGIN') ?: env('APP_ORIGIN', '');
        $url = $origin ? $origin.'/reset-password?token='.$token.'&email='.rawurlencode($user->email) : '';
        $host = parse_url($origin, PHP_URL_HOST) ?: 'localhost';
        $locale = new Locales('@molecule/api-locales-user');
        $subjectKey = 'user.email.passwordResetSubject';
        $textKey = 'user.email.passwordResetText';
        $htmlKey = 'user.email.passwordResetHtml';
        $subject = $locale->t($subjectKey, 'en', ['appName' => env('APP_NAME', 'App')]);
        $text = $locale->t($textKey, 'en', compact('token'))."\n\n".($url ? $locale->t('user.email.passwordResetLink', 'en', compact('url')) : '');
        $html = $locale->t($htmlKey, 'en', compact('token')).($url ? $locale->t('user.email.passwordResetHtmlLink', 'en', compact('url')) : '');
        try {
            $provider->sendMail(compact('subject', 'subjectKey', 'text', 'textKey', 'html', 'htmlKey') + ['from' => env('EMAIL_FROM', 'no-reply@'.$host), 'to' => $user->email]);
        } catch (\Throwable) {
            error_log('Failed to send password reset email.');
        }

        return response()->json(['success' => true]);
    }

    public function resetPassword(Request $request): JsonResponse
    {
        $token = $request->input('token');
        if (! is_string($token) || $token === '') {
            return $this->error('tokenRequired');
        }
        $password = $request->input('password');
        if ($error = $this->validatePassword($password, true)) {
            return $error;
        }
        $digest = hash('sha256', $token);
        $record = DB::table('users')->where('passwordResetToken', $digest)->first(['id', 'passwordResetToken', 'passwordResetTokenAt']);
        if (! $record || ! $this->validReset($record, $digest)) {
            return $this->error('invalidToken', 401);
        }
        try {
            $hash = $this->passwords->hash($password);
        } catch (\RangeException) {
            return $this->error('passwordTooLong', 400, 72);
        }

        return DB::transaction(function () use ($record, $digest, $hash): JsonResponse {
            $count = DB::table('users')->where(['id' => $record->id, 'passwordResetToken' => $digest])->update(['passwordHash' => $hash, 'passwordResetToken' => null, 'passwordResetTokenAt' => null]);
            if ($count !== 1) {
                return $this->error('invalidToken', 401);
            }
            $this->devices->deleteByUserId($record->id);

            return response()->json(['success' => true]);
        });
    }

    private function validReset(\stdClass $user, string $digest): bool
    {
        if (! $user->passwordResetTokenAt || ! $user->passwordResetToken || ! hash_equals($digest, $user->passwordResetToken)) {
            return false;
        }
        try {
            $issued = Carbon::parse($user->passwordResetTokenAt);

            return ! $issued->isFuture() && ! $issued->lt(now()->subHour());
        } catch (\Exception) {
            return false;
        }
    }

    public function login(Request $request): JsonResponse
    {
        $body = $request->json()->all();
        if (! array_intersect(['username', 'email', 'password', 'passwordResetToken'], array_keys($body))) {
            foreach ($body as $key => $nested) {
                if (is_array($nested) && (is_string($nested['username'] ?? null) || is_string($nested['email'] ?? null)) && (is_string($nested['password'] ?? null) || is_string($nested['passwordResetToken'] ?? null))) {
                    $errorKey = 'user.error.credentialsNested';
                    $error = (new Locales('@molecule/api-locales-user'))->t($errorKey, $request->getLocale(), ['envelope' => json_encode((string) $key, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR)]);

                    return response()->json(compact('error', 'errorKey'), 400);
                }
            }
        }
        $username = is_string($body['username'] ?? null) ? $body['username'] : '';
        $email = is_string($body['email'] ?? null) ? mb_strtolower(trim($body['email'])) : '';
        $user = DB::table('users')->where($username !== '' ? ['username' => $username] : ['email' => $email])->first();
        $password = $body['password'] ?? null;
        $reset = $body['passwordResetToken'] ?? null;
        if (! $user) {
            if (is_string($password) && $password !== '') {
                $this->passwords->hash(bin2hex(random_bytes(24)));
            }

            return $this->error('invalidCredentials', 403);
        }
        $byPassword = is_string($password) && $password !== '' && $this->passwords->compare($password, $user->passwordHash);
        if (! $byPassword && (! is_string($reset) || $reset === '' || ! $this->validReset($user, hash('sha256', $reset)))) {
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

        if (! $byPassword) {
            $consumed = DB::table('users')->where(['id' => $user->id, 'passwordResetToken' => $user->passwordResetToken])->update(['passwordResetToken' => null, 'passwordResetTokenAt' => null]);
            if ($consumed !== 1) {
                return $this->error('invalidCredentials', 403);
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

    /** @param array<string,mixed> $user
     * @return array<string,mixed> */
    private function plan(array $user): array
    {
        $plans = $this->bonds->get('plans');
        if (! $plans) {
            return [];
        }
        $plan = $plans->findPlan($user['planKey'] ?? '');
        if (! $plan) {
            $fallback = is_object($plans) && is_callable([$plans, 'getDefaultPlan']) ? $plans->getDefaultPlan() : null;

            return $fallback ? ['plan' => $fallback] : [];
        }
        $expiry = $user['planExpiresAt'] ?? null;
        $plan['isExpired'] = $expiry && strtotime($expiry) !== false && strtotime($expiry) < time();
        if (array_key_exists('planExpiresAt', $user)) {
            $plan['expiresAt'] = $expiry;
        }
        if (array_key_exists('planAutoRenews', $user)) {
            $plan['autoRenews'] = $user['planAutoRenews'];
        }

        return ['plan' => $plan];
    }

    public function me(Request $request): JsonResponse
    {
        $user = $this->read($request->attributes->get('userId'));
        $body = ['props' => $user, 'user' => $user] + $this->plan($user) + $this->factorState($user['id']);
        if ($token = $request->attributes->get('authToken')) {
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

        $props = $this->read($uid);

        return response()->json(compact('props') + $this->plan($props) + $this->factorState($uid));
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
        try {
            $response = DB::transaction(function () use ($request, $id): JsonResponse {
                $users = DB::table('users')->where('id', $id);
                $user = $users->lockForUpdate()->firstOrFail();
                $props = [];
                if ($request->has('username')) {
                    $username = mb_substr(trim($request->string('username')->toString()), 0, 255);
                    if ($username === '') {
                        return $this->error('usernameCannotBeEmpty');
                    }
                    if (! preg_match('/^[A-Za-z0-9][A-Za-z0-9_.-]*$/D', $username)) {
                        return $this->error('usernameInvalid');
                    }
                    if (DB::table('users')->where('id', '!=', $id)->where('username', $username)->exists()) {
                        return $this->error('usernameUnavailable', 403);
                    }
                    $props['username'] = $username;
                }
                if ($request->has('name')) {
                    $props['name'] = mb_substr($request->string('name')->toString(), 0, 255);
                }
                if ($request->has('email')) {
                    $raw = $request->input('email');
                    $email = $raw === null || $raw === '' ? null : mb_substr(mb_strtolower(trim($request->string('email')->toString())), 0, 1023);
                    if ($email !== null) {
                        if (! preg_match('/^[^\s@]+@[^\s@]+\.[^\s@]+$/D', $email)) {
                            return $this->error('emailInvalid');
                        }
                        if (DB::table('users')->where('id', '!=', $id)->where('email', $email)->exists()) {
                            return $this->error('emailAlreadyRegistered', 403);
                        }
                    }
                    $props['email'] = $email;
                    if ($user->email !== $email) {
                        if ($user->passwordHash) {
                            $old = $request->input('currentPassword');
                            if (! is_string($old) || $old === '') {
                                return $this->error('currentPasswordRequired');
                            }
                            if (! $this->passwords->compare($old, $user->passwordHash)) {
                                return $this->error('currentPasswordIncorrect', 403);
                            }
                        }
                        $props['emailVerified'] = false;
                    }
                }
                foreach (['avatar' => 262144, 'bio' => 1000] as $key => $max) {
                    if (! $request->has($key)) {
                        continue;
                    }
                    $value = $request->input($key);
                    if ($value === null || ($key === 'avatar' && $value === '')) {
                        $props[$key] = null;

                        continue;
                    }
                    $text = $request->string($key)->toString();
                    if (strlen(mb_convert_encoding($text, 'UTF-16LE', 'UTF-8')) > $max * 2) {
                        return $this->error($key === 'avatar' ? 'avatarTooLarge' : 'bioTooLong', 400, $max);
                    }
                    $props[$key] = $text;
                }
                if ($request->has('oauthData')) {
                    $oauth = $request->input('oauthData');
                    if (! is_array($oauth)) {
                        return $this->error('oauthDataInvalid');
                    }
                    $props['oauthData'] = $oauth;
                }
                if (! $props) {
                    return $this->error('noUpdatableFields');
                }
                $props['updatedAt'] = now()->format('Y-m-d\TH:i:s.v\Z');
                $changes = $props;
                if (isset($props['oauthData'])) {
                    $changes['oauthData'] = json_encode($props['oauthData'], JSON_THROW_ON_ERROR);
                }
                if (isset($props['emailVerified'])) {
                    $changes += ['passwordResetToken' => null, 'passwordResetTokenAt' => null];
                }
                $users->update($changes);

                return response()->json(compact('props'));
            });
        } catch (UniqueConstraintViolationException) {
            $username = trim($request->string('username')->toString());
            $conflict = $username !== '' && DB::table('users')->where('id', '!=', $id)->where('username', $username)->exists();

            return $this->error($conflict ? 'usernameUnavailable' : 'emailAlreadyRegistered', 403);
        }
        if ($response->isSuccessful()) {
            $fields = array_diff(array_keys($response->getData(true)['props']), ['updatedAt']);
            try {
                $this->bonds->getAnalytics()->track(['name' => 'user.profile_updated', 'userId' => $id, 'properties' => ['fields' => array_values($fields)]]);
            } catch (\Throwable) {
                $this->bonds->getLogger()->debug('user.profile_updated analytics track failed');
            }
        }

        return $response;
    }

    public function password(Request $request, string $id): JsonResponse
    {
        $id = $this->authSelf($request, $id);
        $new = $request->input('newPassword');
        if ($failure = $this->validatePassword($new, true)) {
            return $failure;
        }
        $old = $request->input('currentPassword');

        return DB::transaction(function () use ($id, $old, $new, $request): JsonResponse {
            $users = DB::table('users')->where('id', $id);
            $record = $users->lockForUpdate()->first(['passwordHash', 'oauthId']);
            if (! $record) {
                return $this->error('notFound', 404);
            }
            if ($record->passwordHash !== '') {
                if (! is_string($old) || $old === '') {
                    return $this->error('currentPasswordRequired');
                }
                if (! $this->passwords->compare($old, $record->passwordHash)) {
                    return $this->error('currentPasswordIncorrect', 403);
                }
            } elseif (! $record->oauthId) {
                return $this->error('currentPasswordRequired');
            }
            try {
                $users->update(['passwordHash' => $this->passwords->hash($new), 'passwordResetToken' => null, 'passwordResetTokenAt' => null]);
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

    /**
     * Load public display columns for a collection of user IDs in a single query.
     *
     * @param  list<string>  $userIds
     * @return array<string,array{id:string,username:?string,name:?string,bio:?string,avatar:?string}>
     */
    public static function getPublicProfiles(array $userIds, string $tableName = 'users'): array
    {
        $ids = array_values(array_unique($userIds));
        if ($ids === []) {
            return [];
        }
        $rows = DB::table($tableName)
            ->select(['id', 'username', 'name', 'bio', 'avatar'])
            ->whereIn('id', $ids)
            ->get();
        $profiles = [];
        foreach ($rows as $row) {
            $profiles[(string) $row->id] = [
                'id' => (string) $row->id,
                'username' => $row->username ?? null,
                'name' => $row->name ?? null,
                'bio' => $row->bio ?? null,
                'avatar' => $row->avatar ?? null,
            ];
        }

        return $profiles;
    }

    /**
     * Idempotently provision a user account without creating a device or session.
     *
     * @param  array{props:array<string,mixed>,password?:string}  $input
     * @return array<string,mixed>
     */
    public function provisionUser(array $input, string $tableName = 'users'): array
    {
        $locale = new Locales('@molecule/api-locales-user');
        $rawProps = $input['props'];
        $password = $input['password'] ?? null;
        if ($password !== null) {
            $length = strlen(mb_convert_encoding($password, 'UTF-16LE', 'UTF-8')) / 2;
            if ($length < 8) {
                return ['status' => 'failed', 'reason' => 'invalidPassword', 'errorKey' => 'user.error.passwordTooShort', 'error' => $locale->t('user.error.passwordTooShort', 'en', ['min' => 8])];
            }
            if ($length > 1024) {
                return ['status' => 'failed', 'reason' => 'invalidPassword', 'errorKey' => 'user.error.passwordTooLong', 'error' => $locale->t('user.error.passwordTooLong', 'en', ['max' => 1024])];
            }
        }
        $username = isset($rawProps['username']) && is_string($rawProps['username']) ? trim($rawProps['username']) : null;
        if ($username === '') {
            $username = null;
        }
        $email = isset($rawProps['email']) && is_string($rawProps['email']) ? mb_strtolower(trim($rawProps['email'])) : null;
        if ($email === '') {
            $email = null;
        }
        if ($username === null && $email === null) {
            return ['status' => 'failed', 'reason' => 'identityRequired', 'errorKey' => 'user.error.identityRequired', 'error' => 'Provisioning needs a username or an email to identify the account.'];
        }
        if ($username !== null && (mb_strlen($username) > 255 || ! preg_match('/^[A-Za-z0-9][A-Za-z0-9_.-]*$/D', $username))) {
            return ['status' => 'failed', 'reason' => 'invalidUsername', 'errorKey' => 'user.error.usernameInvalid', 'error' => $locale->t('user.error.usernameInvalid', 'en')];
        }
        if ($email !== null && (mb_strlen($email) > 1023 || ! preg_match('/^[^\s@]+@[^\s@]+\.[^\s@]+$/D', $email))) {
            return ['status' => 'failed', 'reason' => 'invalidProps', 'errorKey' => 'resource.error.unknownError', 'error' => $locale->t('user.error.emailInvalid', 'en')];
        }
        $byUsername = $username !== null ? DB::table($tableName)->where('username', $username)->first() : null;
        $byEmail = $email !== null ? DB::table($tableName)->where('email', $email)->first() : null;
        if ($byUsername !== null && $byEmail !== null && $byUsername->id !== $byEmail->id) {
            return ['status' => 'failed', 'reason' => 'conflict', 'errorKey' => 'user.error.usernameEmailConflict', 'error' => 'The username and the email belong to two different existing accounts.'];
        }
        $existing = $byUsername ?? $byEmail;
        if ($existing !== null) {
            $id = (string) $existing->id;

            return ['status' => 'existing', 'id' => $id, 'props' => $this->read($id), 'hasPassword' => ($existing->passwordHash ?? '') !== ''];
        }
        $hash = '';
        if ($password !== null) {
            try {
                $hash = $this->passwords->hash($password);
            } catch (\RangeException) {
                return ['status' => 'failed', 'reason' => 'invalidPassword', 'errorKey' => 'user.error.passwordTooLong', 'error' => $locale->t('user.error.passwordTooLong', 'en', ['max' => 72])];
            }
        }
        $id = (string) Str::uuid();
        $now = now('UTC')->format('Y-m-d\TH:i:s.v\Z');
        $row = [
            'id' => $id,
            'username' => $username,
            'email' => $email,
            'name' => isset($rawProps['name']) && is_string($rawProps['name']) ? mb_substr($rawProps['name'], 0, 255) : null,
            'bio' => isset($rawProps['bio']) && is_string($rawProps['bio']) ? $rawProps['bio'] : null,
            'avatar' => isset($rawProps['avatar']) && is_string($rawProps['avatar']) ? $rawProps['avatar'] : null,
            'passwordHash' => $hash,
            'createdAt' => $now,
            'updatedAt' => $now,
        ];
        DB::transaction(static function () use ($tableName, $row): void {
            DB::table($tableName)->insert($row);
        });

        return ['status' => 'created', 'id' => $id, 'props' => $this->read($id), 'hasPassword' => $hash !== ''];
    }
}
