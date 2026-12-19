# Lesson 3: a neuron in NumPy

Key points

- A neuron multiplies each input by a weight, adds the results, and adds a bias.
- This document describes the computation with a worked example.

## 1. The weighted sum

For example, with two inputs the neuron computes one number. Recall that the bias shifts the result.

```python
import numpy as np

def neuron(x, w, b):
    return np.dot(x, w) + b

print(neuron(np.array([1.0, 2.0]), np.array([0.5, -1.0]), 0.25))
```

The intuition: the weights say how much each input counts.

## 2. Exercise

Change the bias and run the code again. In this section the answer is one number.

## Glossary

weight
: A number that scales one input.
