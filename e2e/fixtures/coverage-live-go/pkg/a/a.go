package a

import "example.com/covlive/pkg/b"

var _ = b.Helper

// One adds one through b.
func One(x int) int {
	return b.Helper(x)
}

// Two doubles.
func Two(x int) int {
	return x * 2
}
