# frozen_string_literal: true

require_relative 'resource_controller'

module Molecule
  # Public profile resources expose no mutation routes.
  class ReputationController < ResourceController
    rescue_from ActiveRecord::ActiveRecordError, with: :read_error

    def score
      render json: database.reputation.get_score(params[:id])
    end

    def badges
      render json: database.reputation.list_badges(params[:id])
    end

    private

    def public_read? = true

    def read_error
      if action_name == 'score'
        resource_error('reputation.error.readFailed', 'Failed to read reputation', 500)
      else
        resource_error('reputation.error.badgesFailed', 'Failed to list badges', 500)
      end
    end
  end
end
