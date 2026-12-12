# frozen_string_literal: true

require 'json'
require 'time'
require_relative '../../registries/paracrine'

module Molecule
  module Providers
    module Paracrine
      # Validation helpers for paracrine agent IDs, message IDs, and legacy JSON messages.
      module Validation
        MESSAGE_ID_RE = /\A[A-Za-z0-9][A-Za-z0-9-]{0,127}\z/

        module_function

        def assert_agent_id(value, role)
          return value if Molecule::Paracrine.agent_id?(value)

          raise "Invalid paracrine #{role} id: #{JSON.generate(value)} — ids are flat " \
                '[A-Za-z0-9_.:@-] strings (a path here would retarget the mailbox, so ' \
                'malformed ids are refused, not sanitized).'
        end

        def assert_message_id(value)
          return if value.is_a?(String) && MESSAGE_ID_RE.match?(value)

          raise "Invalid paracrine message id: #{JSON.generate(value)}"
        end

        def parse_timestamp_ms(value)
          return nil unless value.is_a?(String)

          (Time.iso8601(value).to_f * 1000).round
        rescue ArgumentError
          parse_fallback_ms(value)
        end

        def parse_fallback_ms(value)
          return nil unless /\d{4}/.match?(value)

          (Time.parse(value).to_f * 1000).round
        rescue ArgumentError
          nil
        end

        def legacy_message(value)
          return nil unless value.is_a?(Hash)
          return nil unless valid_legacy_fields?(value)

          build_legacy_message(value)
        end

        def valid_legacy_fields?(candidate)
          valid_legacy_ids?(candidate) &&
            candidate['body'].is_a?(String) &&
            valid_legacy_sent_at?(candidate['sentAt']) &&
            valid_legacy_optionals?(candidate)
        end

        def valid_legacy_ids?(candidate)
          candidate['id'].is_a?(String) && MESSAGE_ID_RE.match?(candidate['id']) &&
            Molecule::Paracrine.agent_id?(candidate['from']) &&
            valid_recipient?(candidate['to'])
        end

        def valid_recipient?(target)
          target == Molecule::Paracrine::BROADCAST || Molecule::Paracrine.agent_id?(target)
        end

        def valid_legacy_sent_at?(sent_at)
          sent_at.is_a?(String) && sent_at.length <= 32 && !parse_timestamp_ms(sent_at).nil?
        end

        def valid_legacy_optionals?(candidate)
          (!candidate.key?('subject') || candidate['subject'].is_a?(String)) &&
            (!candidate.key?('threadId') || candidate['threadId'].is_a?(String))
        end

        def build_legacy_message(candidate)
          msg = { id: candidate['id'], from: candidate['from'], to: candidate['to'],
                  body: candidate['body'], sentAt: candidate['sentAt'] }
          msg[:subject] = candidate['subject'] unless candidate['subject'].nil?
          msg[:threadId] = candidate['threadId'] unless candidate['threadId'].nil?
          msg
        end
      end
    end
  end
end
