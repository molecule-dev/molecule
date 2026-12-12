# frozen_string_literal: true

require_relative '../interface'

module Molecule
  # Verify deployment requirements locally before issuing a provider request.
  module ModelHosting
    extend NamedInterface

    configure_interface 'model-hosting',
                        missing: 'Model hosting provider not configured. Bond a model-hosting provider ' \
                                 '(Cloud Run, Modal, RunPod, Koyeb or Docker) first.'
    ENDPOINT_NAME = /\A[a-z][a-z0-9-]{0,48}[a-z0-9]\z/ unless const_defined?(:ENDPOINT_NAME, false)

    def self.assert_deployable(spec, capabilities, provider_name)
      Deployment.new(spec, capabilities, provider_name).validate
    end

    # Validation order is part of the deployment contract.
    class Deployment
      def initialize(spec, capabilities, provider_name)
        @spec = spec
        @capabilities = capabilities
        @provider_name = provider_name
      end

      def validate
        endpoint
        scaling
        accelerator
        access
      end

      private

      def reject(reason)
        raise ArgumentError, "model-hosting (#{@provider_name}): #{reason}"
      end

      def endpoint
        name = @spec[:name]
        unless ENDPOINT_NAME.match?(name)
          reject(%(name "#{name}" must be 2–50 lowercase letters, digits or "-", starting with a letter))
        end
        reject('image is required') if @spec[:image].to_s.strip.empty?
        port = @spec[:port]
        reject("port #{port} is not a valid port") unless port.is_a?(Integer) && port.between?(1, 65_535)
        reject('healthPath must start with "/"') unless @spec[:healthPath].to_s.start_with?('/')
      end

      def scaling
        limits = @spec.fetch(:scaling)
        low = limits[:minInstances]
        high = limits[:maxInstances]
        reject('scaling.minInstances must be ≥ 0') unless low.is_a?(Integer) && low >= 0
        reject('scaling.maxInstances must be ≥ 1 and ≥ minInstances') unless high.is_a?(Integer) && high >= [1, low].max
        check_timeout(low, limits[:idleTimeoutSeconds])
      end

      def check_timeout(low, idle)
        if low.zero? && !@capabilities[:scaleToZero]
          reject('this provider cannot scale to zero — set scaling.minInstances ≥ 1')
        end
        min, max = @capabilities.fetch(:idleTimeoutRange)
        return if idle.between?(min, max)

        reject("scaling.idleTimeoutSeconds must be between #{min} and #{max} here")
      end

      def accelerator
        hardware = @spec.fetch(:accelerator)
        supported = @capabilities.fetch(:accelerators)
        case hardware[:kind]
        when 'cpu'
          reject('this provider has no CPU-only instances — ask for a GPU') unless supported.include?('cpu')
        when 'gpu'
          reject('accelerator.minVramGb must be > 0') unless hardware[:minVramGb].to_f.positive?
          reject('this provider has no GPUs') if supported.all?('cpu')
        end
      end

      def access
        return unless @spec[:access] == 'private' && !@capabilities[:platformAuth] && !@spec[:serverEnforcesAuth]

        reject('access "private" needs serverEnforcesAuth: true here — this provider has no endpoint auth ' \
               'of its own, so the model server must check a key you pass in secretEnv')
      end
    end
  end
end
