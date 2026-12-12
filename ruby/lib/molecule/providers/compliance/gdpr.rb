# frozen_string_literal: true

require 'securerandom'

module Molecule
  module Providers
    module Compliance
      # Helpers for data collector execution, status derivation, and consent pruning.
      module GdprHelpers
        ALL_CATEGORIES = %w[profile activity preferences communications billing analytics content
                            authentication].freeze
        DEFAULT_LEGAL_CATEGORIES = %w[billing].freeze

        module_function

        def collect_user_data(collectors, user_id, target_categories)
          collectors.each_with_object({}) do |collector, data|
            category = collector_category(collector)
            next unless target_categories.include?(category)

            data[category] = invoke_collector(collector, :collect, user_id)
          end
        end

        def erase_category?(collectors, category, user_id)
          erased = false
          collectors.each do |collector|
            next unless collector_category(collector) == category && deletable?(collector)

            invoke_collector(collector, :delete, user_id)
            erased = true
          end
          erased
        end

        def derive_status(deleted, retained, skipped)
          return status_when_none_deleted(retained, skipped) if deleted.empty?

          skipped.empty? ? 'completed' : 'partial'
        end

        def status_when_none_deleted(retained, skipped)
          return 'failed' unless skipped.empty?
          return 'partial' unless retained.empty?

          'completed'
        end

        def prune_consents(consent_store, user_id, erasure_requested, retained_categories)
          return unless erasure_requested.include?('profile') || erasure_requested.include?('preferences')

          consents = consent_store[user_id]
          return unless consents

          kept = consents.select { |entry| !retained_categories.empty? && entry[:legalBasis] == 'legal_obligation' }
          kept.empty? ? consent_store.delete(user_id) : consent_store[user_id] = kept
        end

        def collector_category(collector)
          collector.is_a?(Hash) ? (collector[:category] || collector['category']) : collector.category
        end

        def deletable?(collector)
          return !(collector[:delete] || collector['delete']).nil? if collector.is_a?(Hash)

          collector.respond_to?(:delete)
        end

        def invoke_collector(collector, method_name, user_id)
          return collector.public_send(method_name, user_id) unless collector.is_a?(Hash)

          (collector[method_name] || collector[method_name.to_s]).call(user_id)
        end

        def generate_id
          "#{(Time.now.to_f * 1000).to_i.to_s(36)}-#{SecureRandom.alphanumeric(8).downcase}"
        end

        def fetch(hash, snake, camel = nil)
          return hash[camel] if camel && hash.key?(camel)
          return hash[camel.to_s] if camel && hash.key?(camel.to_s)

          hash.key?(snake) ? hash[snake] : hash[snake.to_s]
        end
      end

      # GDPR Article 15-20 compliance provider with consent, export, erasure, and processing logs.
      class Gdpr
        def initialize(**config)
          @categories = config[:categories] || GdprHelpers::ALL_CATEGORIES.dup
          @legal_categories = GdprHelpers.fetch(config, :legal_obligation_categories, :legalObligationCategories) ||
                              GdprHelpers::DEFAULT_LEGAL_CATEGORIES.dup
          @default_legal_basis = GdprHelpers.fetch(config, :default_legal_basis, :defaultLegalBasis) || 'consent'
          @collectors = GdprHelpers.fetch(config, :data_collectors, :dataCollectors) || []
          @consent_store = {}
          @processing_log_store = {}
          @deletion_store = {}
        end

        def export_user_data(user_id, format = nil)
          target_categories = @categories.select { |cat| GdprHelpers::ALL_CATEGORIES.include?(cat) }
          data = GdprHelpers.collect_user_data(@collectors, user_id, target_categories)
          consents = @consent_store[user_id]
          data['consents'] = consents if consents
          record_processing(user_id, 'data_export', 'profile')
          { userId: user_id, exportedAt: Time.now.utc, format: format || 'json', data:, categories: target_categories }
        end

        def delete_user_data(user_id, options = nil)
          opts = options || {}
          requested = GdprHelpers.fetch(opts, :categories) || @categories.dup
          retain_legal = retain_legal?(opts)
          buckets = partition_erasure(user_id, requested, retain_legal)
          finalize_deletion(user_id, buckets)
        end

        def get_consent(user_id)
          consents = @consent_store[user_id] || []
          updated_at = consents.empty? ? Time.now.utc : consents.map { |entry| entry[:updatedAt] }.max
          { userId: user_id, consents:, updatedAt: updated_at }
        end

        def set_consent(user_id, consent)
          entry = build_consent_entry(consent)
          upsert_consent(user_id, entry)
          record_processing(user_id, entry[:granted] ? 'consent_granted' : 'consent_revoked', 'preferences')
          nil
        end

        def get_data_processing_log(user_id) = @processing_log_store[user_id] || []

        private

        def retain_legal?(opts)
          GdprHelpers.fetch(opts, :retain_legal_obligations, :retainLegalObligations) != false
        end

        def partition_erasure(user_id, requested, retain_legal)
          buckets = { deleted: [], retained: [], skipped: [] }
          requested.each { |category| classify_category(buckets, user_id, category, retain_legal) }
          buckets
        end

        def classify_category(buckets, user_id, category, retain_legal)
          return buckets[:retained] << category if retain_legal && @legal_categories.include?(category)

          erased = GdprHelpers.erase_category?(@collectors, category, user_id)
          (erased ? buckets[:deleted] : buckets[:skipped]) << category
        end

        def finalize_deletion(user_id, buckets)
          status = GdprHelpers.derive_status(buckets[:deleted], buckets[:retained], buckets[:skipped])
          record_processing(user_id, 'data_deletion', buckets[:deleted].first) unless buckets[:deleted].empty?
          result = build_deletion_result(user_id, status, buckets)
          @deletion_store[user_id] = result
          GdprHelpers.prune_consents(@consent_store, user_id, buckets[:deleted] + buckets[:skipped], buckets[:retained])
          result
        end

        def build_deletion_result(user_id, status, buckets)
          result = { userId: user_id, status:, deletedCategories: buckets[:deleted],
                     retainedCategories: buckets[:retained], requestedAt: Time.now.utc }
          result[:completedAt] = Time.now.utc unless status == 'failed'
          result
        end

        def build_consent_entry(consent)
          legal_basis = GdprHelpers.fetch(consent, :legal_basis, :legalBasis)
          entry = { purpose: GdprHelpers.fetch(consent, :purpose),
                    granted: GdprHelpers.fetch(consent, :granted),
                    updatedAt: Time.now.utc }
          entry[:legalBasis] = legal_basis unless legal_basis.nil?
          entry
        end

        def upsert_consent(user_id, entry)
          consents = (@consent_store[user_id] ||= [])
          index = consents.index { |existing| existing[:purpose] == entry[:purpose] }
          index ? consents[index] = entry : consents << entry
        end

        def record_processing(user_id, activity, category)
          entries = (@processing_log_store[user_id] ||= [])
          entries << { id: GdprHelpers.generate_id, userId: user_id, activity:, category:,
                       legalBasis: @default_legal_basis, processor: 'gdpr-compliance-provider',
                       timestamp: Time.now.utc }
        end
      end
    end
  end
end
