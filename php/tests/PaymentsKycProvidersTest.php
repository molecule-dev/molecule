<?php

declare(strict_types=1);

namespace Molecule\Tests;

use GuzzleHttp\Client;
use GuzzleHttp\Exception\ConnectException;
use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\HandlerStack;
use GuzzleHttp\Middleware;
use GuzzleHttp\Psr7\Request;
use GuzzleHttp\Psr7\Response;
use Molecule\Bonds;
use Molecule\Core\ConfigurationError;
use Molecule\Core\Kyc;
use Molecule\Core\Payments;
use Molecule\Providers\ApplePayments;
use Molecule\Providers\GooglePayments;
use Molecule\Providers\PayPalApiError;
use Molecule\Providers\PayPalPayments;
use Molecule\Providers\RevenueCatApiError;
use Molecule\Providers\RevenueCatPayments;
use Molecule\Providers\StripeIdentityKyc;
use Molecule\Providers\StripePayments;
use PHPUnit\Framework\TestCase;
use Psr\Http\Message\RequestInterface;
use RuntimeException;
use Symfony\Component\Process\Process;
use Throwable;

final class PaymentsKycProvidersTest extends TestCase
{
    /** @return array<string,mixed> */
    private function runNode(string $target): array
    {
        $node = new Process(['node', __DIR__.'/published/payments-kyc-providers.mjs', $target]);
        $out = $node->mustRun()->getOutput();

        /** @var array<string,mixed> $decoded */
        $decoded = json_decode($out, true, flags: JSON_THROW_ON_ERROR);

        return $decoded;
    }

    /**
     * @param  array<int,array<string,mixed>>  $fixtures
     * @param  list<array{request:RequestInterface}>  $history
     */
    private function mockClient(array $fixtures, array &$history): Client
    {
        $queue = [];
        foreach ($fixtures as $f) {
            if (! empty($f['throwAbort'])) {
                $queue[] = new ConnectException('Operation timed out after 15000 milliseconds', new Request('GET', 'https://api.stripe.test'));

                continue;
            }
            $status = (int) ($f['status'] ?? 200);
            $raw = array_key_exists('rawBody', $f)
                ? (string) $f['rawBody']
                : (array_key_exists('body', $f) ? json_encode($f['body'], JSON_THROW_ON_ERROR) : '');
            $queue[] = new Response($status, ['Content-Type' => 'application/json'], $raw);
        }
        $mock = new MockHandler($queue);
        $stack = HandlerStack::create($mock);
        $stack->push(Middleware::tap(static function (RequestInterface $request) use (&$history): void {
            $history[] = ['request' => $request];
        }));

        return new Client(['handler' => $stack]);
    }

    /** @return array<string,mixed> */
    private function invoke(callable $fn): array
    {
        try {
            $result = $fn();

            return [
                'ok' => true,
                'result' => $result === null ? null : json_decode(json_encode($result, JSON_THROW_ON_ERROR), true, flags: JSON_THROW_ON_ERROR),
            ];
        } catch (Throwable $e) {
            $out = [
                'ok' => false,
                'error' => $e->getMessage(),
                'statusCode' => $e instanceof ConfigurationError ? $e->statusCode : null,
                'errorKey' => $e instanceof ConfigurationError ? $e->errorKey : null,
                'status' => null,
                'code' => null,
                'paypalName' => null,
                'debugId' => null,
            ];
            if ($e instanceof RevenueCatApiError) {
                $out['status'] = $e->status;
                $out['code'] = $e->apiCode;
            } elseif ($e instanceof PayPalApiError) {
                $out['status'] = $e->status;
                $out['paypalName'] = $e->paypalName;
                $out['debugId'] = $e->debugId;
            }

            return $out;
        }
    }

    public function test_kyc_stripe_identity(): void
    {
        $ref = $this->runNode('kyc-stripe-identity');
        $history = [];
        $client = $this->mockClient($ref['fixtures'], $history);
        $nowMs = (int) $ref['nowMs'];

        $kyc = new Kyc(new Bonds);
        $provider = new StripeIdentityKyc(
            $ref['config'],
            $client,
            static fn (): int => $nowMs,
            [],
        );
        $kyc->setProvider($provider);

        self::assertSame($ref['cases']['createDocument'], $this->invoke(static fn () => $kyc->createVerificationSession([
            'userId' => 'u_42',
            'type' => 'document',
            'returnUrl' => 'https://app.example/kyc/done',
            'metadata' => ['caseId' => 'c_9'],
        ])));
        self::assertSame($ref['cases']['createIdNumber'], $this->invoke(static fn () => $kyc->createVerificationSession([
            'userId' => 'u_43',
            'type' => 'id_number',
        ])));
        self::assertSame($ref['cases']['statusVerified'], $this->invoke(static fn () => $kyc->getVerificationStatus('vs_001')));
        self::assertSame($ref['cases']['statusRequiresAction'], $this->invoke(static fn () => $kyc->getVerificationStatus('vs_003')));
        self::assertSame($ref['cases']['statusProcessing'], $this->invoke(static fn () => $kyc->getVerificationStatus('vs_004')));
        self::assertSame($ref['cases']['statusUnknown'], $this->invoke(static fn () => $kyc->getVerificationStatus('vs_005')));
        self::assertSame($ref['cases']['cancelSession'], $this->invoke(static fn () => $kyc->cancelVerificationSession('vs_001')));
        self::assertSame($ref['cases']['error401'], $this->invoke(static fn () => $kyc->getVerificationStatus('vs_err1')));
        self::assertSame($ref['cases']['error500'], $this->invoke(static fn () => $kyc->getVerificationStatus('vs_err2')));
        self::assertSame($ref['cases']['errorTimeout'], $this->invoke(static fn () => $kyc->getVerificationStatus('vs_err3')));
        self::assertSame($ref['cases']['errorMissingId'], $this->invoke(static fn () => $kyc->getVerificationStatus('vs_err4')));

        // Verify exact HTTP requests
        self::assertCount(count($ref['requests']), $history);
        foreach ($ref['requests'] as $i => $expectedReq) {
            $sent = $history[$i]['request'];
            self::assertSame($expectedReq['method'], $sent->getMethod());
            self::assertSame($expectedReq['url'], (string) $sent->getUri());
            self::assertSame($expectedReq['headers']['authorization'], $sent->getHeaderLine('authorization'));
            self::assertSame($expectedReq['headers']['stripe-version'], $sent->getHeaderLine('stripe-version'));
            self::assertSame($expectedReq['body'], (string) $sent->getBody());
        }

        // Unconfigured errors
        $unconfigured = new StripeIdentityKyc(['apiBaseUrl' => $ref['config']['apiBaseUrl']], new Client, static fn (): int => $nowMs, []);
        self::assertSame($ref['cases']['missingSecretKey'], $this->invoke(static fn () => $unconfigured->createVerificationSession(['userId' => 'u1', 'type' => 'document'])));
        self::assertSame($ref['cases']['missingWebhookSecret'], $this->invoke(static fn () => $unconfigured->processWebhook([], '{}')));

        // Webhook parity
        foreach ($ref['webhookCases'] as $name => $wc) {
            self::assertSame(
                $ref['webhookResults'][$name],
                $this->invoke(static fn () => $kyc->processWebhook($wc['headers'], $wc['body'])),
                "kyc webhook case {$name}",
            );
        }

        // Direct verifyStripeSignature
        $verified = $ref['webhookCases']['verified'];
        StripeIdentityKyc::verifyStripeSignature($verified['body'], $verified['headers']['Stripe-Signature'][0], $ref['config']['webhookSecret'], 300, $nowMs);
        self::assertTrue($ref['directSigOk']['result']);
    }

    public function test_payments_revenuecat(): void
    {
        $ref = $this->runNode('payments-revenuecat');
        $history = [];
        $client = $this->mockClient($ref['fixtures'], $history);
        $nowMs = (int) $ref['nowMs'];
        $baseEnv = $ref['env'];

        // Missing API key
        $noKey = new RevenueCatPayments($client, ['REVENUECAT_BASE_URL' => $baseEnv['REVENUECAT_BASE_URL']], static fn (): int => $nowMs);
        self::assertSame($ref['cases']['missingKey'], $this->invoke(static fn () => $noKey->verifyReceipt('u1', 'pro')));

        $rc = new RevenueCatPayments($client, $baseEnv, static fn (): int => $nowMs);
        self::assertSame('revenuecat', $rc->providerName);
        self::assertSame('receipt', $rc->verifyFlow);
        self::assertSame('webhook', $rc->notificationFlow);

        self::assertSame($ref['cases']['verifyEntitlement'], $this->invoke(static fn () => $rc->verifyReceipt('u1', 'pro')));
        self::assertSame($ref['cases']['verifyProductGrace'], $this->invoke(static fn () => $rc->verifyReceipt('u2', 'com.app.plus.annual')));
        self::assertSame($ref['cases']['verifyRefunded'], $this->invoke(static fn () => $rc->verifyReceipt('u3', 'com.app.pro.monthly')));
        self::assertSame($ref['cases']['verifySandboxRejected'], $this->invoke(static fn () => $rc->verifyReceipt('u4', 'com.app.pro.monthly')));

        $rcSandbox = new RevenueCatPayments($client, $baseEnv + ['REVENUECAT_ALLOW_SANDBOX' => 'true'], static fn (): int => $nowMs);
        self::assertSame($ref['cases']['verifySandboxAllowed'], $this->invoke(static fn () => $rcSandbox->verifyReceipt('u4', 'com.app.pro.monthly')));

        self::assertSame($ref['cases']['verifyApiError'], $this->invoke(static fn () => $rc->verifyReceipt('u5', 'pro')));
        self::assertSame($ref['cases']['getSubscriberError'], $this->invoke(static fn () => $rc->getSubscriber('u5')));

        // Verify exact HTTP requests
        self::assertCount(count($ref['requests']), $history);
        foreach ($ref['requests'] as $i => $expectedReq) {
            $sent = $history[$i]['request'];
            self::assertSame($expectedReq['method'], $sent->getMethod());
            self::assertSame($expectedReq['url'], (string) $sent->getUri());
            self::assertSame($expectedReq['headers']['authorization'], $sent->getHeaderLine('Authorization'));
        }

        // Normalization cases
        foreach ($ref['normInputs'] as $k => $sub) {
            self::assertSame($ref['normalized'][$k], $rc->normalizeSubscription('prod_'.$k, $sub), "rc norm {$k}");
        }

        // Unconfigured webhook auth
        $noWh = new RevenueCatPayments($client, ['REVENUECAT_SECRET_API_KEY' => $baseEnv['REVENUECAT_SECRET_API_KEY']], static fn (): int => $nowMs);
        self::assertSame($ref['webhookCases']['unconfiguredAuth'], $this->invoke(static fn () => $noWh->authenticateWebhook($ref['webhookInputs']['initial']['rawBody'], [], $nowMs)));
        self::assertSame($ref['webhookCases']['unconfiguredHandle'], $this->invoke(static fn () => $noWh->handleWebhookEvent(['rawBody' => $ref['webhookInputs']['initial']['rawBody'], 'headers' => []])));

        // Webhook parity
        foreach ($ref['webhookInputs'] as $k => $inp) {
            self::assertSame($ref['webhookCases'][$k], $this->invoke(static fn () => $rc->handleWebhookEvent($inp)), "rc webhook {$k}");
        }
    }

    public function test_payments_paypal(): void
    {
        $ref = $this->runNode('payments-paypal');
        $history = [];
        $client = $this->mockClient($ref['fixtures'], $history);
        $nowMs = (int) $ref['nowMs'];
        $env = $ref['env'];

        // Missing credentials
        $noId = new PayPalPayments($client, null, new Payments($env), ['PAYPAL_BASE_URL' => $env['PAYPAL_BASE_URL']], static fn (): int => $nowMs);
        self::assertSame($ref['cases']['missingClientId'], $this->invoke(static fn () => $noId->verifySubscription('I-SUB1')));

        $noSecret = new PayPalPayments($client, null, new Payments($env), ['PAYPAL_BASE_URL' => $env['PAYPAL_BASE_URL'], 'PAYPAL_CLIENT_ID' => $env['PAYPAL_CLIENT_ID']], static fn (): int => $nowMs);
        self::assertSame($ref['cases']['missingClientSecret'], $this->invoke(static fn () => $noSecret->verifySubscription('I-SUB1')));

        $storedRecord = null;
        $bonds = new Bonds;
        $bonds->bond('paymentRecords', new class($storedRecord)
        {
            /** @param array<string,mixed>|null $record */
            public function __construct(public ?array &$record) {}

            /** @return array<string,mixed>|null */
            public function findByUserId(string $userId, string $platform): ?array
            {
                return $this->record;
            }
        });

        $envNoWh = $env;
        unset($envNoWh['PAYPAL_WEBHOOK_ID']);
        $ppNoWh = new PayPalPayments($client, $bonds, new Payments($env), $envNoWh, static fn (): int => $nowMs);

        $pp = new PayPalPayments($client, $bonds, new Payments($env), $env, static fn (): int => $nowMs);
        self::assertSame('paypal', $pp->providerName);
        self::assertSame('subscription', $pp->verifyFlow);
        self::assertSame('webhook', $pp->notificationFlow);

        self::assertSame($ref['cases']['createProduct'], $this->invoke(static fn () => $pp->createProduct(['name' => 'Pro App', 'description' => 'Great app', 'type' => 'SERVICE'])));
        self::assertSame($ref['cases']['createPlan'], $this->invoke(static fn () => $pp->createPlan(['productId' => 'PROD-1', 'name' => 'Pro Monthly', 'interval' => 'MONTH', 'price' => '12.00'])));
        self::assertSame($ref['cases']['verifyActiveSub'], $this->invoke(static fn () => $pp->verifySubscription('I-SUB1')));
        self::assertSame($ref['cases']['verifyApprovedSub'], $this->invoke(static fn () => $pp->verifySubscription('I-SUB2')));
        self::assertSame($ref['cases']['verifyExpiredSub'], $this->invoke(static fn () => $pp->verifySubscription('I-SUB3')));
        self::assertSame($ref['cases']['verifyApprovedOrder'], $this->invoke(static fn () => $pp->verifySubscription('ORD-1')));
        self::assertSame($ref['cases']['verifyCreatedOrder'], $this->invoke(static fn () => $pp->verifySubscription('ORD-2')));
        self::assertSame($ref['cases']['createOrder'], $this->invoke(static fn () => $pp->createOrder([
            'amount' => '49.00',
            'currency' => 'USD',
            'referenceId' => 'one_time_pro',
            'returnUrl' => 'https://app.example/ok',
            'cancelUrl' => 'https://app.example/cancel',
            'customId' => 'u_pp2',
            'idempotencyKey' => 'ord-idem-1',
        ])));

        self::assertSame($ref['cases']['webhookMissingId'], $this->invoke(static fn () => $ppNoWh->verifyWebhookSignature([
            'authAlgo' => 'SHA256withRSA',
            'certUrl' => 'https://api.paypal.com/cert.pem',
            'transmissionId' => 'tx-1',
            'transmissionSig' => 'sig-1',
            'transmissionTime' => '2026-01-01T00:00:00Z',
            'webhookEvent' => $ref['whActivated'],
        ])));
        self::assertSame($ref['cases']['webhookActivated'], $this->invoke(static fn () => $pp->handleWebhookEvent([
            'rawBody' => json_encode($ref['whActivated'], JSON_THROW_ON_ERROR),
            'headers' => $ref['ppHeaders'],
        ])));
        self::assertSame($ref['cases']['webhookSale'], $this->invoke(static fn () => $pp->handleWebhookEvent([
            'rawBody' => json_encode($ref['whSale'], JSON_THROW_ON_ERROR),
            'headers' => $ref['ppHeaders'],
        ])));
        self::assertSame($ref['cases']['webhookFailure'], $this->invoke(static fn () => $pp->handleWebhookEvent([
            'rawBody' => json_encode($ref['whActivated'], JSON_THROW_ON_ERROR),
            'headers' => $ref['ppHeaders'],
        ])));
        self::assertSame($ref['cases']['webhookMissingHeaders'], $this->invoke(static fn () => $pp->handleWebhookEvent([
            'rawBody' => json_encode($ref['whActivated'], JSON_THROW_ON_ERROR),
            'headers' => [],
        ])));

        $storedRecord = null;
        self::assertSame($ref['cases']['updateNew'], $this->invoke(static fn () => $pp->updateSubscription(['userId' => 'u_new', 'newProductId' => 'P-2', 'quantity' => 3])));
        $storedRecord = ['data' => ['subscriptionId' => 'I-SUB1']];
        self::assertSame($ref['cases']['updateReviseApprove'], $this->invoke(static fn () => $pp->updateSubscription(['userId' => 'u_existing', 'newProductId' => 'P-3'])));
        self::assertSame($ref['cases']['updateReviseImmediate'], $this->invoke(static fn () => $pp->updateSubscription(['userId' => 'u_existing', 'newProductId' => 'P-3'])));
        self::assertSame($ref['cases']['cancelExisting'], $this->invoke(static fn () => $pp->cancelSubscription(['userId' => 'u_existing'])));
        $storedRecord = null;
        self::assertSame($ref['cases']['cancelMissing'], $this->invoke(static fn () => $pp->cancelSubscription(['userId' => 'u_missing'])));
        self::assertSame($ref['cases']['apiError'], $this->invoke(static fn () => $pp->getSubscription('I-MISSING')));

        // Verify every single HTTP request matches published npm package!
        self::assertCount(count($ref['requests']), $history);
        foreach ($ref['requests'] as $i => $expectedReq) {
            $sent = $history[$i]['request'];
            self::assertSame($expectedReq['method'], $sent->getMethod(), "pp req {$i} method");
            self::assertSame($expectedReq['url'], (string) $sent->getUri(), "pp req {$i} url");
            self::assertSame($expectedReq['headers']['authorization'], $sent->getHeaderLine('Authorization'), "pp req {$i} auth");
            if (isset($expectedReq['headers']['paypal-request-id'])) {
                self::assertSame($expectedReq['headers']['paypal-request-id'], $sent->getHeaderLine('PayPal-Request-Id'), "pp req {$i} idempotency");
            }
            if ($expectedReq['body'] !== '' && str_starts_with($expectedReq['body'], '{')) {
                self::assertSame(
                    json_decode($expectedReq['body'], true, flags: JSON_THROW_ON_ERROR),
                    json_decode((string) $sent->getBody(), true, flags: JSON_THROW_ON_ERROR),
                    "pp req {$i} json body",
                );
            } else {
                self::assertSame($expectedReq['body'], (string) $sent->getBody(), "pp req {$i} body");
            }
        }
    }

    public function test_payments_google(): void
    {
        $ref = $this->runNode('payments-google');
        $nowMs = (int) $ref['nowMs'];
        $env = $ref['env'];

        // Prepend ONE OAuth token fixture (PHP caches the token for 3600s) + all API fixtures
        $fixtures = array_merge(
            [['status' => 200, 'body' => ['access_token' => 'g_tok', 'expires_in' => 3600]]],
            $ref['fixtures'],
        );
        $history = [];
        $client = $this->mockClient($fixtures, $history);

        // Missing & invalid config errors
        $noKey = new GooglePayments($client, [], static fn (): int => $nowMs);
        self::assertSame($ref['cases']['missingServiceKey'], $this->invoke(static fn () => $noKey->verifyPurchase('tok_1', 'pro_monthly')));

        $badKey = new GooglePayments($client, ['GOOGLE_API_SERVICE_KEY_OBJECT' => 'not-json', 'GOOGLE_PLAY_PACKAGE_NAME' => $env['GOOGLE_PLAY_PACKAGE_NAME']], static fn (): int => $nowMs);
        self::assertSame($ref['cases']['invalidServiceKey'], $this->invoke(static fn () => $badKey->verifySubscription('pro_monthly', 'tok_1')));

        $noPkg = new GooglePayments($client, ['GOOGLE_API_SERVICE_KEY_OBJECT' => $env['GOOGLE_API_SERVICE_KEY_OBJECT']], static fn (): int => $nowMs);
        self::assertSame($ref['cases']['missingPackageName'], $this->invoke(static fn () => $noPkg->verifyPurchase('tok_1', 'pro_monthly')));

        $gp = new GooglePayments($client, $env, static fn (): int => $nowMs);
        self::assertSame('google', $gp->providerName);
        self::assertSame('receipt', $gp->verifyFlow);
        self::assertSame('server-notification', $gp->notificationFlow);

        self::assertSame($ref['cases']['verifyActiveAck'], $this->invoke(static fn () => $gp->verifyPurchase('tok_active_1', 'pro_monthly')));
        self::assertSame($ref['cases']['verifyGraceAcked'], $this->invoke(static fn () => $gp->verifyPurchase('tok_grace_2', 'pro_monthly')));
        self::assertSame($ref['cases']['verifyExpired'], $this->invoke(static fn () => $gp->verifyPurchase('tok_exp_3', 'pro_monthly')));
        self::assertSame($ref['cases']['verifyOnHold'], $this->invoke(static fn () => $gp->verifyPurchase('tok_hold_4', 'pro_monthly')));

        foreach ($ref['rtdnBodies'] as $k => $body) {
            self::assertSame($ref['rtdnResults'][$k], $this->invoke(static fn () => $gp->parseNotification($body)), "google rtdn {$k}");
        }

        self::assertSame($ref['normalized'], GooglePayments::normalizeSubscription($ref['normInput'], 'pro_monthly'));

        // Verify OAuth token request + exact Android Publisher v3 URLs & methods
        self::assertCount(1 + count($ref['apiRequests']), $history);
        self::assertSame('POST', $history[0]['request']->getMethod());
        self::assertSame(GooglePayments::DEFAULT_TOKEN_URL, (string) $history[0]['request']->getUri());
        parse_str((string) $history[0]['request']->getBody(), $tokenForm);
        self::assertSame('urn:ietf:params:oauth:grant-type:jwt-bearer', $tokenForm['grant_type'] ?? null);
        self::assertIsString($tokenForm['assertion'] ?? null);
        self::assertCount(3, explode('.', $tokenForm['assertion']));

        foreach ($ref['apiRequests'] as $i => $expectedReq) {
            $sent = $history[$i + 1]['request'];
            self::assertSame($expectedReq['method'], $sent->getMethod(), "google req {$i} method");
            self::assertSame($expectedReq['url'], (string) $sent->getUri(), "google req {$i} url");
            self::assertSame('Bearer g_tok', $sent->getHeaderLine('Authorization'), "google req {$i} auth");
        }
    }

    public function test_payments_apple(): void
    {
        $ref = $this->runNode('payments-apple');
        $nowMs = (int) $ref['nowMs'];
        $env = $ref['env'];

        $fixtures = array_map(static fn (array $body): array => ['status' => 200, 'body' => $body], $ref['fixtures']);
        $history = [];
        $client = $this->mockClient($fixtures, $history);

        $noSec = new ApplePayments($client, ['APPLE_IAP_BUNDLE_ID' => $env['APPLE_IAP_BUNDLE_ID']], static fn (): int => $nowMs);
        self::assertSame($ref['cases']['missingSecret'], $this->invoke(static fn () => $noSec->verifyReceipt('rcpt', 'com.app.pro')));

        $ap = new ApplePayments($client, $env, static fn (): int => $nowMs);
        $apSandbox = new ApplePayments($client, $env + ['APPLE_ALLOW_SANDBOX_RECEIPTS' => 'true'], static fn (): int => $nowMs);
        self::assertSame('apple', $ap->providerName);
        self::assertSame('receipt', $ap->verifyFlow);
        self::assertSame('server-notification', $ap->notificationFlow);

        self::assertSame($ref['cases']['verifyActive'], $this->invoke(static fn () => $ap->verifyReceipt('rcpt_1', 'com.app.pro')));
        self::assertSame($ref['cases']['verifyRefunded'], $this->invoke(static fn () => $ap->verifyReceipt('rcpt_2', 'com.app.pro')));
        self::assertSame($ref['cases']['verifySandboxBlocked'], $this->invoke(static fn () => $ap->verifyReceipt('rcpt_3', 'com.app.pro')));
        self::assertSame($ref['cases']['verifySandboxAllowed'], $this->invoke(static fn () => $apSandbox->verifyReceipt('rcpt_4', 'com.app.pro')));
        self::assertSame($ref['cases']['verifyWrongBundle'], $this->invoke(static fn () => $ap->verifyReceipt('rcpt_5', 'com.app.pro')));
        self::assertSame($ref['cases']['v1Renew'], $this->invoke(static fn () => $ap->parseNotification([
            'notification_type' => 'DID_RENEW',
            'unified_receipt' => ['latest_receipt' => 'rcpt_v1'],
        ])));
        self::assertSame($ref['cases']['v1ForgedRefund'], $this->invoke(static fn () => $ap->parseNotification([
            'notification_type' => 'REFUND',
            'latest_receipt' => 'rcpt_v1b',
        ])));
        self::assertSame($ref['cases']['v1Test'], $this->invoke(static fn () => $ap->parseNotification(['notification_type' => 'TEST'])));

        // Verify exact verifyReceipt HTTP requests (production + sandbox retry!)
        self::assertCount(count($ref['requests']), $history);
        foreach ($ref['requests'] as $i => $expectedReq) {
            $sent = $history[$i]['request'];
            self::assertSame('POST', $sent->getMethod(), "apple req {$i}");
            self::assertSame($expectedReq['url'], (string) $sent->getUri(), "apple req {$i} url");
            self::assertSame(
                $expectedReq['body'],
                json_decode((string) $sent->getBody(), true, flags: JSON_THROW_ON_ERROR),
                "apple req {$i} body",
            );
        }

        // Real ES256 JWS x5c certificate-chain + Apple OID verification parity!
        foreach ($ref['v2Cases'] as $name => $vc) {
            $rootDer = base64_decode($vc['rootB64'], true);
            self::assertIsString($rootDer);
            self::assertSame(
                $ref['v2Results'][$name],
                $ap->parseV2Notification($vc['jws'], $rootDer),
                "apple v2 case {$name}",
            );
            // Also via parseNotification({ signedPayload })
            self::assertSame(
                $ref['v2Results'][$name],
                $ap->parseNotification(['signedPayload' => $vc['jws']], $rootDer),
                "apple parseNotification v2 case {$name}",
            );
        }

        // Status descriptions & normalization
        foreach ($ref['statuses'] as [$code, $desc]) {
            self::assertSame($desc, ApplePayments::describeAppleStatus($code));
        }
        self::assertSame($ref['normalized'], $ap->normalizeSubscription($ref['normSub'], [
            'status' => 0,
            'pending_renewal_info' => [['original_transaction_id' => 'ot1', 'auto_renew_status' => '0']],
        ]));
    }

    public function test_payments_stripe(): void
    {
        $ref = $this->runNode('payments-stripe');
        $nowMs = (int) $ref['nowMs'];
        $env = $ref['env'];

        $history = [];
        $client = $this->mockClient($ref['fixtures'], $history);

        // Missing key -> ConfigurationError
        $noKey = new StripePayments($client, null, new Payments($env), ['APP_ORIGIN' => $env['APP_ORIGIN']], static fn (): int => $nowMs);
        self::assertSame($ref['cases']['missingKey'], $this->invoke(static fn () => $noKey->verifySubscription('sub_1')));

        $storedRecord = null;
        $bonds = new Bonds;
        $bonds->bond('paymentRecords', new class($storedRecord)
        {
            /** @param array<string,mixed>|null $record */
            public function __construct(public ?array &$record) {}

            /** @return array<string,mixed>|null */
            public function findByUserId(string $userId, string $platform): ?array
            {
                return $this->record;
            }
        });

        $sp = new StripePayments($client, $bonds, new Payments($env), $env, static fn (): int => $nowMs);
        self::assertSame('stripe', $sp->providerName);
        self::assertSame('subscription', $sp->verifyFlow);
        self::assertSame('webhook', $sp->notificationFlow);

        self::assertSame($ref['cases']['verifyCheckoutSession'], $this->invoke(static fn () => $sp->verifySubscription('cs_1')));
        self::assertSame($ref['cases']['verifyPastDue'], $this->invoke(static fn () => $sp->verifySubscription('sub_past_due')));
        self::assertSame($ref['cases']['verifyExpired'], $this->invoke(static fn () => $sp->verifySubscription('sub_expired')));

        $storedRecord = null;
        self::assertSame($ref['cases']['updateNew'], $this->invoke(static fn () => $sp->updateSubscription(['userId' => 'u_s1', 'newProductId' => 'price_pro', 'quantity' => 3])));
        $storedRecord = ['data' => ['subscriptionId' => 'sub_1', 'customerId' => 'cus_1']];
        self::assertSame($ref['cases']['updateExisting'], $this->invoke(static fn () => $sp->updateSubscription(['userId' => 'u_s1', 'newProductId' => 'price_team', 'quantity' => 5])));
        $storedRecord = ['data' => ['subscriptionId' => 'sub_pd', 'customerId' => 'cus_1']];
        self::assertSame($ref['cases']['updatePastDueRefused'], $this->invoke(static fn () => $sp->updateSubscription(['userId' => 'u_s1', 'newProductId' => 'price_team'])));
        $storedRecord = ['data' => ['subscriptionId' => 'sub_1', 'customerId' => 'cus_1']];
        self::assertSame($ref['cases']['cancelExisting'], $this->invoke(static fn () => $sp->cancelSubscription(['userId' => 'u_s1'])));
        self::assertSame($ref['cases']['portalSession'], $this->invoke(static fn () => $sp->createPortalSession(['userId' => 'u_s1', 'returnUrl' => 'https://app.example/billing'])));

        self::assertSame($ref['cases']['setupIntent'], $this->invoke(static fn () => $sp->createSetupIntent(['metadata' => ['userId' => 'u_s1'], 'idempotencyKey' => 'seti_idem_1'])));
        self::assertSame($ref['cases']['getPaymentMethod'], $this->invoke(static fn () => $sp->getPaymentMethod('pm_1')));
        self::assertSame($ref['cases']['detachPaymentMethod'], $this->invoke(static fn () => $sp->detachPaymentMethod('pm_1')));
        self::assertSame($ref['cases']['reportUsageOverage'], $this->invoke(static fn () => $sp->reportUsageOverage([
            'customerId' => 'cus_1',
            'amountCents' => 450,
            'priceId' => 'price_overage',
            'subscriptionId' => 'sub_1',
            'description' => 'API overage',
            'metadata' => ['period' => '2026-01'],
            'idempotencyKey' => 'ov_1',
        ])));
        self::assertSame($ref['cases']['chargeOffSessionOk'], $this->invoke(static fn () => $sp->chargeOffSession([
            'customerId' => 'cus_1',
            'amountCents' => 1500,
            'description' => 'Top-up',
            'idempotencyKey' => 'chg_1',
        ])));
        self::assertSame($ref['cases']['chargeOffSessionDeclined'], $this->invoke(static fn () => $sp->chargeOffSession([
            'customerId' => 'cus_1',
            'amountCents' => 1500,
            'paymentMethodId' => 'pm_bad',
            'idempotencyKey' => 'chg_2',
        ])));
        self::assertSame($ref['cases']['chargeOffSessionBadAmount'], $this->invoke(static fn () => $sp->chargeOffSession([
            'customerId' => 'cus_1',
            'amountCents' => 0,
            'idempotencyKey' => 'chg_3',
        ])));

        self::assertSame($ref['cases']['connectCreateAccount'], $this->invoke(static fn () => $sp->createConnectedAccount([
            'type' => 'express',
            'country' => 'US',
            'email' => 'seller@example.com',
            'businessProfile' => ['name' => 'Seller Shop', 'productDescription' => 'Goods'],
            'metadata' => ['sellerId' => 's1'],
            'idempotencyKey' => 'acct_idem_1',
        ])));
        self::assertSame($ref['cases']['connectAccountLink'], $this->invoke(static fn () => $sp->createAccountLink([
            'accountId' => 'acct_1',
            'returnUrl' => 'https://app.example/connect/done',
            'refreshUrl' => 'https://app.example/connect/refresh',
            'type' => 'account_onboarding',
        ])));
        self::assertSame($ref['cases']['connectTransfer'], $this->invoke(static fn () => $sp->createTransfer([
            'amount' => 2000,
            'currency' => 'usd',
            'destination' => 'acct_1',
            'transferGroup' => 'order_99',
        ])));
        self::assertSame($ref['cases']['connectPayout'], $this->invoke(static fn () => $sp->createPayout([
            'accountId' => 'acct_1',
            'amount' => 1800,
            'currency' => 'usd',
            'method' => 'standard',
            'idempotencyKey' => 'po_idem_1',
        ])));
        self::assertSame($ref['cases']['connectAccountStatus'], $this->invoke(static fn () => $sp->getAccountStatus('acct_1')));

        // Verify exact Stripe HTTP requests (method, URL, auth, idempotency-key, stripe-account, form body)
        self::assertCount(count($ref['requests']), $history);
        foreach ($ref['requests'] as $i => $expectedReq) {
            $sent = $history[$i]['request'];
            self::assertSame($expectedReq['method'], $sent->getMethod(), "stripe req {$i} method");
            self::assertSame(rawurldecode($expectedReq['url']), rawurldecode((string) $sent->getUri()), "stripe req {$i} url");
            self::assertSame($expectedReq['headers']['authorization'], $sent->getHeaderLine('Authorization'), "stripe req {$i} auth");
            if (isset($expectedReq['headers']['idempotency-key']) && ! str_starts_with((string) $expectedReq['headers']['idempotency-key'], 'stripe-node-retry-')) {
                self::assertSame($expectedReq['headers']['idempotency-key'], $sent->getHeaderLine('Idempotency-Key'), "stripe req {$i} idempotency");
            }
            if (isset($expectedReq['headers']['stripe-account'])) {
                self::assertSame($expectedReq['headers']['stripe-account'], $sent->getHeaderLine('Stripe-Account'), "stripe req {$i} account");
            }
            parse_str($expectedReq['body'], $wantBody);
            parse_str((string) $sent->getBody(), $gotBody);
            self::assertEquals($wantBody, $gotBody, "stripe req {$i} body");
        }

        // Standard + Connect webhooks
        $wp = $ref['webhookPayloads'];
        self::assertSame($ref['webhookCases']['subUpdated'], $this->invoke(static fn () => $sp->handleWebhookEvent([
            'rawBody' => $wp['whSubUpdated'],
            'headers' => ['Stripe-Signature' => $wp['sigSubUpdated']],
        ])));
        self::assertSame($ref['webhookCases']['subDeleted'], $this->invoke(static fn () => $sp->handleWebhookEvent([
            'rawBody' => $wp['whSubDeleted'],
            'headers' => ['stripe-signature' => $wp['sigSubDeleted']],
        ])));
        self::assertSame($ref['webhookCases']['nonSub'], $this->invoke(static fn () => $sp->handleWebhookEvent([
            'rawBody' => $wp['whOther'],
            'headers' => ['stripe-signature' => $wp['sigOther']],
        ])));
        self::assertSame($ref['webhookCases']['badSig'], $this->invoke(static fn () => $sp->handleWebhookEvent([
            'rawBody' => $wp['whSubUpdated'],
            'headers' => ['stripe-signature' => $wp['sigBad']],
        ])));
        self::assertSame($ref['webhookCases']['connectValid'], $this->invoke(static fn () => $sp->processConnectWebhook(
            ['stripe-signature' => $wp['sigConnect'], 'stripe-account' => 'acct_1'],
            $wp['whConnect'],
        )));
        self::assertSame($ref['webhookCases']['connectMissingSig'], $this->invoke(static fn () => $sp->processConnectWebhook([], $wp['whConnect'])));
        try {
            $sp->verifyWebhookSignature($wp['whSubUpdated'], $wp['sigBad']);
            self::fail('Expected RuntimeException on bad Stripe webhook signature');
        } catch (RuntimeException $e) {
            self::assertStringContainsString('signature', strtolower($e->getMessage()));
        }
    }
}
