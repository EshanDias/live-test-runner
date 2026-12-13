package s1

import (
	"testing"

	"example.com/covlive/pkg/s"
)

func TestFirst(t *testing.T) {
	if s.First() != "first" {
		t.Fatal("first")
	}
}

func TestSecond(t *testing.T) {
	if s.Second() != "second" {
		t.Fatal("second")
	}
}
