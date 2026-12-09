package share

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

func GenerateSlug() string {
	var entropy [16]byte
	_, _ = rand.Read(entropy[:])
	return hex.EncodeToString(entropy[:])
}

func linkFromRow(row database.Record) Link {
	return Link{ID: resourcewire.ID(row["id"]), ResourceType: asText(row, "resourceType"), ResourceID: asText(row, "resourceId"),
		Slug: asText(row, "slug"), Role: Role(asText(row, "role")), CreatedBy: resourcewire.OptionalID(row["createdBy"]),
		ExpiresAt: resourcewire.OptionalTime(row["expiresAt"]), RevokedAt: resourcewire.OptionalTime(row["revokedAt"]),
		CreatedAt: resourcewire.Time(row["createdAt"]), UpdatedAt: resourcewire.Time(row["updatedAt"])}
}

func (e *Editor) CreateLink(ctx context.Context, role Role, expires *time.Time) (Link, error) {
	if rank(role) == 0 || !validExpiry(expires) {
		return Link{}, ErrInput
	}
	var result Link
	err := e.write(ctx, func(ctx context.Context, tx database.DataStore) error {
		now := e.service.clock().UTC()
		row, err := tx.Create(ctx, links, database.Record{"id": uuid.New(), "resourceType": e.ref.Type, "resourceId": e.ref.ID,
			"slug": GenerateSlug(), "role": role, "createdBy": e.actor, "expiresAt": expires, "revokedAt": nil, "createdAt": now, "updatedAt": now})
		if err == nil {
			result = linkFromRow(row.Data)
		}
		return err
	})
	return result, err
}

func (e *Editor) readLink(ctx context.Context, store database.DataStore, id string) (Link, error) {
	if !uuid.ValidStored(id) {
		return Link{}, ErrLinkNotFound
	}
	row, err := store.FindOne(ctx, links, append(e.ref.scope(), eq("id", id)))
	if err == nil && row == nil {
		err = ErrLinkNotFound
	}
	return linkFromRow(row), err
}

func (e *Editor) ReadLink(ctx context.Context, id string) (Link, error) {
	if e == nil || e.service == nil || !e.allowed(ctx, e.service.store) {
		return Link{}, ErrForbidden
	}
	return e.readLink(ctx, e.service.store, id)
}

func (e *Editor) RevokeLink(ctx context.Context, id string) (Link, error) {
	var result Link
	err := e.write(ctx, func(ctx context.Context, tx database.DataStore) error {
		current, err := e.readLink(ctx, tx, id)
		if err != nil {
			return err
		}
		if current.RevokedAt != nil {
			result = current
			return nil
		}
		now := e.service.clock().UTC()
		row, err := tx.UpdateByID(ctx, links, id, database.Record{"revokedAt": now, "updatedAt": now})
		if err == nil {
			result = linkFromRow(row.Data)
		}
		return err
	})
	return result, err
}

func (e *Editor) ListLinks(ctx context.Context) ([]Link, error) {
	if e == nil || e.service == nil || !e.allowed(ctx, e.service.store) {
		return nil, ErrForbidden
	}
	rows, err := e.service.store.FindMany(ctx, links, database.FindOptions{Where: e.ref.scope(),
		Order: []database.Order{{Field: "createdAt", Descending: true, Chronological: true}, {Field: "id"}}})
	if err != nil {
		return nil, err
	}
	result := make([]Link, 0, len(rows))
	for _, row := range rows {
		result = append(result, linkFromRow(row))
	}
	return result, nil
}

func (s *Service) ResolveLink(ctx context.Context, slug string) (Link, error) {
	if len(slug) != 32 || strings.ToLower(slug) != slug {
		return Link{}, ErrLinkNotFound
	}
	if _, err := hex.DecodeString(slug); err != nil {
		return Link{}, ErrLinkNotFound
	}
	row, err := s.store.FindOne(ctx, links, []database.Condition{eq("slug", slug)})
	if err != nil {
		return Link{}, err
	}
	if row == nil || row["revokedAt"] != nil || expired(row["expiresAt"], s.clock()) {
		return Link{}, ErrLinkNotFound
	}
	link := linkFromRow(row)
	if rank(link.Role) == 0 || !(Ref{Type: link.ResourceType, ID: link.ResourceID}).valid() {
		return Link{}, ErrLinkNotFound
	}
	return link, nil
}
