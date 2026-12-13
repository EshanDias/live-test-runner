package crash

import "testing"

func TestBeforeTheCrash(t *testing.T) {}

func TestNilMap(t *testing.T) {
	var m map[string]int
	m["boom"] = 1
}

func TestAfterTheCrash(t *testing.T) {}
