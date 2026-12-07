// Package share stores role grants and revocable public resource links.
package share

import (
	"errors"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/internal/resourcewire"
)

const Category = "resource.share"
const LockTable = "resource_share_locks"

var (
	ErrForbidden    = errors.New("share: resource administration denied")
	ErrRef          = errors.New("share: resource type and ID are required")
	ErrInput        = errors.New("share: invalid grant or link")
	ErrNotFound     = errors.New("share: grant not found")
	ErrLinkNotFound = errors.New("share: link not found")
)

type Role string
type PrincipalType string

const (
	Viewer     Role = "viewer"
	Commenter  Role = "commenter"
	EditorRole Role = "editor"
	Owner      Role = "owner"

	User   PrincipalType = "user"
	Team   PrincipalType = "team"
	Public PrincipalType = "public"
)

func rank(role Role) int {
	switch role {
	case Viewer:
		return 1
	case Commenter:
		return 2
	case EditorRole:
		return 3
	case Owner:
		return 4
	default:
		return 0
	}
}

func CompareRoles(a, b Role) int { return rank(a) - rank(b) }

func RoleSatisfies(role, required Role) bool {
	return rank(required) != 0 && CompareRoles(role, required) >= 0
}

type Ref struct {
	Type string `json:"resourceType"`
	ID   string `json:"resourceId"`
}

func validReference(value string) bool {
	return resourcewire.ReferenceSegment(value) && !strings.ContainsRune(value, 0)
}

func (r Ref) valid() bool { return validReference(r.Type) && validReference(r.ID) }

type Principal struct {
	Type PrincipalType `json:"principalType"`
	ID   string        `json:"principalId"`
}

func validPrincipalType(value PrincipalType) bool {
	return value == User || value == Team || value == Public
}

func (p Principal) valid() bool {
	if p.Type == Public {
		return p.ID == "*"
	}
	return validPrincipalType(p.Type) && validReference(p.ID)
}

type Grant struct {
	ID            string        `json:"id"`
	ResourceType  string        `json:"resourceType"`
	ResourceID    string        `json:"resourceId"`
	PrincipalType PrincipalType `json:"principalType"`
	PrincipalID   string        `json:"principalId"`
	Role          Role          `json:"role"`
	GrantedBy     *string       `json:"grantedBy"`
	ExpiresAt     *string       `json:"expiresAt"`
	CreatedAt     string        `json:"createdAt"`
	UpdatedAt     string        `json:"updatedAt"`
}

type Link struct {
	ID           string  `json:"id"`
	ResourceType string  `json:"resourceType"`
	ResourceID   string  `json:"resourceId"`
	Slug         string  `json:"slug"`
	Role         Role    `json:"role"`
	CreatedBy    *string `json:"createdBy"`
	ExpiresAt    *string `json:"expiresAt"`
	RevokedAt    *string `json:"revokedAt"`
	CreatedAt    string  `json:"createdAt"`
	UpdatedAt    string  `json:"updatedAt"`
}

// String and GoString keep the bearer slug out of ordinary diagnostic output.
func (Link) String() string   { return "resource share link" }
func (Link) GoString() string { return "resource share link" }

type GrantInput struct {
	Principal Principal
	Role      Role
	ExpiresAt *time.Time
}

type UpdateGrant struct {
	Role      *Role
	ExpiresAt resourcewire.Optional[*time.Time]
}

type ShareQuery struct {
	PrincipalType PrincipalType
	Limit, Offset int64
}

type Page struct {
	Data   []Grant `json:"data"`
	Total  int64   `json:"total"`
	Limit  int64   `json:"limit"`
	Offset int64   `json:"offset"`
}

func validExpiry(value *time.Time) bool {
	return value == nil || value.UTC().Year() >= 1 && value.UTC().Year() <= 9999
}

func IsExpired(at *time.Time, now time.Time) bool { return at != nil && !at.After(now) }
