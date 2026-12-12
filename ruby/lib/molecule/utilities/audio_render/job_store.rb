# frozen_string_literal: true

module Molecule
  module Utilities
    module AudioRender
      # Default in-memory AudioJobStore backed by a Hash.
      class InMemoryAudioJobStore
        def initialize
          @jobs = {}
          @mutex = Mutex.new
        end

        def register(job)
          @mutex.synchronize { @jobs[job[:id]] = job }
          nil
        end

        def get(job_id)
          @mutex.synchronize { @jobs[job_id] }
        end

        def update(job_id, patch)
          @mutex.synchronize do
            job = @jobs[job_id]
            return nil unless job

            job.merge!(patch)
          end
        end

        def reset
          @mutex.synchronize { @jobs.clear }
          nil
        end

        def ids
          @mutex.synchronize { @jobs.keys }
        end

        def remove(job_id)
          @mutex.synchronize { @jobs.delete(job_id) }
          nil
        end
      end

      # Pluggable job-status registry for audio render jobs.
      module JobStore
        @active_store = InMemoryAudioJobStore.new

        class << self
          def create_in_memory_audio_job_store = InMemoryAudioJobStore.new
          def audio_job_store = @active_store

          def audio_job_store=(store)
            @active_store = store || create_in_memory_audio_job_store
          end

          def register_job(job) = @active_store.register(job)
          def get_job(job_id) = @active_store.get(job_id)
          def update_job(job_id, patch) = @active_store.update(job_id, patch)
          def reset_job_store = @active_store.reset
          def list_job_ids = @active_store.ids
        end
      end
    end
  end
end
