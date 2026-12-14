package other

import (
	"testing"

	"example.com/covlive/pkg/e"
)

func TestOnlyOther(t *testing.T) {
	if e.OnlyOther() != "e" {
		t.Fatal("e")
	}
}
