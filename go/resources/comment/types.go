// Package comment manages numbered comments and replies on authorized resources.
package comment

import (
	"errors"

	"github.com/molecule-dev/molecule/go/resources/user"
)

var (
	ErrNotFound     = errors.New("comment: comment or parent is unavailable")
	ErrInput        = errors.New("comment: invalid comment input")
	ErrUnauthorized = errors.New("comment: authentication required")
)

type Author = user.PublicProfile

type Comment struct {
	ID           string  `json:"id"`
	Number       *int64  `json:"number,omitempty"`
	ResourceType string  `json:"resourceType"`
	ResourceID   string  `json:"resourceId"`
	UserID       *string `json:"userId"`
	AuthorName   *string `json:"authorName"`
	Author       *Author `json:"author,omitempty"`
	ParentID     *string `json:"parentId"`
	Body         string  `json:"body"`
	EditedAt     *string `json:"editedAt"`
	CreatedAt    string  `json:"createdAt"`
	UpdatedAt    string  `json:"updatedAt"`
}

type Create struct {
	Body       string  `json:"body"`
	ParentID   *string `json:"parentId"`
	AuthorName *string `json:"authorName"`
}

type Order string

const (
	Oldest Order = "asc"
	Newest Order = "desc"
)

type Pagination struct {
	Limit  int
	Offset int
	Order  Order
}

type Page struct {
	Data   []Comment `json:"data"`
	Total  int64     `json:"total"`
	Limit  int       `json:"limit"`
	Offset int       `json:"offset"`
}
