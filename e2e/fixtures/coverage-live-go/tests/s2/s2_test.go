package s2

import (
	"testing"

	"example.com/covlive/pkg/s"
)

func TestFirstFromASecondTestPackage(t *testing.T) {
	if s.First() != "first" {
		t.Fatal("first")
	}
}
