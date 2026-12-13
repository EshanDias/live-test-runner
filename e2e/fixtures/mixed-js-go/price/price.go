package price

// WithTax adds 10%.
func WithTax(cents int) int {
	return cents + cents/10
}
