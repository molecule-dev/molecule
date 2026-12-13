# frozen_string_literal: true

module Molecule
  module Utilities
    module VideoRender
      # In-memory job status store backed by a Hash.
      class MemoryJobStore
        def initialize
          @data = {}
          @mutex = Mutex.new
        end

        def get(job_id)
          @mutex.synchronize { @data[job_id] }
        end

        def set(job_id, status)
          @mutex.synchronize { @data[job_id] = status }
          nil
        end

        def patch(job_id, partial)
          @mutex.synchronize do
            base = @data[job_id] || { status: 'queued' }
            @data[job_id] = base.merge(partial)
          end
        end

        def delete(job_id)
          @mutex.synchronize { @data.delete(job_id) }
          nil
        end
      end

      # Pluggable job-status store and per-job status write serializer.
      module JobStore
        TERMINAL = %w[completed failed cancelled].freeze
        @active_store = MemoryJobStore.new
        @lock_table_mutex = Mutex.new
        @locks_by_store = {}.compare_by_identity

        class << self
          def create_memory_job_store = MemoryJobStore.new
          def job_store = @active_store

          def job_store=(store)
            @active_store = store || create_memory_job_store
          end

          def terminal?(status)
            TERMINAL.include?(status[:status])
          end

          def with_job_status(store, job_id, &)
            mutex = lock_for(store, job_id)
            mutex.synchronize(&)
          end

          private

          def lock_for(store, job_id)
            @lock_table_mutex.synchronize do
              per_store = (@locks_by_store[store] ||= {})
              per_store[job_id] ||= Mutex.new
            end
          end
        end
      end
    end
  end
end
