# frozen_string_literal: true

require_relative 'resource_controller'

module Molecule
  # Bind every query, including membership checks and deletion, to the signed-in user.
  class BookmarksController < ResourceController
    ERRORS = {
      'create' => ['createFailed', 'Failed to add bookmark'],
      'destroy' => ['deleteFailed', 'Failed to remove bookmark'],
      'index' => ['listFailed', 'Failed to list bookmarks'],
      'check' => ['checkFailed', 'Failed to check bookmark'],
      'folders' => ['foldersFailed', 'Failed to list folders']
    }.freeze
    rescue_from ActiveRecord::ActiveRecordError, with: :bookmark_error

    def create
      body = request.request_parameters
      errors = validation_errors(body)
      return invalid(errors) if errors.any?

      record = bookmarks.add(@user.id, body['resourceType'], body['resourceId'], body['folder'])
      render json: record.public_fields, status: :created
    end

    def destroy
      selected.delete_all
      head :no_content
    end

    def index
      render json: bookmarks.page(@user.id, type: params[:resourceType], folder: params[:folder], **pagination)
    end

    def folders
      render json: { folders: bookmarks.folders(@user.id) }
    end

    def check
      render json: { bookmarked: selected.exists? }
    end

    private

    def bookmarks = database.bookmarks

    def selected
      bookmarks.where(user_id: @user.id, resource_type: params[:resource_type], resource_id: params[:resource_id])
    end

    def validation_errors(body)
      keys = %w[resourceType resourceId]
      keys << 'folder' if body.key?('folder')
      keys.filter_map do |key|
        message = string_issue(body, key, 255)
        "#{key}: #{message}" if message
      end
    end

    def invalid(errors)
      render json: { error: errors.join(', '), errorKey: 'bookmark.error.validationFailed' }, status: :bad_request
    end

    def bookmark_error
      key, fallback = ERRORS.fetch(action_name)
      resource_error("bookmark.error.#{key}", fallback, 500)
    end
  end
end
