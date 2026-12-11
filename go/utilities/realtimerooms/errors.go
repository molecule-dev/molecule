package realtimerooms

// RoomNotFoundError reports which room could not be located.
type RoomNotFoundError struct{ RoomID string }

func (*RoomNotFoundError) Error() string { return ErrNotFound.Error() }
func (*RoomNotFoundError) Unwrap() error { return ErrNotFound }

// RoomCapacityExceededError reports the configured limit that prevented admission.
type RoomCapacityExceededError struct {
	RoomID   string
	Capacity int
}

func (*RoomCapacityExceededError) Error() string { return ErrCapacity.Error() }
func (*RoomCapacityExceededError) Unwrap() error { return ErrCapacity }

// InvalidJoinCodeError identifies the room without retaining the submitted join code.
type InvalidJoinCodeError struct{ RoomID string }

func (*InvalidJoinCodeError) Error() string { return ErrJoinCode.Error() }
func (*InvalidJoinCodeError) Unwrap() error { return ErrJoinCode }

// UnauthorizedRoomActionError carries the context needed by trusted callers to translate a denied action.
type UnauthorizedRoomActionError struct {
	RoomID       string
	UserID       string
	RequiredRole Role
}

func (*UnauthorizedRoomActionError) Error() string { return ErrForbidden.Error() }
func (*UnauthorizedRoomActionError) Unwrap() error { return ErrForbidden }
