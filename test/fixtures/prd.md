# Checkout redesign: product requirements

Status: draft. Owner: payments team.

## 1. Problem

The checkout flow loses buyers at the address step. The form validates only on submit.

## 2. Requirements

- Validate each address field when it loses focus.
- Keep the cart total visible at every step.

## 3. Implementation notes

The validation lives in `validate_address()` in `shop/address.py`. The total is computed by `cart_total()` in `shop/cart.py`.

```python
def cart_total(items):
    return sum(i.price * i.qty for i in items)
```

| Step | File |
|------|------|
| address | shop/address.py |
| total | shop/cart.py |
