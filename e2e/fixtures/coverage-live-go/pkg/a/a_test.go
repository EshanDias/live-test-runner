package a

import "testing"

func TestOne(t *testing.T) {
	if One(1) != 2 {
		t.Fatal("One(1)")
	}
}

func TestTwo(t *testing.T) {
	if Two(2) != 4 {
		t.Fatal("Two(2)")
	}
}

// Uses nothing from a.go: saving a.go reruns TestOne by name only.
func TestUnrelated(t *testing.T) {
	if len([]int{1, 2}) != 2 {
		t.Fatal("len")
	}
}
