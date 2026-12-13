# frozen_string_literal: true

require_relative 'device_service'
require_relative 'device_update'

module Molecule
  # A device id never grants access without its owning user's session.
  class DevicesController < BaseController
    MESSAGES = Locales.load('device').fetch('en')
    skip_before_action :authenticate, only: :push_key
    before_action :load_device, only: %i[show update destroy]

    def index
      render json: service.query(@user.id, @device.id, request.query_parameters)
    rescue ArgumentError, ActiveRecord::ActiveRecordError
      refuse('badRequest', 400)
    end

    def show
      render json: { props: @target.public_fields }
    end

    def update
      patch = DeviceUpdate.new(request.request_parameters)
      @target.update!(patch.attributes.merge(updated_at: Time.now.utc))
      track_push(patch.props)
      render json: { props: patch.props.merge(updatedAt: @target.updated_at.iso8601(3)) }
    rescue ArgumentError, ActiveRecord::ActiveRecordError
      refuse('badRequest', 400)
    end

    def destroy
      @target.destroy!
      service.revoked(@target.id)
      service.track('device.deleted', @target.id)
      render json: { props: { id: @target.id } }
    rescue ActiveRecord::ActiveRecordError
      refuse('badRequest', 400)
    end

    def push_key
      push = Bond.get('push-notifications')
      return refuse('pushNotConfigured', 404) unless push.respond_to?(:public_key)

      key = push.respond_to?(:fetch_public_key) ? push.fetch_public_key : push.public_key
      return refuse('pushNotConfigured', 503) if key.blank?

      render json: { publicKey: key }
    rescue StandardError
      refuse('pushNotConfigured', 503)
    end

    private

    def service = device_service

    def load_device
      @target = service.owned(@user.id, params[:id])
      return if @target

      render json: { error: 'Unauthorized.', errorKey: 'resource.error.unauthorized' }, status: :unauthorized
    end

    def track_push(props)
      return unless props.key?(:pushSubscription) || props.key?(:hasPushSubscription)

      service.track('device.push_subscribed', @target.id, **props.slice(:hasPushSubscription))
    end

    def refuse(key, status)
      code = "device.error.#{key}"
      render json: { error: MESSAGES.fetch(code), errorKey: code }, status:
    end
  end
end
