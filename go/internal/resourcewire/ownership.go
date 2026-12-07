package resourcewire

import "context"

// OwnerContext identifies the actor and parent of a polymorphic resource.
type OwnerContext struct{ UserID, ResourceType, ResourceID string }

type OwnerResolver func(context.Context, OwnerContext) (bool, error)

// Authorized uses only the explicitly registered resolver. Resolver failures
// deny access and do not enter the response or request logs.
func Authorized(ctx context.Context, resolver OwnerResolver, owner OwnerContext) (allowed bool) {
	if owner.UserID == "" || resolver == nil || !ReferenceSegment(owner.ResourceType) || !ReferenceSegment(owner.ResourceID) {
		return false
	}
	defer func() {
		if recover() != nil {
			allowed = false
		}
	}()
	resolved, err := resolver(ctx, owner)
	return err == nil && resolved
}
