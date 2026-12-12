# frozen_string_literal: true

module Molecule
  # Operations on devices owned by one account, with per-device and bulk revocation notifications.
  class DeviceService
    SORT = { 'createdAt' => :created_at, 'updatedAt' => :updated_at }.freeze

    def initialize
      @listeners = Set.new
      @lock = Mutex.new
    end

    def on_revoked(&listener)
      @lock.synchronize { @listeners.add(listener) }
      -> { @lock.synchronize { @listeners.delete(listener) } }
    end

    def revoked(id)
      @lock.synchronize { @listeners.to_a }.each { |listener| listener.call(id) }
    end

    def create_or_update(user_id, name)
      device = devices.find_or_initialize_by(user_id:, name:)
      if device.new_record?
        device.save!
        track('device.registered', device.id, user_id:)
      else
        device.touch
      end
      device.id
    rescue ActiveRecord::ActiveRecordError
      nil
    end

    def update_last_seen(id)
      devices.where(id:).touch_all
      nil
    rescue ActiveRecord::ActiveRecordError
      nil
    end

    def exists?(id) = devices.exists?(id:)
    def owned(user_id, id) = devices.find_by(user_id:, id:)

    def delete(id)
      devices.where(id:).delete_all
      revoked(id)
    rescue ActiveRecord::ActiveRecordError
      nil
    end

    def delete_by_user_id(user_id)
      devices.where(user_id:).delete_all
      revoked(nil)
    rescue ActiveRecord::ActiveRecordError
      nil
    end

    def delete_others_by_user_id(user_id, keep)
      devices.where(user_id:).where.not(id: keep).delete_all
      revoked(nil)
    rescue ActiveRecord::ActiveRecordError
      nil
    end

    def get_with_push_subscription(user_id)
      devices.where(user_id:, has_push_subscription: true).map(&:public_fields)
    rescue ActiveRecord::ActiveRecordError
      []
    end

    def query(user_id, current, options)
      scope = filter(devices.where(user_id:), options['before'], :lt)
      scope = filter(scope, options['after'], :gt)
      rows = ordered(scope, options).map(&:public_fields)
      index = rows.index { |row| row[:id] == current }
      rows.unshift(rows.delete_at(index).merge(isCurrent: true)) if index
      rows
    end

    def track(event, id, user_id: nil, **extra)
      Bond.get(:analytics)&.track(name: event, user_id:, properties: { deviceId: id, **extra })
    rescue StandardError
      nil
    end

    private

    def devices = Bond.require(:database).devices

    def ordered(scope, options)
      limit = options['limit'].to_i
      field = SORT.fetch(options['orderBy'], :updated_at)
      direction = options['orderDirection'] == 'asc' ? :asc : :desc
      scope.order(field => direction).limit(limit.zero? ? 100 : limit.clamp(1, 500))
    end

    def filter(scope, bounds, operator)
      return scope unless bounds.is_a?(Hash)

      SORT.each do |key, column|
        value = bounds[key]
        scope = scope.where(devices.arel_table[column].public_send(operator, value)) if value.present?
      end
      scope
    end
  end
end
