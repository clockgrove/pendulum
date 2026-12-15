export function add(a, b) {
  return a + b;
}

export function multiply(a, b) {
  return a * b;
}

export function subtract(a, b) {
  return a - b;
}

export function clamp(value, min, max) {
  if (min > max) {
    throw new RangeError("clamp: min must not be greater than max");
  }
  return value < min ? min : value > max ? max : value;
}

export function mean(values) {
  if (values.length === 0) {
    throw new RangeError("mean: values must not be empty");
  }
  let sum = 0;
  for (const value of values) {
    sum += value;
  }
  return sum / values.length;
}

export function sum(values) {
  let total = 0;
  for (const value of values) {
    total += value;
  }
  return total;
}

export function square(x) {
  return x * x;
}

export function median(values) {
  if (values.length === 0) {
    throw new RangeError("median: values must not be empty");
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

export function max(values) {
  if (values.length === 0) {
    throw new RangeError("max: values must not be empty");
  }
  let largest = values[0];
  for (let i = 1; i < values.length; i++) {
    if (values[i] > largest) {
      largest = values[i];
    }
  }
  return largest;
}

export function min(values) {
  if (values.length === 0) {
    throw new RangeError("min: values must not be empty");
  }
  let smallest = values[0];
  for (const value of values) {
    if (value < smallest) {
      smallest = value;
    }
  }
  return smallest;
}

export function range(values) {
  if (values.length === 0) {
    throw new RangeError("range: values must not be empty");
  }
  return max(values) - min(values);
}

export function product(values) {
  let result = 1;
  for (const value of values) {
    result *= value;
  }
  return result;
}

export function abs(x) {
  return x < 0 ? -x : x;
}

export function sign(x) {
  if (x > 0) return 1;
  if (x < 0) return -1;
  return x === 0 ? 0 : NaN;
}

export function lerp(a, b, t) {
  return a + (b - a) * t;
}

export function cube(x) {
  return x * x * x;
}

export function isEven(n) {
  return n % 2 === 0;
}

export function isOdd(n) {
  return Number.isInteger(n) && n % 2 !== 0;
}

export function factorial(n) {
  if (!Number.isInteger(n) || n < 0) {
    throw new RangeError("factorial: n must be a non-negative integer");
  }
  let result = 1;
  for (let i = 2; i <= n; i++) {
    result *= i;
  }
  return result;
}

export function gcd(a, b) {
  a = Math.abs(a);
  b = Math.abs(b);
  while (b !== 0) {
    [a, b] = [b, a % b];
  }
  return a;
}

export function lcm(a, b) {
  if (!Number.isInteger(a) || !Number.isInteger(b)) {
    throw new RangeError("lcm: a and b must be integers");
  }
  if (a === 0 || b === 0) {
    return 0;
  }
  return Math.abs((a / gcd(a, b)) * b);
}

export function isPrime(n) {
  if (!Number.isInteger(n)) {
    throw new TypeError("isPrime: n must be an integer");
  }
  if (n < 2) {
    return false;
  }
  if (n === 2) {
    return true;
  }
  if (n % 2 === 0) {
    return false;
  }
  for (let i = 3; i * i <= n; i += 2) {
    if (n % i === 0) {
      return false;
    }
  }
  return true;
}

export function digitSum(n) {
  if (!Number.isInteger(n)) {
    throw new RangeError("digitSum: n must be an integer");
  }
  let x = Math.abs(n);
  let total = 0;
  while (x > 0) {
    total += x % 10;
    x = Math.floor(x / 10);
  }
  return total;
}

export function fibonacci(n) {
  if (!Number.isInteger(n) || n < 0) {
    throw new RangeError("fibonacci: n must be a non-negative integer");
  }
  let a = 0;
  let b = 1;
  for (let i = 0; i < n; i++) {
    [a, b] = [b, a + b];
  }
  return a;
}

export function triangular(n) {
  if (!Number.isInteger(n) || n < 0) {
    throw new RangeError("triangular: n must be a non-negative integer");
  }
  return (n * (n + 1)) / 2;
}

export function isPerfectSquare(n) {
  if (!Number.isInteger(n)) {
    throw new RangeError("isPerfectSquare: n must be an integer");
  }
  if (n < 0) {
    return false;
  }
  const root = Math.round(Math.sqrt(n));
  return root * root === n;
}

export function isPowerOfTwo(n) {
  if (!Number.isInteger(n)) {
    throw new RangeError("isPowerOfTwo: n must be an integer");
  }
  if (n < 1) {
    return false;
  }
  while (n % 2 === 0) {
    n /= 2;
  }
  return n === 1;
}

export function digitCount(n) {
  if (!Number.isInteger(n)) {
    throw new RangeError("digitCount: n must be an integer");
  }
  let x = Math.abs(n);
  let count = 1;
  while (x >= 10) {
    x = Math.floor(x / 10);
    count++;
  }
  return count;
}

export function reverseDigits(n) {
  if (!Number.isInteger(n)) {
    throw new RangeError("reverseDigits: n must be an integer");
  }
  let x = Math.abs(n);
  let result = 0;
  while (x > 0) {
    result = result * 10 + (x % 10);
    x = Math.floor(x / 10);
  }
  return n < 0 ? -result : result;
}

export function digitProduct(n) {
  if (!Number.isInteger(n)) {
    throw new RangeError("digitProduct: n must be an integer");
  }
  let x = Math.abs(n);
  let result = 1;
  do {
    result *= x % 10;
    x = Math.floor(x / 10);
  } while (x > 0);
  return result;
}

export function digitMax(n) {
  if (!Number.isInteger(n)) {
    throw new RangeError("digitMax: n must be an integer");
  }
  let x = Math.abs(n);
  let result = 0;
  do {
    result = Math.max(result, x % 10);
    x = Math.floor(x / 10);
  } while (x > 0);
  return result;
}

export function digitMin(n) {
  if (!Number.isInteger(n)) {
    throw new RangeError("digitMin: n must be an integer");
  }
  let x = Math.abs(n);
  let result = 9;
  do {
    result = Math.min(result, x % 10);
    x = Math.floor(x / 10);
  } while (x > 0);
  return result;
}

export function digitRange(n) {
  if (!Number.isInteger(n)) {
    throw new RangeError("digitRange: n must be an integer");
  }
  return digitMax(n) - digitMin(n);
}

export function isPalindromeNumber(n) {
  if (!Number.isInteger(n)) {
    throw new RangeError("isPalindromeNumber: n must be an integer");
  }
  const digits = BigInt(Math.abs(n)).toString();
  return digits === [...digits].reverse().join("");
}

export function digitMean(n) {
  if (!Number.isInteger(n)) {
    throw new RangeError("digitMean: n must be an integer");
  }
  return digitSum(n) / digitCount(n);
}

export function digitSquareSum(n) {
  if (!Number.isInteger(n)) {
    throw new RangeError("digitSquareSum: n must be an integer");
  }
  let x = Math.abs(n);
  let total = 0;
  while (x > 0) {
    const d = x % 10;
    total += d * d;
    x = Math.floor(x / 10);
  }
  return total;
}

export function evenDigitCount(n) {
  if (!Number.isInteger(n)) {
    throw new RangeError("evenDigitCount: n must be an integer");
  }
  let x = Math.abs(n);
  let count = 0;
  do {
    if ((x % 10) % 2 === 0) {
      count++;
    }
    x = Math.floor(x / 10);
  } while (x > 0);
  return count;
}

export function oddDigitCount(n) {
  if (!Number.isInteger(n)) {
    throw new RangeError("oddDigitCount: n must be an integer");
  }
  let x = Math.abs(n);
  let count = 0;
  do {
    if ((x % 10) % 2 === 1) {
      count++;
    }
    x = Math.floor(x / 10);
  } while (x > 0);
  return count;
}

export function oddDigitSum(n) {
  if (!Number.isInteger(n)) {
    throw new RangeError("oddDigitSum: n must be an integer");
  }
  let x = Math.abs(n);
  let sum = 0;
  while (x > 0) {
    const d = x % 10;
    if (d % 2 === 1) {
      sum += d;
    }
    x = Math.floor(x / 10);
  }
  return sum;
}

export function evenDigitSum(n) {
  if (!Number.isInteger(n)) {
    throw new RangeError("evenDigitSum: n must be an integer");
  }
  let x = Math.abs(n);
  let sum = 0;
  while (x > 0) {
    const d = x % 10;
    if (d % 2 === 0) {
      sum += d;
    }
    x = Math.floor(x / 10);
  }
  return sum;
}

export function countDigit(n, d) {
  if (!Number.isInteger(n)) {
    throw new RangeError("countDigit: n must be an integer");
  }
  if (!Number.isInteger(d) || d < 0 || d > 9) {
    throw new RangeError("countDigit: d must be an integer from 0 to 9");
  }
  let x = Math.abs(n);
  let count = 0;
  do {
    if (x % 10 === d) {
      count++;
    }
    x = Math.floor(x / 10);
  } while (x > 0);
  return count;
}

export function uniqueDigitCount(n) {
  if (!Number.isInteger(n)) {
    throw new RangeError("uniqueDigitCount: n must be an integer");
  }
  let x = Math.abs(n);
  const seen = new Set();
  do {
    seen.add(x % 10);
    x = Math.floor(x / 10);
  } while (x > 0);
  return seen.size;
}

export function digitalRoot(n) {
  if (!Number.isInteger(n)) {
    throw new RangeError("digitalRoot: n must be an integer");
  }
  let x = Math.abs(n);
  while (x > 9) {
    x = digitSum(x);
  }
  return x;
}

export function trailingZeroCount(n) {
  if (!Number.isInteger(n)) {
    throw new RangeError("trailingZeroCount: n must be an integer");
  }
  let x = Math.abs(n);
  if (x === 0) {
    return 1;
  }
  let count = 0;
  while (x % 10 === 0) {
    count++;
    x /= 10;
  }
  return count;
}

export function nonZeroDigitCount(n) {
  if (!Number.isInteger(n)) {
    throw new RangeError("nonZeroDigitCount: n must be an integer");
  }
  let x = Math.abs(n);
  let count = 0;
  while (x > 0) {
    if (x % 10 !== 0) {
      count++;
    }
    x = Math.floor(x / 10);
  }
  return count;
}

/** For a negative argument, returns the leading digit of its absolute value (leadingDigit(-4096) === 4). */
export function leadingDigit(n) {
  if (!Number.isInteger(n)) {
    throw new RangeError("leadingDigit: n must be an integer");
  }
  let x = Math.abs(n);
  while (x >= 10) {
    x = Math.floor(x / 10);
  }
  return x;
}

/** The sign is ignored: digitsNonDecreasing(-135) === true. */
export function digitsNonDecreasing(n) {
  if (!Number.isInteger(n)) {
    throw new RangeError("digitsNonDecreasing: n must be an integer");
  }
  let x = Math.abs(n);
  let right = x % 10;
  x = Math.floor(x / 10);
  while (x > 0) {
    const digit = x % 10;
    if (digit > right) {
      return false;
    }
    right = digit;
    x = Math.floor(x / 10);
  }
  return true;
}

/** The sign is ignored: digitsNonIncreasing(-531) === true. */
export function digitsNonIncreasing(n) {
  if (!Number.isInteger(n)) {
    throw new RangeError("digitsNonIncreasing: n must be an integer");
  }
  let x = Math.abs(n);
  let right = x % 10;
  x = Math.floor(x / 10);
  while (x > 0) {
    const digit = x % 10;
    if (digit < right) {
      return false;
    }
    right = digit;
    x = Math.floor(x / 10);
  }
  return true;
}
