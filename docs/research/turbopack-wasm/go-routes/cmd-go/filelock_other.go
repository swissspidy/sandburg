// A replacement for cmd/go/internal/lockedfile/internal/filelock/filelock_other.go in a copy of GOROOT,
// for building cmd/go for wasip1 (see ../../README.md#reproduce). Not part of the route in ../.

//go:build !unix && !windows

package filelock

// sandburg: a sandbox has one writer; locks are no-ops on wasip1.

type lockType int8

const (
	readLock = iota + 1
	writeLock
)

func lock(f File, lt lockType) error { return nil }

func unlock(f File) error { return nil }
