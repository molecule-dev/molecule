# frozen_string_literal: true

require_relative 'extra_ai_factories'
require_relative 'extra_infra_factories'

module Molecule
  module Providers
    # Lazy factories for deployment, hosting, scheduling, payments, realtime, and sandbox adapters.
    module ExtraFactories
      def self.lazy(path, &block)
        lambda do
          require_relative path
          block.call
        end
      end

      CLOUD_FACTORIES = {
        'model-hosting-cloud-run' => [:'model-hosting', lazy('model_hosting/cloud_run') { ModelHosting::CloudRun.new }],
        'model-hosting-docker' => [:'model-hosting', lazy('model_hosting/docker') { ModelHosting::Docker.new }],
        'model-hosting-koyeb' => [:'model-hosting', lazy('model_hosting/koyeb') { ModelHosting::Koyeb.new }],
        'model-hosting-modal' => [:'model-hosting', lazy('model_hosting/modal') { ModelHosting::Modal.new }],
        'model-hosting-runpod' => [:'model-hosting', lazy('model_hosting/runpod') { ModelHosting::RunPod.new }],
        'deploy-rollout-default' => [:'deploy-rollout', lazy('deploy/rollout_default') { Deploy::RolloutDefault.new }],
        'deploy-target-s3' => [:'deploy-target', lazy('deploy/s3_target') { Deploy::S3Target.new }],
        'scheduler-cloudflare' => [:scheduler, lazy('scheduler/cloudflare') { Scheduler::Cloudflare.new }],
        'scheduler-default' => [:scheduler, lazy('scheduler/default') { Scheduler::Default.new }],
        'scheduler-postgresql' => [:scheduler, lazy('scheduler/postgresql') { Scheduler::Postgresql.new }],
        'cron-bullmq' => [:cron, lazy('cron/bullmq') { Cron::Bullmq.new }],
        'cron-node-cron' => [:cron, lazy('cron/node_cron') { Cron::NodeCron.new }],
        'payments-apple' => [:payments, lazy('payments/apple') { Payments::Apple.new }],
        'payments-google' => [:payments, lazy('payments/google') { Payments::Google.new }],
        'payments-paypal' => [:payments, lazy('payments/paypal') { Payments::PayPal.new }],
        'payments-revenuecat' => [:payments, lazy('payments/revenuecat') { Payments::RevenueCat.new }],
        'payments-stripe' => [:payments, lazy('payments/stripe') { Payments::Stripe.new }],
        'kyc-stripe-identity' => [:kyc, lazy('kyc/stripe_identity') { Kyc::StripeIdentity.new }],
        'esign-hellosign' => [:esign, lazy('esign/hellosign') { Esign::HelloSign.new }],
        'push-notifications-fcm' => [:'push-notifications', lazy('push/fcm') { Push::Fcm.new }],
        'push-notifications-web-push' => [:'push-notifications', lazy('push/web_push') { Push::WebPush.new }],
        'error-tracking-sentry' => [:'error-tracking', lazy('error_tracking/sentry') { ErrorTracking::Sentry.new }],
        'realtime-socketio' => [:realtime, lazy('realtime/socketio') { Realtime::Socketio.create_provider }],
        'realtime-sse' => [:realtime, lazy('realtime/sse') { Realtime::Sse.create_provider }],
        'realtime-ws' => [:realtime, lazy('realtime/ws') { Realtime::Ws.create_provider }],
        'realtime-yjs' => [:realtime, lazy('realtime/yjs') { Realtime::Yjs.create_provider }],
        'code-sandbox-docker' => [:'code-sandbox', lazy('code_sandbox/docker') { CodeSandbox::Docker.provider }],
        'code-sandbox-e2b' => [:'code-sandbox', lazy('code_sandbox/e2b') { CodeSandbox::E2B.provider }],
        'code-sandbox-flyio' => [:'code-sandbox', lazy('code_sandbox/flyio') { CodeSandbox::Flyio.provider }],
        'code-sandbox-flyio-sprites' => [:'code-sandbox',
                                         lazy('code_sandbox/flyio_sprites') { CodeSandbox::FlyioSprites.provider }],
        'staging-docker-compose' => [:staging, lazy('staging/docker_compose') { Staging::DockerCompose.provider }],
        'process-lifecycle-express' => [:'process-lifecycle',
                                        lazy('lifecycle/express') { Lifecycle::Express.provider }]
      }.freeze

      FACTORIES = { **ExtraAiFactories::FACTORIES, **ExtraInfraFactories::FACTORIES, **CLOUD_FACTORIES }.freeze
    end
  end
end
