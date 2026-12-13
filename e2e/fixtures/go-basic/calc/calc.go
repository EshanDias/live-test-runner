// Package calc is the arithmetic the tests check.
package calc

// Add returns a+b, or 0 for a negative a.
func Add(a, b int) int {
	if a < 0 {
		return 0
	}
	return a + b
}

// Div divides; it panics on zero like Go does.
func Div(a, b int) int {
	return a / b
}
