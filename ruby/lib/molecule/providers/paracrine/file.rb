# frozen_string_literal: true

require_relative 'database'
require_relative 'validation'

module Molecule
  module Providers
    module Paracrine
      # Input normalization and claim validation helpers for FileStore.
      module InputNormalizer
        module_function

        def send_input(input)
          { from: fetch(input, :from), to: fetch(input, :to), body: fetch(input, :body),
            subject: fetch(input, :subject), thread_id: fetch(input, :threadId, :thread_id) }
        end

        def query_input(query)
          { for: fetch(query, :for), since: fetch(query, :since),
            unread_only: fetch(query, :unreadOnly, :unread_only) == true,
            subject_prefix: fetch(query, :subjectPrefix, :subject_prefix) }
        end

        def claim_options(opts, since)
          raw_limit = fetch(opts, :limit)
          limit = raw_limit.is_a?(Numeric) && raw_limit.to_f.finite? ? raw_limit : 5
          raw_lease = fetch(opts, :leaseMs, :lease_ms)
          lease_ms = raw_lease.is_a?(Numeric) && raw_lease.to_f.finite? && raw_lease >= 0 ? raw_lease : 30_000
          { since:, limit:, lease_ms: }
        end

        def validate_instant!(value, message)
          return if value.nil?

          raise message if Validation.parse_timestamp_ms(value).nil?
        end

        def validate_claims!(claims)
          claims.each do |claim|
            Validation.assert_message_id(fetch(claim, :messageId, :message_id))
            Validation.assert_agent_id(fetch(claim, :recipientId, :recipient_id), 'mailbox')
          end
        end

        def fetch(hash, first, second = nil)
          return hash[first] if hash.key?(first)
          return hash[first.to_s] if hash.key?(first.to_s)
          return hash[second] if second && hash.key?(second)

          second ? hash[second.to_s] : nil
        end
      end

      # SQLite-backed file store provider for @molecule/api-paracrine-file.
      class FileStore
        def self.resolve_root(config)
          config[:root_dir] || config[:rootDir] ||
            ENV.fetch('PARACRINE_DIR', nil) ||
            File.join(Dir.home, '.agents', 'paracrine')
        end

        def initialize(**config)
          @database = Database.new(self.class.resolve_root(config))
          @database.import_legacy
        rescue StandardError
          @database&.close
          raise
        end

        def name = 'file'

        def send(input)
          normalized = InputNormalizer.send_input(input)
          Validation.assert_agent_id(normalized[:from], 'sender')
          recipient = normalized[:to]
          Validation.assert_agent_id(recipient, 'recipient') unless recipient == Molecule::Paracrine::BROADCAST
          @database.insert_message(normalized)
        end

        def pending(recipient)
          Validation.assert_agent_id(recipient, 'mailbox')
          @database.register(recipient)
          @database.pending(recipient)
        end

        def receive(query)
          normalized = InputNormalizer.query_input(query)
          Validation.assert_agent_id(normalized[:for], 'mailbox')
          since = normalized[:since]
          InputNormalizer.validate_instant!(since, "Invalid paracrine 'since' instant: #{JSON.generate(since)}")
          @database.register(normalized[:for])
          @database.receive(normalized)
        end

        def ack(message_id, by)
          Validation.assert_agent_id(by, 'reader')
          Validation.assert_message_id(message_id)
          @database.acknowledge(message_id, by)
          nil
        end

        def reads(message_id)
          Validation.assert_message_id(message_id)
          @database.reads(message_id)
        end

        def purge(options)
          before = InputNormalizer.fetch(options, :before)
          before_ms = Validation.parse_timestamp_ms(before)
          raise "Invalid paracrine purge 'before' instant: #{JSON.generate(before)}" if before_ms.nil?

          include_receipts = InputNormalizer.fetch(options, :includeReceipts, :include_receipts) == true
          @database.purge(before_ms, include_receipts)
        end

        def claim_pending(recipient, options = nil)
          opts = options || {}
          Validation.assert_agent_id(recipient, 'mailbox')
          since = InputNormalizer.fetch(opts, :since)
          InputNormalizer.validate_instant!(since, 'Invalid paracrine since instant')
          @database.register(recipient)
          @database.claim_pending(recipient, InputNormalizer.claim_options(opts, since))
        end

        def acknowledge_claims(claims, by)
          Validation.assert_agent_id(by, 'reader')
          InputNormalizer.validate_claims!(claims)
          @database.acknowledge_claims(claims)
          nil
        end

        def release_claims(claims)
          InputNormalizer.validate_claims!(claims)
          @database.release_claims(claims)
          nil
        end

        def status = { unreadableLegacyFiles: @database.unreadable_legacy_files }
        def close = @database.close
      end
    end
  end
end
