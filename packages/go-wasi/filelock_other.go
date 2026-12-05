// Replaces cmd/go/internal/lockedfile/internal/filelock/filelock_other.go when build.sh builds cmd/go
// for wasip1, which has no file locks: there, locking a file does nothing. A sandbox runs one go
// command at a time on a GOCACHE of its own.

//go:build !unix && !windows

package filelock

type lockType int8

const (
	readLock = iota + 1
	writeLock
)

func lock(f File, lt lockType) error { return nil }

func unlock(f File) error { return nil }
