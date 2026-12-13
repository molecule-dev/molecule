# frozen_string_literal: true

require_relative 'delivery'

module Molecule
  module Providers
    module Hooks
      # HTTP delivery runs in parallel per registration and logs each attempt.
      class Provider
        def initialize(transport: Transport.new, **config)
          @transport = transport
          @timeout = config.fetch(:timeout, 30_000)
          @signature = config.fetch(:signatureHeader, 'x-webhook-signature')
          @retries = config.fetch(:retryCount, 3)
          @delay = config.fetch(:retryDelay, 1000)
          @lock = Mutex.new
          @hooks = {}
          @logs = {}
        end

        def register(url, events, options = nil)
          hook = Registration.new(url, events, options || {}, @retries)
          @lock.synchronize { @hooks[hook.id] = hook }
          hook.details
        end

        def unregister(id)
          @lock.synchronize { @hooks.delete(id) } || raise(%(Webhook "#{id}" does not exist.))
          nil
        end

        def list = @lock.synchronize { @hooks.values.map(&:details) }

        def dispatch(event, payload)
          targets(event).map do |hook|
            Thread.new { deliver(hook, event, payload) }
          end.map(&:value)
        end

        def get_delivery_log(id, options = nil)
          options ||= {}
          rows = @lock.synchronize { @logs.values.select { |entry| entry[:webhookId] == id } }
          offset = options.fetch(:offset, 0)
          rows.sort_by { |row| -row[:createdAt].to_r }[offset, options.fetch(:limit, 50)] || []
        end

        def retry(id)
          attempt(original(id))
        end

        private

        def original(id)
          @lock.synchronize do
            row = @logs[id] || raise(%(Delivery "#{id}" does not exist.))
            hook = @hooks[row[:webhookId]] || raise(%(Webhook "#{row[:webhookId]}" no longer exists.))
            Delivery.new(hook, row[:event], row[:payload], row[:deliveryKey])
          end
        end

        def targets(event) = @lock.synchronize { @hooks.values.select { |hook| hook.events.include?(event) } }

        def deliver(hook, event, payload)
          key = SecureRandom.uuid
          result = attempt(Delivery.new(hook, event, payload, key))
          hook.retries.times do
            break if result[:success]

            sleep(@delay.fdiv(1000))
            result = attempt(Delivery.new(hook, event, payload, key))
          end
          result
        end

        def save(job, result)
          @lock.synchronize { @logs[job.id] = job.record(result) }
          result
        end

        def attempt(job) = save(job, send_request(job))

        def send_request(job)
          body = JSON.generate(job.payload)
          headers = job.webhook.headers(job.event, job.key, @signature, body)
          started = now
          status = post(job.webhook.url, body, headers)
          job.result(status, now - started)
        end

        def now = Process.clock_gettime(Process::CLOCK_MONOTONIC, :millisecond)

        def post(url, body, headers)
          @transport.call(url, body, headers, @timeout)
        rescue StandardError
          0
        end
      end
    end
  end
end
