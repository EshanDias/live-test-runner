package calc

import (
	"fmt"
	"testing"
)

func TestAdd(t *testing.T) {
	fmt.Println("adding 1 and 2")
	t.Log("a log line")
	if Add(1, 2) != 3 {
		t.Fatal("1 + 2 should be 3")
	}
}

func TestLiteralSubtests(t *testing.T) {
	t.Run("small numbers", func(t *testing.T) {
		if Add(1, 1) != 2 {
			t.Error("1 + 1")
		}
	})
	t.Run("fails on purpose", func(t *testing.T) {
		t.Errorf("Add(2, 2) = %d, want 5", Add(2, 2))
	})
}

func TestTable(t *testing.T) {
	cases := []struct {
		name    string
		a, b, w int
	}{
		{"one plus one", 1, 1, 2},
		{"negative", -1, 5, 0},
		{"negative", -2, 5, 0},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := Add(c.a, c.b); got != c.w {
				t.Errorf("Add(%d, %d) = %d, want %d", c.a, c.b, got, c.w)
			}
		})
	}
}

func TestSkipped(t *testing.T) {
	t.Skip("not today")
}

func TestParallel(t *testing.T) {
	for _, n := range []int{1, 2, 3} {
		n := n
		t.Run(fmt.Sprint("n", n), func(t *testing.T) {
			t.Parallel()
			if Add(n, n) != 2*n {
				t.Fail()
			}
		})
	}
}
