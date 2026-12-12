# frozen_string_literal: true

module Molecule
  # Target-scoped comments with owner-only edits and removal.
  class CommentsController < BaseController
    before_action :authorize_target, only: %i[index count create]
    before_action :load_comment, only: %i[show update destroy]

    def index
      render json: scope.order(created_at: :asc).limit(100).map(&:public_fields)
    end

    def count
      render json: { count: scope.count }
    end

    def create
      return head :too_many_requests unless within_limit?
      return head :bad_request unless valid_body?

      comment = scope.create!(body: params[:body], user_id: @user.id)
      render json: comment.public_fields, status: :created
    end

    def within_limit?
      permitted_request?("comments:#{@user.id}", 100)
    end
    private :within_limit?

    def show
      render json: @comment.public_fields
    end

    def update
      return head :bad_request unless valid_body?

      @comment.update!(body: params[:body])
      show
    end

    def destroy
      @comment.destroy!
      head :no_content
    end

    private

    def authorize_target
      action = action_name == 'create' ? :create : :read
      head :not_found unless allowed?(params[:type], params[:target], action)
    end

    def allowed?(type, id, action)
      return true if type == 'project' && !Bond.get('resource-access', type)

      ResourceAccess.allowed?(type, id, action, @user.id)
    end

    def scope
      database.comments.where(target_type: params[:type], target_id: params[:target])
    end

    def valid_body?
      params[:body].is_a?(String) && params[:body].present? && params[:body].length <= 10_000
    end

    def load_comment
      @comment = database.comments.find_by(id: params[:id])
      return head :not_found unless @comment && allowed?(@comment.target_type, @comment.target_id, :read)

      head :forbidden unless action_name == 'show' || @comment.user_id == @user.id
    end
  end
end
