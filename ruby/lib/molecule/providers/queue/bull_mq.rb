# frozen_string_literal: true

require 'json'
require 'msgpack'

module Molecule
  module Providers
    # Invoke BullMQ's own atomic Redis scripts. Jobs remain consumable by existing Node workers.
    module BullMq
      SCRIPTS = JSON.parse(File.read(File.expand_path('../../../../data/bullmq.json', __dir__))).fetch('scripts')
      STANDARD = %w[wait paused meta id completed delayed active events marker].freeze
      DELAYED = %w[marker meta id delayed completed events].freeze
      WORK = %w[wait active prioritized events stalled limiter delayed paused meta pc].freeze
      STALLED = %w[stalled wait active stalled-check meta paused marker events repeat].freeze
      LOCK_MS = 30_000

      private

      def run(script, keys, *args)
        command = SCRIPTS.fetch(script)
        names = keys.map { |key| @prefix + key }
        @redis.evalsha(Digest::SHA1.hexdigest(command), keys: names, argv: args)
      rescue Redis::CommandError => e
        raise unless e.message.start_with?('NOSCRIPT')

        @redis.eval(command, keys: names, argv: args)
      end

      def timestamp = (Time.now.to_r * 1000).to_i

      def enqueue(id, data, delay)
        args = [@prefix, id, 'message', timestamp, nil, nil, nil, nil, nil].to_msgpack
        opts = { jobId: id, delay:, attempts: 3, backoff: { type: 'exponential', delay: 1000 } }.to_msgpack
        script, keys = delay.positive? ? ['addDelayedJob', DELAYED] : ['addStandardJob', STANDARD]
        run(script, keys, args, data, opts)
      end

      def remove(id)
        result = run('removeJob', [id, 'repeat'], id, 1, @prefix)
        raise "Job #{id} is locked by a worker" if result.zero?
      end

      def acquire(token)
        opts = { token:, lockDuration: LOCK_MS }.to_msgpack
        fields, id = run('moveToActive', WORK + ['marker'], @prefix, timestamp, opts)
        [id, fields] if fields.is_a?(Array)
      end

      def retry_later(id, token, attempt)
        keys = ['marker', 'active', 'prioritized', 'delayed', id] + %w[events meta stalled wait limiter paused pc]
        run('moveToDelayed', keys, @prefix, timestamp, id, token, 1000 * (2**(attempt - 1)), 0, '', 0, '')
      end

      def finish(id, token, error)
        target = error ? 'failed' : 'completed'
        field = error ? 'failedReason' : 'returnvalue'
        keys = WORK + [target, id, "metrics:#{target}", 'marker']
        opts = { token:, keepJobs: { count: -1 }, lockDuration: LOCK_MS, attempts: 3, maxMetricsSize: '' }.to_msgpack
        result = run('moveToFinished', keys, id, timestamp, field, error || 'null', target, 0, @prefix, opts, '')
        raise "Lost queue lease for #{id}" if result.is_a?(Integer) && result.negative?
      end
    end
  end
end
