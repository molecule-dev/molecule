# frozen_string_literal: true

require_relative 'resource_controller'

module Molecule
  # Target-scoped threaded comments with public reads, numbering, and moderator removal.
  class CommentsController < ResourceController
    UUID_RE = /\A[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\z/i
    DB_ERRORS = {
      'create' => ['comment.error.createFailed', 'Failed to create comment'],
      'index' => ['comment.error.listFailed', 'Failed to list comments'],
      'count' => ['comment.error.countFailed', 'Failed to count comments'],
      'show' => ['comment.error.readFailed', 'Failed to read comment'],
      'update' => ['comment.error.updateFailed', 'Failed to update comment'],
      'destroy' => ['comment.error.deleteFailed', 'Failed to delete comment'],
      'replies' => ['comment.error.repliesFailed', 'Failed to list replies']
    }.freeze

    rescue_from ActiveRecord::ActiveRecordError, with: :db_error
    before_action :authorize_target, only: %i[index count]

    def index
      opts = pagination_options(default_order: 'desc')
      render json: database.comments.get_comments_by_resource(*target, **opts)
    end

    def count
      render json: { count: database.comments.get_comment_count(*target) }
    end

    def create
      return head :too_many_requests unless permitted_request?("comments:#{@user.id}", 100)

      input, err = validate_create(request.request_parameters)
      return invalid(err) if err

      comment = database.comments.create_comment(*target, @user.id, input)
      return not_found unless comment

      render json: comment, status: :created
    end

    def show
      comment = database.comments.get_comment_by_id(params[:id])
      return not_found unless comment && can_read?(comment[:resourceType], comment[:resourceId])

      render json: comment
    end

    def replies
      return not_found unless replies_accessible?

      opts = pagination_options(default_order: 'asc')
      render json: database.comments.get_replies(params[:id], **opts)
    end

    def update
      body, err = validate_body(request.request_parameters['body'])
      return invalid(err) if err

      comment = database.comments.update_comment(params[:id], @user.id, body)
      return not_found unless comment

      render json: comment
    end

    def destroy
      return not_found unless database.comments.delete_comment?(params[:id], @user.id)

      head :no_content
    end

    private

    def public_read? = %w[index count show replies].include?(action_name)
    def target = [params[:type], params[:target]]
    def not_found = resource_error('resource.error.notFound', 'Not found.', 404)
    def invalid(msg) = resource_error('comment.error.validationFailed', msg, 400)
    def can_read?(type, id) = ResourceAccess.allowed?(type, id, :read, @user&.id)

    def authorize_target
      not_found unless can_read?(*target)
    end

    def replies_accessible?
      return true if Bond.get_all('resource-access').empty?

      parent = database.comments.get_comment_by_id(params[:id])
      parent && can_read?(parent[:resourceType], parent[:resourceId])
    end

    def pagination_options(default_order:)
      qp = request.query_parameters
      raw_limit = qp['limit'].to_i
      order = %w[asc desc].include?(qp['order']) ? qp['order'] : default_order
      { limit: raw_limit.positive? ? raw_limit.clamp(1, 500) : 20, offset: [0, qp['offset'].to_i].max, order: }
    end

    def validate_create(body)
      text, err = validate_body(body['body'])
      return [nil, err] if err

      parent = body['parentId']
      return [nil, 'parentId: Invalid uuid'] if !parent.nil? && !(parent.is_a?(String) && UUID_RE.match?(parent))

      [{ body: text, parentId: parent }, nil]
    end

    def validate_body(raw)
      return [nil, 'body: Expected string'] unless raw.is_a?(String)

      trimmed = raw.strip
      return [nil, 'body: Too small: expected string to have >=1 characters'] if trimmed.empty?
      return [nil, 'body: Too big: expected string to have <=10000 characters'] if trimmed.length > 10_000

      [trimmed, nil]
    end

    def db_error
      key, msg = DB_ERRORS.fetch(action_name, ['comment.error.listFailed', 'Failed to list comments'])
      resource_error(key, msg, 500)
    end
  end
end
