# frozen_string_literal: true

require 'open3'
require_relative 'support'

module Molecule
  module Providers
    module CodeSandbox
      class Docker
        # Host disk, inode, and memory capacity measurement for local Docker daemons.
        module Capacity
          DEFAULT_ROOT_DIR = '/var/lib/docker'
          REMOTE_DETAIL = 'The Docker daemon is reached over a TCP endpoint, so this process cannot measure the ' \
                          'storage or memory the daemon actually writes to. No headroom is reported rather than ' \
                          "reporting this machine's numbers for a different machine."

          module_function

          def measure_docker_capacity(ctx)
            return { admits: nil, detail: REMOTE_DETAIL, headroom: {} } unless daemon_local?(ctx)

            notes = []
            headroom = {}
            root_dir = resolve_root_dir(ctx, notes)
            measure_storage(ctx, root_dir, headroom, notes)
            measure_memory(ctx, headroom, notes)
            { admits: nil, detail: format_detail(root_dir, notes), headroom: }
          end

          def daemon_local?(ctx)
            val = Support.fetch_key(ctx, :daemonIsLocal)
            val.nil? ? Support.fetch_key(ctx, :daemon_is_local) : val
          end

          def resolve_root_dir(ctx, notes)
            info = Support.invoke_request(Support.fetch_key(ctx, :request), '/info')
            dir = Support.fetch_key(info, :DockerRootDir)
            dir && !dir.empty? ? dir : DEFAULT_ROOT_DIR
          rescue StandardError => e
            Support.log_event(ctx, :warn, 'Could not read DockerRootDir from the daemon — assuming the default',
                              { error: e })
            notes << "could not read the daemon's storage root, assumed #{DEFAULT_ROOT_DIR}"
            DEFAULT_ROOT_DIR
          end

          def measure_storage(ctx, root_dir, headroom, notes)
            stats = Support.fetch_key(ctx, :statfs).call(root_dir)
            bavail = Support.fetch_key(stats, :bavail).to_i
            bsize = Support.fetch_key(stats, :bsize).to_i
            ffree = Support.fetch_key(stats, :ffree).to_i
            headroom[:diskBytes] = bavail * bsize
            headroom[:inodes] = ffree if ffree.positive?
          rescue StandardError => e
            Support.log_event(ctx, :warn, 'Could not measure free space on the daemon storage root',
                              { rootDir: root_dir, error: e })
            notes << "free space on #{root_dir} is unmeasurable"
          end

          def measure_memory(ctx, headroom, notes)
            reader = Support.opt(ctx, :availableMemoryBytes, :available_memory_bytes)
            memory_bytes = reader&.call
            if memory_bytes.nil?
              notes << 'available memory is unreadable on this platform'
            else
              headroom[:memoryBytes] = memory_bytes
            end
          end

          def format_detail(root_dir, notes)
            base = "Measured the host backing the local Docker daemon (#{root_dir})"
            notes.empty? ? "#{base}." : "#{base}; #{notes.join('; ')}."
          end

          def default_statfs(path)
            out, status = Open3.capture2('stat', '-f', '-c', '%s %a %d', '--', path)
            raise Errno::ENOENT, path unless status.success?

            bsize, bavail, ffree = out.strip.split.map(&:to_i)
            { bsize:, bavail:, ffree: }
          end

          def default_available_memory_bytes(filesystem: nil)
            text = read_meminfo(filesystem)
            return nil unless text

            extract_mem_kb(text, 'MemAvailable') || extract_mem_kb(text, 'MemFree')
          end

          def read_meminfo(filesystem)
            return filesystem[:read_file].call('/proc/meminfo') if filesystem.is_a?(Hash) && filesystem[:read_file]
            return filesystem.read_file('/proc/meminfo') if filesystem.respond_to?(:read_file)

            File.read('/proc/meminfo')
          rescue StandardError
            nil
          end

          def extract_mem_kb(text, field)
            match = /^#{field}:\s+(\d+)\s+kB/.match(text)
            return nil unless match

            kb = match[1].to_i
            kb.positive? ? kb * 1024 : nil
          end
        end
      end
    end
  end
end
