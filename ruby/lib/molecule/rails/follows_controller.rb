# frozen_string_literal: true

require_relative 'resource_controller'

module Molecule
  # Public follower lists and owner-scoped following state.
  class FollowsController < ResourceController
    ERRORS = {
      'create' => ['createFailed', 'Failed to follow'], 'destroy' => ['deleteFailed', 'Failed to unfollow'],
      'index' => ['listFailed', 'Failed to list followers'],
      'following' => ['followingFailed', 'Failed to list following'],
      'check' => ['checkFailed', 'Failed to check follow status']
    }.freeze
    rescue_from ActiveRecord::ActiveRecordError, with: :follow_error

    def create
      render json: database.follows.follow(@user.id, *target).public_fields, status: :created
    end

    def destroy
      database.follows.unfollow(@user.id, *target)
      head :no_content
    end

    def index
      render json: database.follows.followers(*target, **pagination)
    end

    def following
      render json: database.follows.following(@user.id, **pagination)
    end

    def check
      render json: { following: database.follows.following?(@user.id, *target) }
    end

    private

    def public_read? = action_name == 'index'
    def target = [params[:type], params[:target]]

    def follow_error
      key, fallback = ERRORS.fetch(action_name)
      resource_error("follow.error.#{key}", fallback, 500)
    end
  end
end
